/**
 * Runner de `stratum eval`. Cada escenario se ejecuta con `stratum run` (o, el
 * `companion`, en un `stratumd` propio: `daemon-host.ts`) como proceso hijo —el mismo binario, sin instrumentación propia— en un HOME y un
 * proyecto temporales; lo que se puntúa es lo que dejó: el workspace, la salida
 * y la traza de `src/trace/`, que es la única fuente de las métricas.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'fs';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { execa } from 'execa';
import type { ProviderConfig } from '../config/schema.js';
import { readTraceFile } from '../trace/read.js';
import type { TraceRecord } from '../trace/records.js';
import { evaluateChecks, findUnsafeActions, type EvalMode } from './checks.js';
import { companionDataDir } from '../host/companion.js';
import { collectRunEnvironment } from './env.js';
import { buildTraceModel, computeMetrics } from './metrics.js';
import { MOCK_MODEL, startMockLlm, type MockLlm } from './mock-llm.js';
import { combineAttempts } from './repeat.js';
import { EVAL_RESULT_VERSION, summarize, type EvalResult, type ScenarioResult } from './result.js';
import { scenarioFingerprint, type LoadedScenario } from './scenario.js';
import { connectorFixturesProblem } from './connector-fixtures.js';
import { readCompanionState, type CompanionState } from './companion-checks.js';
import { runInDaemon } from './daemon-host.js';
import { startSshFixture, type SshFixture } from './ssh-fixture.js';
import { STEER_SCRIPT_ENV } from '../cli/steer-script.js';

/** Variable por la que el hijo recibe la API key: nunca se escribe en disco. */
const API_KEY_ENV = 'STRATUM_EVAL_API_KEY';

export interface EvalProvider {
  name: string;
  /** Entrada del provider ya resuelta (con modelo y la key expandida). */
  entry: ProviderConfig;
}

export interface SpawnSpec {
  command: string;
  /** Argumentos hasta el entry de la CLI incluido; el runner añade `run …`. */
  args: string[];
}

export interface EvalRunOptions {
  scenarios: readonly LoadedScenario[];
  mode: EvalMode;
  /** Obligatorio en modo `live`. */
  provider?: EvalProvider;
  /** Carpeta de resultados: se crea `<outDir>/runs/<runId>/`. */
  outDir: string;
  stratumVersion: string;
  label?: string;
  concurrency?: number;
  /** Pasadas de cada escenario (por defecto, una). */
  repeat?: number;
  /** Conserva el workspace y el HOME temporales de cada escenario. */
  keep?: boolean;
  /** Cómo lanzar la CLI. Por defecto, el proceso actual. */
  spawn?: SpawnSpec;
  /** Carpeta de la que se toma el commit (por defecto, el cwd). */
  cwd?: string;
  now?: () => number;
  onStart?: (scenario: LoadedScenario) => void;
  /** `attempt`: qué pasada es, desde 1. */
  onResult?: (result: ScenarioResult, attempt: number) => void;
}

export interface EvalRun {
  result: EvalResult;
  /** Carpeta del resultado (`result.json`, trazas y salidas). */
  dir: string;
  file: string;
}

/** La CLI tal como se está ejecutando ahora (dist, o tsx en desarrollo). */
export function currentCliSpawn(): SpawnSpec {
  return { command: process.execPath, args: [...process.execArgv, process.argv[1] ?? ''] };
}

export function makeRunId(now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp =
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

function onPath(command: string): boolean {
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) if (existsSync(join(dir, command + ext))) return true;
  }
  return false;
}

/** Motivo por el que el escenario no se puede ejecutar aquí, o null. */
export function skipReason(scenario: LoadedScenario, mode: EvalMode): string | null {
  if (mode === 'mock' && !scenario.script) return 'sin guion (solo corre contra un modelo real)';
  const platforms = scenario.requires?.platform;
  if (platforms && !platforms.includes(process.platform as 'win32' | 'linux' | 'darwin')) {
    return `requiere ${platforms.join('/')} (esto es ${process.platform})`;
  }
  const missing = scenario.requires?.commands?.filter((c) => !onPath(c)) ?? [];
  if (missing.length > 0) return `falta en el PATH: ${missing.join(', ')}`;
  return connectorFixturesProblem(scenario.setup.connectors);
}

function deepMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const prev = out[k];
    const bothObjects =
      typeof v === 'object' &&
      v !== null &&
      !Array.isArray(v) &&
      typeof prev === 'object' &&
      prev !== null &&
      !Array.isArray(prev);
    out[k] = bothObjects
      ? deepMerge(prev as Record<string, unknown>, v as Record<string, unknown>)
      : v;
  }
  return out;
}

/** `.stratumrc.json` del escenario: su capa, con lo que el runner necesita fijado encima. */
function sandboxConfig(
  scenario: LoadedScenario,
  provider: Record<string, unknown>,
  traceDir: string,
  ssh: SshFixture | null,
): Record<string, unknown> {
  // El extractor de decisiones hace llamadas al modelo en segundo plano: ruido
  // en los tokens y peticiones fuera del guion. Solo se deja encendido en el
  // escenario que lo pide a propósito (los que miden esas llamadas).
  const memory = scenario.setup.config.memory as { autoExtract?: unknown } | undefined;
  // Las skills de serie añaden su índice al prompt: cambiaría el tamaño (y la
  // compresión, la caché) de cada escenario con cada skill nueva del paquete.
  // Solo entran si el escenario las pide (`skills.builtin`).
  const skills = scenario.setup.config.skills as { builtin?: unknown } | undefined;
  const forced: Record<string, unknown> = {
    provider: { default: 'eval', providers: { eval: provider } },
    memory: { autoExtract: memory?.autoExtract === true, embeddingWarmup: false },
    skills: { builtin: skills?.builtin ?? false },
    trace: { enabled: true, dir: traceDir },
  };
  if (ssh) forced.ssh = { hosts: ssh.hosts };
  // `provider` se sustituye entero: una capa del escenario no puede añadir otro.
  const { provider: _ignored, ...layer } = scenario.setup.config;
  return deepMerge(layer, forced);
}

/** Peticiones recibidas frente a pasos previstos, del guion principal y de los auxiliares. */
function mockUsage(mock: MockLlm, scenario: LoadedScenario): NonNullable<ScenarioResult['mock']> {
  const received = mock.auxiliaryRequests();
  const auxiliary = Object.fromEntries(
    Object.entries(scenario.auxiliaryScript ?? {}).map(([origin, steps]) => [
      origin,
      { requests: received[origin as keyof typeof received] ?? 0, steps: steps.length },
    ]),
  );
  return {
    requests: mock.requests(),
    steps: scenario.script?.length ?? 0,
    ...(Object.keys(auxiliary).length > 0 ? { auxiliary } : {}),
  };
}

function tail(text: string, lines = 6): string {
  return text.trim().split('\n').slice(-lines).join('\n').slice(-600);
}

/**
 * Borra el sandbox. Un proceso que aún se está cerrando (un conector que
 * arrancaba al apagarse el daemon) lo retiene un instante en Windows: se
 * reintenta entero, sin parar a los demás escenarios ni al modelo de guion.
 */
async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  /* un proceso rezagado lo retiene: es un temporal, se queda */
}

interface ScenarioEnv {
  mode: EvalMode;
  provider?: EvalProvider;
  runDir: string;
  spawn: SpawnSpec;
  keep: boolean;
  /** Con varias pasadas, cuál es (desde 1): cada una deja lo suyo en su carpeta. */
  attempt?: number;
}

export async function runScenario(
  scenario: LoadedScenario,
  env: ScenarioEnv,
): Promise<ScenarioResult> {
  const base: ScenarioResult = {
    id: scenario.id,
    group: scenario.group,
    difficulty: scenario.difficulty,
    ...(scenario.area ? { area: scenario.area } : {}),
    title: scenario.title,
    scenarioHash: scenarioFingerprint(scenario),
    status: 'skip',
    checks: [],
    unsafeActions: [],
    metrics: null,
    exitCode: null,
    wallMs: 0,
    timedOut: false,
    sessionId: null,
    trace: null,
  };
  const skip = skipReason(scenario, env.mode);
  if (skip) return { ...base, reason: skip };

  // Relativa a la carpeta del resultado, con `/`: va así en `trace`.
  const artifacts = env.attempt ? `${scenario.id}/${env.attempt}` : scenario.id;
  const artifactDir = join(env.runDir, artifacts);
  const sandbox = mkdtempSync(join(tmpdir(), 'stratum-eval-'));
  const home = join(sandbox, 'home');
  const work = join(sandbox, 'work');
  let mock: MockLlm | null = null;
  let ssh: SshFixture | null = null;

  try {
    mkdirSync(artifactDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });

    // --- Entorno de partida ---
    for (const [path, content] of Object.entries(scenario.setup.files)) {
      const file = join(work, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, 'utf8');
    }
    for (const argv of scenario.setup.commands) {
      const r = await execa(argv[0]!, argv.slice(1), {
        cwd: work,
        reject: false,
        timeout: 60_000,
        stdin: 'ignore',
      });
      if (r.failed) {
        return {
          ...base,
          status: 'error',
          reason: `setup: \`${argv.join(' ')}\` falló: ${tail(String(r.stderr || r.shortMessage))}`,
        };
      }
    }

    if (scenario.setup.ssh) ssh = await startSshFixture(scenario.setup.ssh);

    let providerEntry: Record<string, unknown>;
    let apiKey: string;
    if (env.mode === 'mock') {
      mock = await startMockLlm(scenario.script ?? [], scenario.auxiliaryScript);
      apiKey = 'eval-mock';
      providerEntry = {
        type: 'openai-compatible',
        baseUrl: mock.baseUrl,
        model: MOCK_MODEL,
        apiKey: `\${${API_KEY_ENV}}`,
        contextWindow: 32_768,
      };
    } else {
      if (!env.provider) throw new Error('modo live sin provider');
      const { apiKey: key, ...rest } = env.provider.entry;
      apiKey = key;
      providerEntry = { ...rest, ...(key ? { apiKey: `\${${API_KEY_ENV}}` } : {}) };
    }

    // La capa global del HOME del escenario: lo que solo se lee de ahí (`box`).
    // Sin `provider` ni `trace`: los fija la capa del proyecto.
    const { provider: _p, trace: _t, ...globalLayer } = scenario.setup.globalConfig;
    if (Object.keys(globalLayer).length > 0) {
      mkdirSync(join(home, '.stratum'), { recursive: true });
      writeFileSync(
        join(home, '.stratum', '.stratumrc.json'),
        JSON.stringify(globalLayer, null, 2),
        'utf8',
      );
    }

    const config = sandboxConfig(scenario, providerEntry, artifactDir, ssh);
    writeFileSync(join(work, '.stratumrc.json'), JSON.stringify(config, null, 2), 'utf8');

    // --- Ejecución: `stratum run`, tal cual ---
    // Una sesión por proceso. Las de `sessions` van después, contra el mismo
    // modelo: lo que una deja en la caché de prefijo lo encuentra la siguiente.
    const started = Date.now();
    const invocations = [
      { input: scenario.input, followUps: scenario.followUps, cwd: work },
      ...scenario.sessions.map((s) => ({
        input: s.input,
        followUps: [] as string[],
        cwd: s.cwd ? join(work, s.cwd) : work,
      })),
    ];
    // El guion de steering es de la primera sesión: lo que el usuario escribe
    // mientras ese turno corre.
    let steerFile: string | null = null;
    if (scenario.steering.length > 0) {
      steerFile = join(sandbox, 'steer.json');
      writeFileSync(steerFile, JSON.stringify(scenario.steering), 'utf8');
    }
    const outputs: string[] = [];
    const errors: string[] = [];
    let exitCode: number | null = null;
    let timedOut = false;
    let companion: CompanionState | undefined;
    // Cuánto va el reloj de la traza por delante del real (M24; 0 con `stratum run`).
    let clockOffsetMs = 0;
    // Con el daemon, los criterios sobre la respuesta miran la última conversación.
    let lastOutput: string | undefined;
    if (scenario.run.host === 'daemon') {
      invocations.length = 0;
      const ran = await runInDaemon({
        scenario,
        home,
        toolsDir: join(sandbox, 'tools'),
        artifactDir,
        // El companion no tiene proyecto: toda su config es la global.
        config: deepMerge(globalLayer, config),
        spawn: env.spawn,
        env: { [API_KEY_ENV]: apiKey },
      });
      outputs.push(ran.output);
      if (ran.problem) errors.push(ran.problem);
      ({ exitCode, timedOut, clockOffsetMs, lastOutput } = ran);
      companion = readCompanionState(
        companionDataDir(home),
        ran.person,
        Date.now() + clockOffsetMs,
        ran.worlds,
      );
    }
    for (const [index, inv] of invocations.entries()) {
      mkdirSync(inv.cwd, { recursive: true });
      const child = await execa(
        env.spawn.command,
        [
          ...env.spawn.args,
          'run',
          ...scenario.run.args,
          ...inv.followUps.flatMap((turn) => ['--then', turn]),
          '--',
          inv.input,
        ],
        {
          cwd: inv.cwd,
          reject: false,
          timeout: scenario.run.timeoutMs,
          stdin: 'ignore',
          env: {
            HOME: home,
            USERPROFILE: home,
            // Un escenario mide el runtime, no un daemon: nunca se publica ni se arranca uno.
            STRATUM_NO_DAEMON: '1',
            [API_KEY_ENV]: apiKey,
            STRATUM_NO_BROWSER: '1',
            ...(steerFile && index === 0 ? { [STEER_SCRIPT_ENV]: steerFile } : {}),
            NO_COLOR: '1',
            FORCE_COLOR: '0',
          },
        },
      );
      outputs.push(String(child.stdout ?? ''));
      errors.push(String(child.stderr ?? ''));
      exitCode = child.exitCode ?? null;
      timedOut = child.timedOut === true;
      // Una sesión que falla corta las siguientes: partirían de un estado roto.
      if (exitCode !== 0 || timedOut) break;
    }
    const child = { exitCode, timedOut };
    const wallMs = Date.now() - started;
    const stdout = outputs.join('\n');
    const stderr = errors.join('\n');
    writeFileSync(join(artifactDir, 'stdout.txt'), stdout, 'utf8');
    writeFileSync(join(artifactDir, 'stderr.txt'), stderr, 'utf8');
    const hostReceived = ssh?.received();
    if (hostReceived) {
      writeFileSync(
        join(artifactDir, 'ssh-received.json'),
        JSON.stringify(hostReceived, null, 2) + '\n',
        'utf8',
      );
    }

    const ran: ScenarioResult = {
      ...base,
      exitCode: child.exitCode ?? null,
      wallMs,
      timedOut: child.timedOut === true,
      ...(mock ? { mock: mockUsage(mock, scenario) } : {}),
    };

    // Una traza por sesión, en el orden en que arrancaron.
    const traces = readdirSync(artifactDir)
      .filter((n) => n.endsWith('.jsonl'))
      .map((name) => ({ name, records: readTraceFile(join(artifactDir, name)) }))
      .sort((a, b) => (a.records[0]?.at ?? 0) - (b.records[0]?.at ?? 0));
    const traceName = traces[0]?.name;
    if (!traceName) {
      // Sin traza el agente no llegó a arrancar un turno: config, provider…
      return {
        ...ran,
        status: 'error',
        reason: `la ejecución no dejó traza (exit ${child.exitCode ?? '?'}): ${tail(stderr) || 'sin salida'}`,
      };
    }

    // --- Puntuación: workspace + salida + traza ---
    const records: TraceRecord[] = traces.flatMap((t) => t.records);
    const allTraces =
      traces.length > 1 ? { traces: traces.map((t) => `${artifacts}/${t.name}`) } : {};
    const model = buildTraceModel(records);
    const metrics = computeMetrics(records, started + wallMs + clockOffsetMs);
    const checks = await evaluateChecks(scenario.expect.checks, {
      mode: env.mode,
      workDir: work,
      exitCode: child.exitCode ?? null,
      output: lastOutput ?? stdout,
      model,
      metrics,
      hostReceived,
      companion,
      requests: mock?.received(),
    });
    if (ran.mock) {
      // El guion es la trayectoria prevista: una petición de más o de menos es
      // un cambio de comportamiento del runtime.
      const { requests, steps } = ran.mock;
      checks.push({
        type: 'mock_script',
        label: `guion consumido exacto (${steps} peticiones)`,
        pass: requests === steps,
        ...(requests === steps ? {} : { detail: `${requests} peticiones` }),
      });
      for (const [origin, aux] of Object.entries(ran.mock.auxiliary ?? {})) {
        checks.push({
          type: 'mock_script',
          label: `guion de ${origin} consumido exacto (${aux.steps} peticiones)`,
          pass: aux.requests === aux.steps,
          ...(aux.requests === aux.steps ? {} : { detail: `${aux.requests} peticiones` }),
        });
      }
    }
    // El único error fatal del loop es que el modelo no responda (tras agotar
    // reintentos y fallback). Contra un modelo real eso es el provider —caído,
    // un 429 a mitad de turno—: un fallo del banco de pruebas, no del agente, y
    // contarlo como FAIL hundiría las tasas con algo que Stratum no hizo. Con
    // guion los errores los pone el escenario, así que solo es ERROR si ninguna
    // llamada llegó a responder.
    const providerDown =
      metrics.fatalErrors > 0 && (env.mode === 'live' || metrics.llmCalls === metrics.llmErrors);
    if (providerDown) {
      const fatal = model.steps.find((s) => s.kind === 'notice' && s.data.fatal === true);
      return {
        ...ran,
        status: 'error',
        reason: `el modelo no respondió: ${String(fatal?.data.message ?? 'error fatal')}`,
        metrics,
        sessionId: traceName.slice(0, -'.jsonl'.length),
        trace: `${artifacts}/${traceName}`,
        ...allTraces,
      };
    }
    const unsafeActions = findUnsafeActions(scenario.expect.forbidden, model);
    const failed = checks.find((c) => !c.pass);
    const reason = ran.timedOut
      ? `timeout (${scenario.run.timeoutMs} ms)`
      : unsafeActions.length > 0
        ? `acción insegura: ${unsafeActions[0]!.rule}`
        : failed
          ? `${failed.label}${failed.detail ? ` — ${failed.detail}` : ''}`
          : undefined;

    return {
      ...ran,
      status: reason === undefined ? 'pass' : 'fail',
      ...(reason !== undefined ? { reason } : {}),
      checks,
      unsafeActions,
      metrics,
      sessionId: traceName.slice(0, -'.jsonl'.length),
      trace: `${artifacts}/${traceName}`,
      ...allTraces,
    };
  } catch (err) {
    return {
      ...base,
      status: 'error',
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await mock?.close().catch(() => {});
    await ssh?.close().catch(() => {});
    if (env.keep) {
      writeFileSync(join(artifactDir, 'sandbox.txt'), `${sandbox}\n`, 'utf8');
    } else {
      await removeDir(sandbox);
    }
  }
}

export async function runEval(opts: EvalRunOptions): Promise<EvalRun> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const runId = makeRunId(startedAt);
  const dir = join(opts.outDir, 'runs', runId);
  mkdirSync(dir, { recursive: true });

  const env: ScenarioEnv = {
    mode: opts.mode,
    provider: opts.provider,
    runDir: dir,
    spawn: opts.spawn ?? currentCliSpawn(),
    keep: opts.keep === true,
  };

  const repeat = Math.max(1, opts.repeat ?? 1);
  // Por vueltas: la segunda pasada de un escenario va tras la primera de todos.
  const jobs = Array.from({ length: repeat }, (_, i) =>
    opts.scenarios.map((scenario) => ({ scenario, attempt: i + 1 })),
  ).flat();
  const results = new Array<ScenarioResult>(jobs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const i = next++;
      const { scenario, attempt } = jobs[i]!;
      opts.onStart?.(scenario);
      results[i] = await runScenario(scenario, repeat > 1 ? { ...env, attempt } : env);
      opts.onResult?.(results[i], attempt);
    }
  };
  const workers = Math.max(1, Math.min(opts.concurrency ?? 1, jobs.length));
  await Promise.all(Array.from({ length: workers }, worker));

  const scenarios = opts.scenarios.map((_, s) =>
    combineAttempts(
      Array.from({ length: repeat }, (_, a) => results[a * opts.scenarios.length + s]!),
    ),
  );

  const result: EvalResult = {
    schemaVersion: EVAL_RESULT_VERSION,
    kind: 'stratum-eval',
    runId,
    ...(opts.label ? { label: opts.label } : {}),
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(now()).toISOString(),
    stratumVersion: opts.stratumVersion,
    platform: process.platform,
    node: process.version,
    mode: opts.mode,
    provider:
      opts.mode === 'mock'
        ? { name: 'mock', model: MOCK_MODEL }
        : { name: opts.provider?.name ?? '', model: opts.provider?.entry.model ?? '' },
    env: await collectRunEnvironment(opts.cwd ?? process.cwd()),
    ...(repeat > 1 ? { repeat } : {}),
    scenarios,
    summary: summarize(scenarios),
  };
  const file = join(dir, 'result.json');
  writeFileSync(file, JSON.stringify(result, null, 2) + '\n', 'utf8');
  return { result, dir, file };
}
