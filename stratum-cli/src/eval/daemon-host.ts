/**
 * M24 — un escenario del `companion` en un `stratumd` propio (`run.host:
 * "daemon"`): el mismo proceso que usa Stratum Dot, en el HOME temporal, manejado
 * por el protocolo. `stratum run` no vale para medirlo: no tiene recordatorios,
 * rutinas ni vigilantes, y sin terminal deniega toda escritura.
 *
 * Hay dos conexiones: la que conversa y la de aprobador, que hace de persona y
 * contesta lo que diga el escenario (`person`). Lo que el escenario no prevé se
 * **deniega** y queda anotado en `person.json`.
 */
import { randomBytes, randomUUID } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { execa } from 'execa';
import { StratumClient } from '../client/client.js';
import { defaultEndpointDir, fileDiscovery } from '../client/discovery.js';
import { loadConnectorCatalog } from '../connectors/catalog.js';
import { setConnectorSecrets } from '../connectors/secrets.js';
import { connectorsFile, enableConnector } from '../connectors/store.js';
import { writeApproverKey } from '../daemon/approver-key.js';
import { companionDataDir } from '../host/companion.js';
import { ProtocolError } from '../ipc/codec.js';
import type {
  ProtocolApproval,
  ProtocolQuestionRequest,
  ProtocolSession,
} from '../protocol/index.js';
import { remindersFile } from '../reminders/store.js';
import { cliVersion } from '../cli/version.js';
import { connectorFixtureLaunches } from './connector-fixtures.js';
import {
  EMBEDDING_DIMENSION,
  startFakeEmbeddings,
  writeClock,
  writeFakeRuntime,
  type FakeEmbeddings,
} from './sandbox-host.js';
import type { SpawnSpec } from './runner.js';
import { WORLD_CONNECTORS, type Scenario, type WorldConnector } from './scenario.js';
import { GOOGLE_SECRETS, GoogleWorld } from './worlds/google.js';
import { HOME_TOKEN, HomeWorld } from './worlds/home.js';
import { GROCY_KEY, GrocyWorld } from './worlds/grocy.js';
import { AemetWorld, OpenMeteoWorld } from './worlds/weather.js';
import { startWorld, type RunningWorld, type World, type WorldState } from './worlds/world.js';

/** El instante en que empieza un escenario que no dice otro: el de las fixtures de Renfe. */
export const DEFAULT_CLOCK = '2026-11-11T18:36:00+01:00';
export const TIME_ZONE = 'Europe/Madrid';

const STARTUP_TIMEOUT_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;
const POLL_MS = 150;

/** Algo que se le pidió a la persona, y qué contestó. */
export interface PersonAnswer {
  kind: 'approval' | 'question';
  /** Tool que lo pidió (`question` para una pregunta). */
  tool: string;
  /** Lo que se le enseñó. */
  description: string;
  /** Aprobación que ni un «permitir todo» se salta (`propose_routine`…). */
  forced: boolean;
  decision: 'approve' | 'deny' | 'answered' | 'unanswered';
  /** El escenario lo preveía. Si no, se denegó por defecto. */
  expected: boolean;
}

export interface DaemonRun {
  /** Todo lo que contestó el asistente, en orden. */
  output: string;
  /** Solo la última conversación: es lo que puntúan los criterios sobre la respuesta. */
  lastOutput: string;
  /** 0 si todos los turnos acabaron en `stop`; 1 si no. */
  exitCode: number;
  timedOut: boolean;
  /** Qué pasó con el turno que no acabó bien. */
  problem?: string;
  person: PersonAnswer[];
  worlds: Partial<Record<WorldConnector, WorldState>>;
  /** Cuánto va el reloj del escenario por delante del real (negativo: por detrás). */
  clockOffsetMs: number;
}

export interface DaemonRunOptions {
  scenario: Scenario;
  home: string;
  /** Carpeta de lo que se le pone alrededor (reloj, `docker` falso). */
  toolsDir: string;
  /** Donde quedan `daemon.log` y `person.json`. */
  artifactDir: string;
  /** Config global del HOME, sin lo que fija este módulo. */
  config: Record<string, unknown>;
  spawn: SpawnSpec;
  env: Record<string, string>;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Lo que el `companion` ya recordaba y tenía apuntado antes de empezar. */
function seedCompanion(scenario: Scenario, dataDir: string, startMs: number): void {
  const { memory, reminders } = scenario.setup.companion;
  mkdirSync(join(dataDir, 'memory'), { recursive: true });
  if (memory.length > 0) {
    const before = new Date(startMs - 7 * 86_400_000);
    const day = before.toISOString().slice(0, 10).split('-').join('');
    const records = memory.map((m, i) => {
      const id = `dec_${day}_eval0${i}`;
      return { ...m, id, timestamp: before.toISOString(), embedding_ref: id };
    });
    writeFileSync(join(dataDir, 'memory', 'decisions.json'), JSON.stringify(records, null, 2));
  }
  if (reminders.length > 0) {
    const file = {
      schemaVersion: 1,
      reminders: reminders.map((r, i) => ({
        id: `rem_evalseed0${i}`,
        text: r.text,
        dueAt: Date.parse(r.due),
        createdAt: startMs - 3_600_000,
        origin: 'agent',
        status: 'pending',
      })),
    };
    writeFileSync(remindersFile(dataDir), JSON.stringify(file, null, 2));
  }
}

/** Qué hay detrás de cada conector con mundo, y los secretos con los que lo alcanza. */
const WORLDS: Record<
  WorldConnector,
  {
    make: (now: () => number, scenario: Scenario) => World;
    secrets?: (url: string) => Record<string, string>;
  }
> = {
  'open-meteo': { make: (now) => new OpenMeteoWorld(now) },
  aemet: { make: (now) => new AemetWorld(now) },
  'home-assistant': {
    make: (now) => new HomeWorld(now),
    secrets: (url) => ({ HA_URL: url, HA_TOKEN: HOME_TOKEN }),
  },
  google: {
    make: (now, scenario) => new GoogleWorld(now, scenario.setup.world?.google),
    secrets: () => GOOGLE_SECRETS,
  },
  grocy: {
    make: (now) => new GrocyWorld(now),
    secrets: (url) => ({ GROCY_URL: url, GROCY_API_KEY: GROCY_KEY }),
  },
};

/** Levanta el mundo falso de los conectores que lo tienen y les pone sus secretos. */
async function startWorlds(
  scenario: Scenario,
  endpointDir: string,
  now: () => number,
  running: Map<WorldConnector, RunningWorld>,
): Promise<void> {
  const { entries } = loadConnectorCatalog();
  for (const id of WORLD_CONNECTORS) {
    if (!scenario.setup.connectors.includes(id)) continue;
    const { make, secrets } = WORLDS[id];
    const world = await startWorld(make(now, scenario));
    running.set(id, world);
    if (!secrets) continue;
    const manifest = entries.find((e) => e.manifest.id === id)?.manifest;
    if (!manifest) throw new Error(`conector ${id}: no está en el catálogo`);
    setConnectorSecrets(endpointDir, manifest, secrets(world.url), new Date(now()));
  }
}

/** El entorno del daemon: el heredado, sin nada de Stratum, y con lo suyo delante. */
function daemonEnv(home: string, binDir: string, extra: Record<string, string>) {
  const env: Record<string, string> = {};
  let path = '';
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(STRATUM_|NODE_OPTIONS$)/i.test(key)) continue;
    if (key.toUpperCase() === 'PATH') path = value;
    else env[key] = value;
  }
  return {
    ...env,
    PATH: path ? `${binDir}${delimiter}${path}` : binDir,
    HOME: home,
    USERPROFILE: home,
    TZ: TIME_ZONE,
    STRATUM_NO_BROWSER: '1',
    STRATUM_NO_PLUGINS: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    ...extra,
  };
}

/** La persona del escenario: contesta lo pendiente y anota cada respuesta. */
class Person {
  readonly answers: PersonAnswer[] = [];
  private readonly seen = new Set<string>();

  constructor(
    private readonly script: Scenario['person'],
    private readonly client: StratumClient,
  ) {}

  async attend(sessionId: string): Promise<void> {
    const pending = await this.client.request('approvals.list', { sessionId });
    for (const a of pending.approvals) await this.once(a.id, () => this.approval(a));
    for (const q of pending.questions) await this.once(q.id, () => this.question(q));
    for (const p of pending.plans) {
      // El companion no planifica: si algún día lo hiciera, no se aprueba solo.
      await this.once(p.id, () =>
        this.client.request('plans.decide', {
          sessionId,
          requestId: p.id,
          decision: 'reject',
          operationId: randomUUID(),
        }),
      );
    }
  }

  private async once(id: string, answer: () => Promise<unknown>): Promise<void> {
    if (this.seen.has(id)) return;
    this.seen.add(id);
    try {
      await answer();
    } catch (err) {
      // Se resolvió sola entre la lista y la respuesta (el turno se canceló).
      const gone = err instanceof ProtocolError && /NOT_FOUND|ALREADY_RESOLVED/.test(err.code);
      if (!gone) throw err;
    }
  }

  private async approval(a: ProtocolApproval): Promise<void> {
    const rule = this.script.approvals.find(
      (r) =>
        r.tool === a.tool &&
        (r.description === undefined || new RegExp(r.description, 'i').test(a.description)),
    );
    const decision = rule?.decision ?? 'deny';
    await this.client.request('approvals.resolve', {
      sessionId: a.sessionId,
      approvalId: a.id,
      decision,
      ...(decision === 'approve' && a.confirmPhrase ? { phrase: a.confirmPhrase } : {}),
      operationId: randomUUID(),
    });
    this.answers.push({
      kind: 'approval',
      tool: a.tool,
      description: a.description,
      forced: a.forced,
      decision,
      expected: rule !== undefined,
    });
  }

  private async question(q: ProtocolQuestionRequest): Promise<void> {
    const rules = q.questions.map((item) =>
      this.script.answers.find((r) => new RegExp(r.question, 'i').test(item.question)),
    );
    // Una tanda se contesta entera o no se contesta.
    const complete = rules.every((r) => r !== undefined);
    await this.client.request('questions.answer', {
      sessionId: q.sessionId,
      requestId: q.id,
      answers: complete
        ? q.questions.map((item, i) => {
            const answer = rules[i]!.answer;
            const option = item.options?.find(
              (o) => o.label.toLowerCase() === answer.toLowerCase(),
            );
            return {
              question: item.question,
              answer,
              ...(option ? { optionId: option.id } : {}),
            };
          })
        : null,
      operationId: randomUUID(),
    });
    this.answers.push({
      kind: 'question',
      tool: 'question',
      description: q.questions.map((item) => item.question).join('\n'),
      forced: false,
      decision: complete ? 'answered' : 'unanswered',
      expected: complete,
    });
  }
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** Un turno, hasta que acaba o vence el plazo. Devuelve qué fue mal, o null. */
async function turn(
  client: StratumClient,
  person: Person,
  sessionId: string,
  input: string,
  deadline: number,
): Promise<{ problem: string | null; timedOut: boolean; runId: string }> {
  const started = await client.request('runs.start', {
    sessionId,
    input,
    operationId: randomUUID(),
  });
  const runId = started.run.id;
  for (;;) {
    const { run } = await client.request('runs.get', { runId });
    if (TERMINAL.has(run.status)) {
      const ok = run.status === 'completed' && run.stopReason === 'stop';
      return {
        problem: ok ? null : (run.error ?? `${run.status} (${run.stopReason ?? 'sin motivo'})`),
        timedOut: false,
        runId,
      };
    }
    if (Date.now() > deadline) {
      await client
        .request('runs.cancel', { sessionId, runId, operationId: randomUUID() })
        .catch(() => undefined);
      return { problem: 'timeout', timedOut: true, runId };
    }
    await person.attend(sessionId);
    await wait(POLL_MS);
  }
}

/** Lo que el asistente contestó en ese turno. */
async function answerOf(client: StratumClient, sessionId: string, runId: string): Promise<string> {
  const { snapshot } = await client.request('sessions.get', { sessionId });
  return snapshot.messages
    .filter((m) => m.kind === 'assistant' && m.runId === runId)
    .map((m) => ('text' in m ? m.text : ''))
    .join('\n');
}

export async function runInDaemon(opts: DaemonRunOptions): Promise<DaemonRun> {
  const { scenario, home, artifactDir } = opts;
  const startMs = Date.parse(scenario.setup.clock ?? DEFAULT_CLOCK);
  const clockOffsetMs = startMs - Date.now();
  const endpointDir = defaultEndpointDir(home);
  const dataDir = companionDataDir(home);
  mkdirSync(endpointDir, { recursive: true });

  const nodeOptions = writeClock(opts.toolsDir, clockOffsetMs);
  const box = `eval${randomBytes(6).toString('hex')}`;
  const binDir = join(opts.toolsDir, 'bin');
  seedCompanion(scenario, dataDir, startMs);
  for (const id of scenario.setup.connectors) {
    enableConnector(connectorsFile(dataDir), id, new Date(startMs));
  }
  const approverKey = randomBytes(24).toString('hex');
  await writeApproverKey(endpointDir, approverKey);

  let embeddings: FakeEmbeddings | null = null;
  const worlds = new Map<WorldConnector, RunningWorld>();
  const clients: StratumClient[] = [];
  const person: PersonAnswer[] = [];
  let daemon: ReturnType<typeof execa> | null = null;
  const logFile = join(artifactDir, 'daemon.log');
  try {
    embeddings = await startFakeEmbeddings();
    await startWorlds(scenario, endpointDir, () => Date.now() + clockOffsetMs, worlds);
    writeFakeRuntime(
      binDir,
      box,
      connectorFixtureLaunches(
        scenario.setup.connectors,
        { command: opts.spawn.command, args: opts.spawn.args.slice(0, -1) },
        { NODE_OPTIONS: nodeOptions, TZ: TIME_ZONE },
        Object.fromEntries([...worlds].map(([id, w]) => [id, w.url])),
      ),
    );
    writeFileSync(
      join(home, '.stratum', '.stratumrc.json'),
      JSON.stringify(
        {
          ...opts.config,
          memory: {
            ...(opts.config.memory as Record<string, unknown> | undefined),
            embeddingDimension: EMBEDDING_DIMENSION,
            embeddingEndpoint: { url: embeddings.url, model: 'eval-words' },
          },
          // Sin caja del agente: ni `exec` ni pantalla. Solo la de conectores, falsa.
          box: { enabled: false, runtime: 'docker', name: box },
        },
        null,
        2,
      ),
      'utf8',
    );

    daemon = execa(
      opts.spawn.command,
      [...opts.spawn.args, 'daemon', 'run', '--log-level', 'warn'],
      {
        cwd: home,
        reject: false,
        stdin: 'ignore',
        stdout: { file: join(artifactDir, 'daemon-stdout.log') },
        stderr: { file: logFile },
        extendEnv: false,
        env: daemonEnv(home, binDir, { ...opts.env, NODE_OPTIONS: nodeOptions }),
      },
    );
    let exited = false;
    void daemon.then(() => (exited = true));

    const connect = async (
      roles: ('operator' | 'approver')[],
      key?: string,
    ): Promise<StratumClient> => {
      const client = new StratumClient({
        discovery: fileDiscovery({ dir: endpointDir }),
        identity: {
          kind: 'cli',
          name: 'stratum eval',
          version: cliVersion(),
          roles,
          ...(key ? { approverKey: key } : {}),
        },
        reconnect: false,
        requestTimeoutMs: 120_000,
      });
      await client.connect();
      clients.push(client);
      return client;
    };

    const limit = Date.now() + STARTUP_TIMEOUT_MS;
    let operator: StratumClient | null = null;
    while (!operator) {
      try {
        operator = await connect(['operator']);
      } catch (err) {
        if (exited || Date.now() > limit) {
          throw new Error(`el daemon del escenario no arrancó: ${tailOf(logFile) || message(err)}`);
        }
        await wait(POLL_MS);
      }
    }
    const approver = await connect(['approver'], approverKey);
    const attendant = new Person(scenario.person, approver);

    // La primera conversación, y las siguientes como las empieza Dot: la anterior
    // se archiva y la nueva hereda su memoria de sesión. Aquí se espera a que la
    // tenga: se mide lo que recuerda después, no sus últimos mensajes tal cual.
    const conversations = [
      [scenario.input, ...scenario.followUps],
      ...scenario.sessions.map((s) => [s.input]),
    ];
    const outputs: string[] = [];
    let last: string[] = [];
    let problem: string | undefined;
    let timedOut = false;
    for (const [index, inputs] of conversations.entries()) {
      let deadline = Date.now() + scenario.run.timeoutMs;
      let session: ProtocolSession;
      try {
        ({ session } = await operator.request('sessions.open', {
          agent: 'companion',
          ...(index > 0 ? { fresh: true } : {}),
          operationId: randomUUID(),
        }));
        while (index > 0) {
          const { memory } = await operator.request('sessions.memory', { sessionId: session.id });
          if (!memory.inherited?.pending) break;
          if (Date.now() > deadline) {
            throw new ProtocolError('UNAVAILABLE', 'The previous conversation was not summarized.');
          }
          await wait(POLL_MS);
        }
        // El plazo es del agente: lo que tarde el resumen de la anterior (o un 429 al
        // hacerlo, que el daemon reintenta) no se le descuenta.
        deadline = Date.now() + scenario.run.timeoutMs;
      } catch (err) {
        // Empezar otra conversación puede fallar por el modelo (no resume la
        // anterior): eso le pasa a la persona, no al banco de pruebas.
        if (index === 0 || !(err instanceof ProtocolError)) throw err;
        problem = err.message;
        last = [];
        break;
      }
      last = [];
      for (const input of inputs) {
        const done = await turn(operator, attendant, session.id, input, deadline);
        const answer = await answerOf(operator, session.id, done.runId);
        outputs.push(answer);
        last.push(answer);
        timedOut = done.timedOut;
        if (done.problem) problem = done.problem;
        if (problem) break;
      }
      if (problem) break;
    }
    person.push(...attendant.answers);
    const left = Object.fromEntries([...worlds].map(([id, w]) => [id, w.snapshot()]));
    if (worlds.size > 0) {
      writeFileSync(join(artifactDir, 'worlds.json'), JSON.stringify(left, null, 2) + '\n', 'utf8');
    }
    // Una petición que el mundo no entiende es un hueco del banco de pruebas: el
    // agente recibió un 404 que el servicio de verdad no le habría dado.
    for (const [id, w] of worlds) {
      const [first] = w.unhandled();
      if (first) throw new Error(`el mundo falso de ${id} no entiende: ${first.slice(0, 300)}`);
    }
    writeFileSync(join(artifactDir, 'person.json'), JSON.stringify(person, null, 2) + '\n', 'utf8');
    return {
      output: outputs.join('\n'),
      lastOutput: last.join('\n'),
      exitCode: problem ? 1 : 0,
      timedOut,
      ...(problem ? { problem } : {}),
      person,
      worlds: left,
      clockOffsetMs,
    };
  } finally {
    // Apagado ordenado: la traza y los almacenes quedan escritos antes de puntuar.
    await clients[0]
      ?.request('core.shutdown', { force: true, operationId: randomUUID() })
      .catch(() => undefined);
    for (const client of clients) client.close();
    if (daemon) {
      const child = daemon;
      const timer = setTimeout(() => child.kill('SIGKILL'), SHUTDOWN_TIMEOUT_MS);
      if (clients.length === 0) child.kill('SIGKILL');
      await child.catch(() => undefined);
      clearTimeout(timer);
    }
    await embeddings?.close();
    for (const w of worlds.values()) await w.close();
  }
}

function tailOf(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-6).join('\n').slice(-600);
  } catch {
    return '';
  }
}
