/**
 * Hito 8A — Subagente (§12.16). Un subagente es una instancia del MISMO ReactLoop
 * con contexto aislado, su propio ProviderRouter y el toolset restringido por un
 * perfil. No es una clase nueva ni un pipeline: misma filosofía que /init (Hito
 * 2.5) y plan (Hito 7). `runSubagent` lo lanza, lo ejecuta a término de forma
 * bloqueante y devuelve un SubagentResult compacto y truncado.
 */
import { isAbsolute, posix, relative, resolve } from 'path';
import type { StratumConfig } from '../config/schema.js';
import type { SkillRegistry } from '../skills/registry.js';
import type { ToolRegistry } from '../tools/registry.js';
import type {
  AgentEvent,
  AgentProfile,
  ApprovalGrantLookup,
  ConfirmRequest,
  DestructiveDecision,
  DiagnosticsProvider,
  DestructivePolicy,
  Message,
  RunOptions,
  SubagentResult,
  SubagentRouter,
  SubagentStatus,
  TokenStatus,
  SubagentTask,
} from './types.js';
import { ReactLoop } from './harness.js';
import { ProviderRouter } from '../providers/router.js';
import { buildSystemPrompt } from './system-prompt.js';
import { resolveSubagentBudget, strictestPolicy } from './profiles.js';
import { prepareGuideIndex } from './guides.js';
import { truncateToolOutput } from '../tools/truncate.js';
import { getLogger } from '../logging/index.js';
import { FileStateTracker } from '../tools/fs/file-state.js';
import type { JobManager } from '../jobs/manager.js';
import type { RuntimeInbox } from './inbox.js';
import { pausableTimeout, type PauseController } from './pause.js';
import type { TraceScope } from '../trace/recorder.js';
import { processSessionEnv, type SessionEnv } from '../runtime/session-env.js';
import type { PluginHost } from '../plugins/host.js';

const log = getLogger('agent.subagent');

/** Cap del resultado inyectado de vuelta al padre (reutiliza el cap de tool outputs). */
const RESULT_SUMMARY_CAP = 30_000;

export interface RunSubagentOptions {
  task: SubagentTask;
  profile: AgentProfile;
  registry: ToolRegistry;
  config: StratumConfig;
  /** Signal del padre; se encadena con el timeout del presupuesto (§12.12). */
  parentSignal: AbortSignal;
  /** Política destructiva del padre, usada si el perfil no define una propia. */
  parentDestructivePolicy?: DestructivePolicy;
  /**
   * Id de sesión del padre. El hijo lo hereda para que lo que escriba fuera de
   * la sesión (auditoría SSH, §12.14) se atribuya a la misma conversación.
   */
  sessionId?: string;
  /** Callback de confirmación del padre: el subagente nunca posee la TTY (§12.16). */
  onConfirmDestructive?: (req: ConfirmRequest) => Promise<DestructiveDecision>;
  /** M17 — las concesiones temporales de la sesión del padre. */
  approvalGrants?: ApprovalGrantLookup;
  /**
   * Factory del router del hijo. Si se omite, se construye un `ProviderRouter`
   * propio desde la config. Punto de inyección para tests.
   */
  makeRouter?: () => SubagentRouter;
  /**
   * Callback de eventos del loop hijo (Hito 8C). Cuando se pasa, `runSubagent`
   * lo invoca con CADA `AgentEvent` que emite el hijo, para que el orquestador
   * los re-emita envueltos como `subagent_event` (árbol vivo, inspector). El
   * `done` del hijo también se reporta. Best-effort: nunca debe lanzar.
   */
  onEvent?: (event: AgentEvent) => void;
  /**
   * Skills de la sesión del padre (Hito 12). El hijo no redescubre: el índice
   * se resuelve una vez por sesión y se hereda, y `read_skill` sirve el mismo.
   */
  skills?: SkillRegistry;
  /** Hito 17 — modo read-only del padre: el hijo nunca puede escribir por él. */
  readOnly?: boolean;
  diagnosisTargets?: readonly string[];
  diagnosisScope?: RunOptions['diagnosisScope'];
  /**
   * Jobs en segundo plano de la sesión. El hijo los crea con su propio scope
   * (su id) y solo ve los suyos; quien lo lanza cierra ese scope al terminar.
   */
  jobs?: JobManager;
  /** Runtime Inbox de la sesión: el hijo solo drena los eventos de su scope. */
  inbox?: RuntimeInbox;
  /** Pausa cooperativa del run del padre: el hijo espera en los mismos puntos seguros. */
  pause?: PauseController;
  /** Hito 17 — el padre trabaja bajo un plan aprobado (satisface `requirePlan`). */
  planApproved?: boolean;
  /** Scope de traza de este hijo (`TraceScope.child`): sus pasos cuelgan del subagente. */
  trace?: TraceScope;
  /** Entorno de la sesión del padre. Sin él —tests— se usa el del proceso. */
  env?: SessionEnv;
  /**
   * Diagnósticos del language server del padre (UX-2b). El hijo no arranca
   * servers propios: hereda el mismo manager de la sesión.
   */
  diagnostics?: DiagnosticsProvider;
  /** PL1 — plugins de la sesión: el hijo pasa por los mismos vetos que el padre. */
  plugins?: PluginHost;
  evidenceSink?: import('./incident.js').EvidenceSink;
  failedReadSink?: import('./incident.js').FailedReadSink;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Genera un id de subagente: `sub_YYYYMMDD_HHMMSS_<rnd>`. */
export function generateSubagentId(): string {
  const now = new Date();
  const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const rnd = Math.random().toString(36).slice(2, 7);
  return `sub_${date}_${time}_${rnd}`;
}

/** Construye el mensaje de usuario que aísla al hijo: fragmento del perfil + task + refs. */
function buildTaskInjection(profile: AgentProfile, task: SubagentTask): string {
  const parts = [profile.systemPromptFragment.trim(), '', '# Task', task.task];
  if (task.context && task.context.length > 0) {
    parts.push(
      '',
      '# Relevant files (read them yourself with read_file; they are shared, mutable working files)',
      ...task.context.map((p) => `- ${p}`),
    );
  }
  return parts.join('\n');
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function statusErrorText(status: SubagentStatus): string | undefined {
  switch (status) {
    case 'budget_exceeded':
      return 'Subagent exhausted its iteration/time budget before finishing.';
    case 'cancelled':
      return 'Subagent was cancelled.';
    case 'failed':
      return 'Subagent failed.';
    default:
      return undefined;
  }
}

/**
 * Ejecuta un subagente a término. Contexto aislado (NO hereda el historial del
 * padre), ProviderRouter propio (un fallback del hijo no muta el del padre),
 * toolset por perfil + profundidad = 1 (delegate_task oculto), signal encadenado
 * con el timeout del presupuesto. Nunca lanza: los fallos vuelven como
 * SubagentResult{status:'failed'} para que el padre los reciba como tool result.
 */
export async function runSubagent(opts: RunSubagentOptions): Promise<SubagentResult> {
  // Pared de tiempo del presupuesto. No corre mientras el run está en pausa:
  // una pausa no caduca sola y no puede agotarle el tiempo a un hijo que espera.
  const budget = resolveSubagentBudget(opts.profile, opts.config.agents);
  const clock =
    budget.timeoutMs && budget.timeoutMs > 0 ? pausableTimeout(budget.timeoutMs, opts.pause) : null;
  try {
    return await runSubagentWithin(opts, clock?.signal ?? null);
  } finally {
    clock?.dispose();
  }
}

async function runSubagentWithin(
  opts: RunSubagentOptions,
  timeLimit: AbortSignal | null,
): Promise<SubagentResult> {
  const { task, profile, registry, config, parentSignal } = opts;
  const env = opts.env ?? processSessionEnv();
  const start = Date.now();
  const filesChanged = new Map<string, 'created' | 'modified' | 'deleted'>();
  const pendingCalls = new Map<string, { name: string; input: Record<string, unknown> }>();
  const decisions: string[] = [];
  let iterations = 0;
  let tokens: number | undefined;
  let tokenStatus: TokenStatus = 'unavailable';
  let currentText = '';
  let lastError: string | undefined;

  // Signal encadenado: cancelación del padre + pared de tiempo del presupuesto.
  const budget = resolveSubagentBudget(profile, config.agents);
  const readOnly = opts.readOnly === true || profile.readOnly === true;
  let signal = parentSignal;
  if (timeLimit) signal = AbortSignal.any([parentSignal, timeLimit]);

  // Router PROPIO por hijo (§12.16): barato, sin conexiones persistentes. Un
  // switch/fallback del hijo muere con el hijo y no toca al padre.
  let router: SubagentRouter;
  try {
    if (opts.makeRouter) {
      router = opts.makeRouter();
    } else {
      const pr = new ProviderRouter(config, profile.provider);
      if (profile.model) pr.switchModel(profile.model);
      router = pr;
    }
  } catch (err) {
    log.warn('subagent router init failed', { id: task.id, profile: profile.name, err });
    return {
      id: task.id,
      status: 'failed',
      summary: '',
      filesChanged: [],
      usage: { iterations: 0, tokenStatus: 'unavailable', durationMs: Date.now() - start },
      error: `No se pudo inicializar el provider del perfil '${profile.name}': ${msg(err)}`,
    };
  }

  // Contexto aislado: solo system (con marca de subagente) + la task inyectada.
  const messages: Message[] = [
    {
      role: 'system',
      // Índice de guías propio: los ficheros ya los materializó el padre (mismo
      // cwd, mismo fingerprint), pero la tabla no puede heredarse tal cual —
      // incluiría `work-routing`, y un subagente no delega.
      content: buildSystemPrompt(config, undefined, {
        modelId: router.model,
        providerName: router.providerName,
        isSubagent: true,
        skills: opts.skills?.promptBlock(),
        readOnly,
        cwd: env.cwd,
        guides: prepareGuideIndex(
          config,
          { isSubagent: true, testCommand: config.tools.testCommand },
          env.cwd,
        ),
      }),
    },
    { role: 'user', content: buildTaskInjection(profile, task) },
  ];

  const loop = new ReactLoop(
    router.getActive(),
    registry,
    messages,
    config,
    router.model,
    router.contextWindow,
    router,
    {
      toolsetFilter: { allowedTools: profile.allowedTools, isSubagent: true },
      // Propio, no el del padre: lo que escribe el hijo no cuenta como leído
      // por el padre, que tendrá que releerlo antes de sobrescribirlo.
      fileState: new FileStateTracker(),
      skills: opts.skills,
      env,
      diagnostics: opts.diagnostics,
      plugins: opts.plugins,
      evidenceSink: opts.evidenceSink,
      failedReadSink: opts.failedReadSink,
      pluginAgent: { kind: 'subagent', profile: profile.name, id: task.id },
    },
  );

  const runOpts: RunOptions = {
    signal,
    sessionId: opts.sessionId,
    // Hito 15: la política del perfil solo endurece la del padre. Antes la
    // sustituía, y un perfil con `allow` convertía un --deny-destructive en allow.
    destructivePolicy: strictestPolicy(
      opts.parentDestructivePolicy ?? 'ask',
      profile.destructivePolicy,
    ),
    onConfirmDestructive: opts.onConfirmDestructive,
    approvalGrants: opts.approvalGrants,
    readOnly,
    diagnosisTargets: opts.diagnosisTargets,
    diagnosisScope: opts.diagnosisScope,
    planApproved: opts.planApproved,
    // Jobs en segundo plano: el mismo manager de la sesión, con scope propio.
    jobs: opts.jobs,
    jobScope: task.id,
    inbox: opts.inbox,
    pause: opts.pause,
    maxIterations: budget.maxIterations,
    maxTokens: budget.maxTokens,
    trace: opts.trace,
  };

  log.info('subagent run', {
    id: task.id,
    profile: profile.name,
    provider: router.providerName,
    model: router.model,
    maxIterations: budget.maxIterations,
    timeoutMs: budget.timeoutMs,
  });

  let stopReason = 'stop';
  try {
    for await (const ev of loop.run(runOpts)) {
      opts.trace?.event(ev);
      // Re-emitir cada evento del hijo hacia el orquestador (Hito 8C): la UI lo
      // envuelve como subagent_event bajo el nodo de este subagente. Best-effort.
      if (opts.onEvent) {
        try {
          opts.onEvent(ev);
        } catch {
          /* el consumidor de eventos nunca debe tumbar al subagente */
        }
      }
      switch (ev.type) {
        case 'text_delta':
          currentText += ev.delta;
          break;
        case 'tool_call_ready':
          pendingCalls.set(ev.id, { name: ev.name, input: ev.input });
          // El texto final (resumen) es el que viene tras el último tool call.
          currentText = '';
          break;
        case 'tool_result': {
          const call = pendingCalls.get(ev.id);
          if (call) {
            recordFileChange(filesChanged, call, env.cwd);
            if (call.name === 'store_decision' && typeof ev.result === 'string') {
              const m = ev.result.match(/\bdec_\d{8}_[A-Za-z0-9]+/);
              if (m) decisions.push(m[0]);
            }
          }
          break;
        }
        case 'tool_error': {
          // Hito 16: un comando que escribió y luego salió ≠ 0, se truncó o
          // agotó el timeout es un tool_error, pero se ejecutó: sigue contando.
          const call = ev.executed ? pendingCalls.get(ev.id) : undefined;
          if (call) recordFileChange(filesChanged, call, env.cwd);
          break;
        }
        case 'error':
          // El motivo real (HTTP 4xx del provider, contexto excedido…). Sin
          // guardarlo, el resultado solo decía «Subagent failed.».
          lastError = ev.message;
          break;
        case 'done':
          stopReason = ev.stopReason;
          break;
        default:
          break;
      }
    }
  } catch (err) {
    log.warn('subagent threw', { id: task.id, err });
    return {
      id: task.id,
      status: 'failed',
      summary: truncateToolOutput(currentText.trim(), RESULT_SUMMARY_CAP),
      filesChanged: toFilesArray(filesChanged),
      decisions: decisions.length ? decisions : undefined,
      usage: {
        iterations: loop.iterationsRun,
        tokens: loop.tokenAccounting.tokens,
        tokenStatus: loop.tokenAccounting.status,
        durationMs: Date.now() - start,
      },
      error: msg(err),
    };
  }

  // Iteraciones REALES del loop hijo (no número de tool calls).
  iterations = loop.iterationsRun;
  // Tokens best-effort (Hito 8B): solo si el backend devolvió usage; si no, queda
  // undefined y el control de coste recayó en maxIterations + timeoutMs (§12.16).
  // Hito 13: el porqué del undefined se transporta en `tokenStatus` en vez de
  // perderse — `unsupported` es accionable (este backend nunca lo dará),
  // `unavailable` puede resolverse en la siguiente ejecución.
  const accounting = loop.tokenAccounting;
  tokens = accounting.tokens;
  tokenStatus = accounting.status;
  if (accounting.status !== 'reported') {
    log.debug('subagent tokens sin dato', { id: task.id, tokenStatus: accounting.status });
  }

  // 'max_iterations' y 'budget_tokens' son ambos agotamiento de presupuesto, y
  // también el corte por tiempo: darlo por «cancelado» le decía al padre (y al
  // usuario) que alguien lo paró, cuando lo que pasó es que no le dio tiempo.
  const timedOut = timeLimit?.aborted === true && !parentSignal.aborted;
  const status: SubagentStatus = timedOut
    ? 'budget_exceeded'
    : stopReason === 'cancelled'
      ? 'cancelled'
      : stopReason === 'max_iterations' || stopReason === 'budget_tokens'
        ? 'budget_exceeded'
        : stopReason === 'error'
          ? 'failed'
          : 'completed';

  const summary = truncateToolOutput(
    currentText.trim() || 'El subagente terminó sin un resumen textual.',
    RESULT_SUMMARY_CAP,
  );

  log.info('subagent done', { id: task.id, status, iterations, durationMs: Date.now() - start });

  return {
    id: task.id,
    status,
    summary,
    filesChanged: toFilesArray(filesChanged),
    decisions: decisions.length ? decisions : undefined,
    usage: { iterations, tokens, tokenStatus, durationMs: Date.now() - start },
    error:
      status === 'failed' && lastError
        ? `Subagent failed: ${lastError}`
        : timedOut
          ? `Subagent ran out of time (${Math.round((budget.timeoutMs ?? 0) / 1000)} s limit) before finishing. ` +
            'Its partial work may be on disk: check before redoing it. The limit is ' +
            'agents.subagentTimeoutMs in .stratumrc.json (0 = no limit), or budget.timeoutMs in the profile.'
          : statusErrorText(status),
  };
}

/**
 * Hito 16 — clave canónica de un fichero en el write-log. La misma función para
 * TODAS las tools mutantes: sin ella `./foo`, `foo`, `sub/../foo` y la ruta
 * absoluta no colisionaban entre sí, y un `foo` escrito en local se confundía
 * con el `foo` de un host remoto.
 *  - local → relativa a `baseCwd` (el directorio de la sesión) si cae dentro, absoluta si no;
 *  - ssh   → `ssh:<alias>:<ruta POSIX normalizada contra el cwd solicitado>`.
 */
export function canonicalChangePath(
  target: string,
  baseCwd: string,
  rawPath: string,
  cwd?: string,
): string {
  const clean = rawPath.replace(/^['"]|['"]$/g, '').trim();
  if (target.startsWith('ssh:')) {
    const joined = posix.isAbsolute(clean) ? clean : posix.join(cwd ?? '', clean);
    return `${target}:${posix.normalize(joined)}`;
  }
  const absolute = resolve(baseCwd, cwd ?? '', clean);
  const rel = relative(baseCwd, absolute);
  const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  return (inside ? rel : absolute).replace(/\\/g, '/');
}

/** Target de una llamada a `exec` en forma canónica, o `null` si es inválido. */
function execTargetOf(input: Record<string, unknown>): string | null {
  const raw = typeof input.target === 'string' ? input.target.trim() : '';
  if (raw === '' || raw === 'local') return 'local';
  return raw.startsWith('ssh:') && raw.length > 4 ? raw : null;
}

/** Write-log best-effort (§12.16): infiere ficheros tocados de las tools mutantes. */
function recordFileChange(
  acc: Map<string, 'created' | 'modified' | 'deleted'>,
  call: { name: string; input: Record<string, unknown> },
  baseCwd: string,
): void {
  if (call.name === 'write_file' || call.name === 'edit_file') {
    const raw = typeof call.input.path === 'string' ? call.input.path : undefined;
    if (!raw) return;
    const path = canonicalChangePath('local', baseCwd, raw);
    if (call.name === 'write_file') {
      if (!acc.has(path)) acc.set(path, 'created');
    } else {
      acc.set(path, 'modified');
    }
    return;
  }
  // exec: inferencia best-effort de los paths que se puedan leer del comando
  // (redirecciones, tee, touch, cp/mv destino, rm). El límite reconocido de
  // §12.16: comandos que escriben por vías no inferibles escapan al write-log.
  if (call.name === 'exec' && typeof call.input.command === 'string') {
    const target = execTargetOf(call.input);
    if (!target) return;
    const cwd = typeof call.input.cwd === 'string' ? call.input.cwd : undefined;
    for (const { path: raw, action } of inferBashWrites(call.input.command)) {
      const path = canonicalChangePath(target, baseCwd, raw, cwd);
      // No degradar un 'deleted'/'modified' ya registrado a 'created'.
      if (action === 'created' && acc.has(path)) continue;
      acc.set(path, action);
    }
  }
}

/**
 * Infiere (best-effort) los ficheros que un comando shell escribe/borra. No es un
 * parser de shell: reconoce los patrones comunes y acepta falsos negativos.
 * §12.16: la detección reduce el riesgo de conflicto, no lo elimina.
 */
export function inferBashWrites(
  command: string,
): Array<{ path: string; action: 'created' | 'modified' | 'deleted' }> {
  const out: Array<{ path: string; action: 'created' | 'modified' | 'deleted' }> = [];
  const seen = new Set<string>();
  const add = (rawPath: string, action: 'created' | 'modified' | 'deleted'): void => {
    const path = rawPath.replace(/^['"]|['"]$/g, '').trim();
    if (!path || path.startsWith('-')) return;
    const key = `${action}:${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, action });
  };

  // Redirecciones: `> file`, `>> file`, `2> file`, `&> file`.
  const redir = /(?:^|\s|\d|&)>{1,2}\s*("[^"]+"|'[^']+'|[^\s;|&<>]+)/g;
  for (let m = redir.exec(command); m; m = redir.exec(command)) add(m[1]!, 'modified');

  // `tee [-a] file...` — escribe cada fichero hasta el siguiente operador.
  const tee = /\btee\b((?:\s+(?!-)[^\s;|&]+)+)/g;
  for (let m = tee.exec(command); m; m = tee.exec(command)) {
    for (const tok of m[1]!.trim().split(/\s+/)) add(tok, 'modified');
  }

  // `touch file...`
  const touch = /\btouch\b((?:\s+(?!-)[^\s;|&]+)+)/g;
  for (let m = touch.exec(command); m; m = touch.exec(command)) {
    for (const tok of m[1]!.trim().split(/\s+/)) add(tok, 'created');
  }

  // `rm [-rf] file...` → deleted
  const rm = /\brm\b((?:\s+[^\s;|&]+)+)/g;
  for (let m = rm.exec(command); m; m = rm.exec(command)) {
    for (const tok of m[1]!.trim().split(/\s+/)) {
      if (tok.startsWith('-')) continue;
      add(tok, 'deleted');
    }
  }

  // `mv src dst` / `cp src dst` → el ÚLTIMO token no-flag es el destino escrito.
  const mvcp = /\b(?:mv|cp)\b((?:\s+[^\s;|&]+)+)/g;
  for (let m = mvcp.exec(command); m; m = mvcp.exec(command)) {
    const toks = m[1]!
      .trim()
      .split(/\s+/)
      .filter((t) => !t.startsWith('-'));
    if (toks.length >= 2) add(toks[toks.length - 1]!, 'modified');
  }

  return out;
}

function toFilesArray(
  acc: Map<string, 'created' | 'modified' | 'deleted'>,
): SubagentResult['filesChanged'] {
  return [...acc.entries()].map(([path, action]) => ({ path, action }));
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Primera línea del preámbulo: identifica los avisos ya presentes en un historial. */
export const INTERRUPTED_SUBAGENTS_HEADER =
  'Reanudación de sesión: uno o más subagentes que delegaste quedaron INTERRUMPIDOS';

/**
 * Preámbulo de reanudación de subagentes interrumpidos (Hito 8B, §12.16). Recibe
 * los registros `running` que quedaron sin estado terminal (un cuelgue duro entre
 * el arranque del hijo y su fin) e instruye al PADRE a verificar el estado real
 * antes de decidir. **No relanza el hijo**: un subagente no es idempotente (pudo
 * ejecutar `exec`, escribir ficheros o tocar servicios), reejecutar a ciegas
 * duplicaría efectos. La decisión (reintentar, dar por bueno, o preguntar al
 * usuario) es del agente, igual que la verificación de un paso `in_progress` de
 * un plan (§12.15). Devuelve null si no hay nada interrumpido.
 */
export function buildInterruptedSubagentsPreamble(
  interrupted: Array<{ id: string; profile: string; task: string }>,
): string | null {
  if (interrupted.length === 0) return null;
  const items = interrupted.map((s) => `- [${s.profile}] ${s.id}: ${s.task}`).join('\n');
  return [
    INTERRUPTED_SUBAGENTS_HEADER,
    'antes de terminar (la sesión anterior se cerró a mitad de su ejecución). No se han',
    'reejecutado automáticamente porque un subagente puede haber tenido efectos parciales',
    '(comandos ejecutados, ficheros escritos).',
    '',
    'Subagentes interrumpidos:',
    items,
    '',
    'Antes de continuar: verifica el estado real (relee los ficheros implicados, comprueba',
    'si la tarea quedó a medias) y decide explícitamente si vuelves a delegar la tarea, la',
    'das por completada, o preguntas al usuario. No asumas que se completó ni que no se hizo nada.',
  ].join('\n');
}

/** Resultado de `planSubagentResume`. */
export interface SubagentResumePlan<T extends { id: string }> {
  /** Huérfanos que el modelo aún no conoce: van en el preámbulo. */
  report: T[];
  /** Huérfanos que el historial ya avisó (un arranque anterior que no llegó a marcarlos). */
  alreadyReported: T[];
  preamble: string | null;
}

/**
 * Decide qué contar al reanudar una sesión (8B endurecido). Puro: recibe los huérfanos
 * de esa sesión (`SubagentStore.findOrphaned`) y su historial. El historial es
 * la fuente de verdad de lo ya avisado — igual que el snapshot de `todo` —, así
 * que si el marcado en disco no llegó a hacerse (el proceso murió después de
 * guardar la sesión y antes de marcar), el aviso no se duplica.
 */
export function planSubagentResume<T extends { id: string; profile: string; task: string }>(
  orphans: T[],
  history: Array<{ role: string; content?: unknown }>,
): SubagentResumePlan<T> {
  const notices = history
    .filter((m) => m.role === 'user' && typeof m.content === 'string')
    .map((m) => m.content as string)
    // `includes`, no `startsWith`: `chat --resume` lo concatena tras el preámbulo del plan.
    .filter((c) => c.includes(INTERRUPTED_SUBAGENTS_HEADER));
  const reported = (id: string): boolean => notices.some((c) => c.includes(`] ${id}: `));
  const report = orphans.filter((o) => !reported(o.id));
  const alreadyReported = orphans.filter((o) => reported(o.id));
  return { report, alreadyReported, preamble: buildInterruptedSubagentsPreamble(report) };
}

/** Serializa el SubagentResult a XML para inyectarlo como tool result (§12.16). */
export function serializeSubagentResult(result: SubagentResult, profile: string): string {
  const attrs =
    `id="${escapeXml(result.id)}" profile="${escapeXml(profile)}" status="${result.status}" ` +
    `iterations="${result.usage.iterations}" durationMs="${result.usage.durationMs}" ` +
    // Hito 13: el padre ve el número cuando lo hay y, cuando no, POR QUÉ no lo
    // hay. Un `tokens="0"` inventado le haría creer que el hijo no gastó nada.
    `tokens="${result.usage.tokens ?? result.usage.tokenStatus ?? 'unavailable'}"`;
  const lines = [`<subagent_result ${attrs}>`];
  lines.push(`  <summary>${escapeXml(result.summary)}</summary>`);
  if (result.filesChanged.length > 0) {
    lines.push('  <files_changed>');
    for (const f of result.filesChanged) {
      lines.push(`    <file path="${escapeXml(f.path)}" action="${f.action}" />`);
    }
    lines.push('  </files_changed>');
  }
  if (result.error) {
    lines.push(`  <error>${escapeXml(result.error)}</error>`);
  }
  lines.push('</subagent_result>');
  return lines.join('\n');
}
