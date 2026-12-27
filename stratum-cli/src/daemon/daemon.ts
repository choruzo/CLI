import { pluginResourceRoots } from '../plugins/index.js';
/**
 * `stratumd`: el plano de control local. Un proceso que aloja sesiones, las
 * publica a varios clientes y atiende sus órdenes por el Stratum Protocol.
 *
 * Qué es de quién:
 *
 *  - **Una sesión** (`HostedSession` → `SessionHost`) es dueña de su agente, sus
 *    tools, sus servers MCP, sus jobs, su SSH, su auditoría y su traza.
 *    `sessions.close` desmonta eso y **nada más**.
 *  - **El proceso** es dueño del canal, del `endpoint.json` y del runtime global
 *    de ejecución. Solo `shutdown()` los cierra (`processTeardown`).
 *  - **Un cliente** no es dueño de nada: que se desconecte no cambia ninguna
 *    sesión, y que no quede ninguno conectado no apaga el daemon.
 *
 * El runtime de cada sesión es la autoridad. Lo que guarda el daemon
 * (`RunRegistry`, el buffer del `EventHub`) es una proyección en memoria de lo
 * que las sesiones publican: no se persiste y se puede rehacer.
 *
 * M11 — lo que **sí** se guarda es cada sesión del daemon (su conversación, su
 * memoria de sesión, su contexto y sus ajustes, `SessionArchive`). Al arrancar,
 * las guardadas vuelven **sin montar** (se listan y se siguen por su foto) y se
 * montan al primer uso que necesite su runtime (`wake`): recuperar diez
 * sesiones no arranca diez veces sus servers MCP.
 */
import { constants } from 'fs';
import { access, rmdir, stat } from 'fs/promises';
import { homedir } from 'os';
import { dirname, isAbsolute, resolve } from 'path';
import { ProfileLoader, profileMode } from '../agent/profiles.js';
import {
  BoxBusyError,
  BoxCommandError,
  BoxManager,
  BoxScreenUnavailableError,
  BoxUnavailableError,
  type BoxStatus,
} from '../box/manager.js';
import {
  ASSISTANT_AGENT,
  COMPANION_AGENT,
  EMBEDDED_AGENTS,
  assistantAgentInfo,
  companionAgentInfo,
  embeddedAgentName,
  embeddedPresetOf,
} from '../agent/presets.js';
import { boundedChanges, collectWorkingTreeChanges } from '../git/changes.js';
import { collectFileDiff } from '../git/diff.js';
import { sessionSkills } from '../skills/registry.js';
import { defaultEndpointDir, type Endpoint } from '../client/discovery.js';
import { loadConfig } from '../config/loader.js';
import { findWorktreeRoot } from '../config/paths.js';
import type { StratumConfig, VoiceConfig } from '../config/schema.js';
import {
  resolveSessionStartup,
  type SessionStartup,
  type StartupFallback,
} from '../host/session-startup.js';
import {
  assistantCwdProblem,
  assistantDataDir,
  buildAssistantConfig,
  type AssistantData,
} from '../host/assistant.js';
import {
  buildCompanionConfig,
  companionDataDir,
  ensureCompanionWorkspace,
} from '../host/companion.js';
import { ProtocolError } from '../ipc/codec.js';
import type { RequestHandlers } from '../ipc/peer.js';
import { getLogger } from '../logging/index.js';
import { getDecisionMemory } from '../memory/decision-memory.js';
import { openMemoryHistory } from '../memory/history.js';
import { isUndoable, undoChange } from '../memory/revision.js';
import { MemoryManager } from '../memory/manager.js';
import { DreamingScheduler } from './dreaming-scheduler.js';
import { DreamingService, type DreamingModelFactory, type DreamTarget } from './memory-dreaming.js';
import { presentedType, summaryOf } from '../memory/decisions.js';
import {
  BOX_SCREEN_LIMITS,
  BROWSER_SCREEN_LIMITS,
  MEMORY_DOCUMENT_LIMITS,
  GIT_CHANGES_LIMITS,
  GIT_DIFF_LIMITS,
  SHARED_IMAGE_LIMITS,
  METHODS,
  STRATUM_PROTOCOL_VERSION,
  STRATUM_PROTOCOL_REVISION,
  type ClientKind,
  type MethodName,
  type ProtocolConnector,
  type ProtocolConnectorsList,
  type ProtocolDoctorReport,
  type ProtocolEvent,
  type ProtocolMemoryAgent,
  type ProtocolModel,
  type ProtocolOverviewSnapshot,
  type ProtocolReminder,
  type ProtocolServerInfo,
  type ProtocolSession,
  type ProtocolSessionSnapshot,
  type ProtocolWatchNotice,
  type ProtocolHealthNotice,
  type StateEventData,
  WATCH_LIMITS,
} from '../protocol/index.js';
import { desktopConnectorsWanted } from '../connectors/desktop.js';
import { bundledCatalog } from '../connectors/active.js';
import type { ConnectorCatalog } from '../connectors/catalog.js';
import {
  ConnectorsStoreError,
  connectorsFile,
  disableConnector,
  enableConnector,
  enabledConnectorIds,
  readConnectorsFile,
} from '../connectors/store.js';
import { readConnectorSecrets } from '../connectors/secrets.js';
import { toProtocolConnector, toProtocolConnectorsBox } from './connectors-dto.js';
import { fetchModelInfos } from '../providers/utils.js';
import { createSessionEnv } from '../runtime/session-env.js';
import { generateSessionId } from '../session/store.js';
import { closeExecRuntime } from '../tools/exec/runtime.js';
import { ApprovalCenter } from './approval-center.js';
import type { ApproverAuth } from './approver-key.js';
import { ControlServer, type ClientConnection } from './control-server.js';
import { claimEndpoint, newIpcPath, newToken, type EndpointClaim } from './endpoint.js';
import { EventHub, type HubClientStats } from './event-hub.js';
import { DAEMON_HOST, HostedSession } from './hosted-session.js';
import {
  archivedContextReport,
  historyPage,
  liveContextReport,
  protocolMemory,
} from './conversation-dto.js';
import type { CarryOverTimings } from './carry-over.js';
import { provisionalInherited, type InheritedMemory } from '../conversation/inherited.js';
import {
  SessionArchive,
  restorableSnapshot,
  type ArchivedSession,
  type SessionFiles,
} from './session-archive.js';
import { OperationCache, type OperationCacheOptions } from './operation-cache.js';
import { PeerSessions, peerHostedOnly } from './peer-sessions.js';
import { RoutineScheduler, type RoutineSession } from './routine-scheduler.js';
import type { RoutineProposals } from '../tools/routines/propose.js';
import {
  routineOperation,
  toProtocolFire,
  toProtocolRoutine,
  toRoutinePatch,
} from './routines-dto.js';
import { RoutineStore, routinesFile, type Routine } from '../routines/store.js';
import { ReminderScheduler } from './reminder-scheduler.js';
import { reminderOperation } from './reminders-dto.js';
import { ReminderStore, remindersFile } from '../reminders/store.js';
import type { ReminderBook } from '../tools/reminders/reminders.js';
import { WatchScheduler } from './watch-scheduler.js';
import { HealthMonitor, type HealthConnector } from './health-monitor.js';
import { HealthStore, healthFile } from '../health/store.js';
import { accessCheckOf } from '../connectors/manifest.js';
import { WatchStore, watchesFile } from '../watches/store.js';
import { connectorProbe, type WatchProbe } from '../watches/probe.js';
import { defineWatch, type WatchRequest } from '../watches/define.js';
import type { WatchTrigger } from '../watches/trigger.js';
import {
  invalidWatch,
  toProtocolWatch,
  toProtocolWatchChecks,
  watchOperation,
} from './watches-dto.js';
import type { WatchProposals } from '../tools/watches/propose.js';
import { ChannelHost, type ChannelHostOptions } from './channel-host.js';
import type { CompanionTurns } from './channel-companion.js';
import type { SessionLabel } from '../channels/telegram/render.js';
import { ensurePrivateDir, restrictSocket } from './private-dir.js';
import { BoxAutostart } from './box-autostart.js';
import { daemonDoctorReport } from './doctor.js';
import type { DoctorStoreFacts } from '../doctor/checks.js';
import { autostartStatus, defaultAutostartDeps } from './autostart.js';
import { RunRegistry } from './run-registry.js';
import { TraceFeeds } from './trace-feeds.js';
import { traceFilePath } from '../trace/store.js';
import { redactText } from '../security/redact-output.js';
import { readSharedImage, sharedImagesDir, type SharedImage } from '../images/shared.js';
import { UserImageError } from '../images/store.js';
import {
  VoiceModelUnavailableError,
  VoiceNotes,
  VoiceNotesClosedError,
  VoiceNotesDisabledError,
} from './voice-notes.js';
import { VoiceUploads } from './voice-uploads.js';
import { VoiceQueueFullError } from '../voice/client.js';
import { voiceModelDir, voiceModelStatus, type VoiceModelState } from '../voice/model-store.js';
import { VOICE_MODEL_ID } from '../voice/manifest.js';

const log = getLogger('daemon');

/** M25 fase 4 — el estado del modelo de voz, sin `verify` (4 GB de sumas). */
function defaultVoiceModelStatus(dir: string): Promise<{ state: VoiceModelState }> {
  return voiceModelStatus({ dir });
}

export type ShutdownReason = 'requested' | 'signal' | 'idle';

export interface StratumdOptions {
  /** Versión de Stratum que sirve el protocolo. */
  version: string;
  /** Config **global**: de ella salen `daemon.*` y los providers de `models.list`. */
  config: StratumConfig;
  /**
   * Variables con las que las sesiones del daemon lanzan procesos: una **copia
   * tomada al arrancar** del entorno del daemon. No es el entorno de ningún
   * cliente —`sessions.open.env` sigue reservado y no se usa—, y no cambia
   * mientras el daemon vive. Reproducir el de una terminal es M10.
   */
  env: NodeJS.ProcessEnv;
  /** Carpeta del endpoint. Por defecto `~/.stratum/daemon/`. */
  dir?: string;
  /**
   * Directorio de una sesión abierta sin `cwd`. Por defecto, el *home* del
   * usuario del daemon (nunca el directorio desde el que se lanzó el proceso).
   */
  defaultCwd?: string;
  /** Arranque de una sesión (config, provider, modelo). Inyectable para tests. */
  startup?: typeof resolveSessionStartup;
  /**
   * Cierre del runtime global del **proceso**. Solo lo llama `shutdown()`; cerrar
   * una sesión nunca llega aquí.
   */
  processTeardown?: () => Promise<void>;
  /** `0` = no se apaga solo. Por defecto, `daemon.idleExitMinutes`. */
  idleExitMs?: number;
  eventBuffer?: number;
  /** Cada cuánto mira `trace.subscribe` si la traza creció (250 ms). */
  tracePollMs?: number;
  /** Home de los snapshots de deshacer de sus sesiones. Ausente: el del usuario. Tests. */
  snapshotsHome?: string;
  maxSessions?: number;
  /** Cola de eventos por suscripción. */
  subscriptionQueue?: number;
  /** Límites de salida por cliente (ver `ControlServer`). */
  highWaterBytes?: number;
  maxBufferedBytes?: number;
  operations?: OperationCacheOptions;
  /** Cuánto se conserva una sesión par sin anfitrión. Por defecto, `daemon.detachedTtlMinutes`. */
  detachedTtlMs?: number;
  /** Cada cuánto se comprueba si el proceso de un anfitrión desconectado sigue vivo. */
  peerWatchIntervalMs?: number;
  /**
   * Cómo se acredita un aprobador (ver `approver-key.ts`). Sin esto ninguna
   * conexión obtiene `approve`: nada se resuelve en remoto, y una sesión del
   * daemon deniega lo que pediría confirmación.
   */
  approver?: ApproverAuth | null;
  /** Retraso de la respuesta a una clave de aprobador errónea. Solo para tests. */
  approverFailureDelayMs?: number;
  /** Plazo de una solicitud de una sesión del daemon. Por defecto, `daemon.approvalTimeoutMinutes`. */
  approvalTimeoutMs?: number;
  /** Esperas al heredar de la conversación anterior del `companion`. */
  carryOver?: CarryOverTimings;
  /**
   * M11 — carpeta de las sesiones guardadas (`~/.stratum/daemon/sessions/`).
   * Sin ella (o `null`) las sesiones tienen su conversación en memoria y
   * mueren con el proceso. La pasa `stratum daemon` según `daemon.persistSessions`.
   */
  sessionsDir?: string | null;
  /** M19 fase 5 — modelo de las pasadas de dreaming. Inyectable para tests; por defecto, `memory.dreaming.model`. */
  dreamingModel?: DreamingModelFactory;
  /**
   * M12 — dónde guarda su memoria el agente embebido `assistant` y de dónde la
   * migra. Ausente: `~/.stratum/assistant/` desde la de Stratum Desktop.
   */
  assistantData?: AssistantData;
  /** Home del usuario, para lo que no puede ser el directorio del asistente. Por defecto `homedir()`. */
  home?: string;
  /**
   * M14 — dónde guarda lo suyo el agente embebido `companion` (memoria y su
   * directorio de trabajo). Ausente: `<home>/.stratum/companion/`.
   */
  companionDataDir?: string;
  /** M13 — la caja (`box.*`). Por defecto, la de `config.box`. Inyectable para tests. */
  box?: BoxManager;
  /**
   * M23 — arrancar la caja con el daemon. Por defecto, `config.box.autostart`.
   * Los tiempos de reintento, para tests.
   */
  boxAutostart?: { enabled?: boolean; retryMs?: number; windowMs?: number };
  /**
   * M23 — `doctor.run`: si el daemon arranca al iniciar sesión. Por defecto, lo
   * que dice `stratum daemon autostart status`; inyectable para tests.
   */
  loginAutostart?: () => Promise<{ enabled: boolean; detail: string | null } | null>;
  /** M20 — el catálogo de conectores. Por defecto, el del paquete. Inyectable para tests. */
  connectorCatalog?: ConnectorCatalog;
  /**
   * M16 — almacén de las rutinas del asistente. Por defecto, `routines.json` en
   * los datos del `companion`; `null` desactiva las rutinas (sin planificador).
   */
  routines?: RoutineStore | null;
  /**
   * M21 — almacén de los recordatorios del asistente. Por defecto,
   * `reminders.json` en los datos del `companion`; `null` desactiva los
   * recordatorios (sin planificador).
   */
  reminders?: ReminderStore | null;
  /**
   * M22 — almacén de los vigilantes del asistente. Por defecto, `watches.json`
   * en los datos del `companion`; `null` desactiva los vigilantes (sin
   * planificador).
   */
  watches?: WatchStore | null;
  /**
   * M22 — cómo mira un vigilante su comprobación. Por defecto, la sonda real
   * (`watches/probe.ts`) contra la caja de conectores. Inyectable para tests.
   */
  watchProbe?: WatchProbe;
  /** M22 — cada cuánto mira el planificador qué vigilantes tocan. Tests. */
  watchTickMs?: number;
  /**
   * M23 — avisos de degradación. Por defecto, `health.json` en los datos del
   * `companion`; `null` los desactiva. La sonda es la de los vigilantes.
   */
  health?: HealthStore | null;
  /** M23 — cuándo mira el monitor de degradación. Tests. */
  healthTiming?: { firstDelayMs?: number; tickMs?: number };
  /**
   * M18 — canales externos (Telegram). `telegram.json` está en `dir`; por
   * defecto, `enabled` se lee de la config global en cada `channels.reload`.
   * `null`: sin canales (`channels.*` → `UNAVAILABLE`). Tests: API falsa.
   */
  channels?: Partial<Omit<ChannelHostOptions, 'dir' | 'now'>> | null;
  /**
   * M25 fase 3 — las notas de voz de Telegram, transcritas en local. Por
   * defecto, una `VoiceNotes` con la sección `voice` de la config **global**
   * (se relee en cada nota). `null`: sin voz, y una nota se contesta como
   * cualquier otro adjunto. Tests: `null`.
   */
  voiceNotes?: VoiceNotes | null;
  /**
   * M25 fase 4 — la sección `voice` de la config **global**, releída en cada
   * `voice.begin` (un cambio no exige reiniciar el daemon). Por defecto,
   * `loadConfig(opts.home ?? homedir()).voice`. Inyectable para tests.
   */
  voiceConfig?: () => VoiceConfig;
  /**
   * M25 fase 4 — el estado del modelo de voz para `voice.begin`, sin `verify`
   * (son 4 GB de sumas). Desde aquí **nunca** se descarga. Inyectable para tests.
   */
  voiceModelStatus?: (dir: string) => Promise<{ state: VoiceModelState }>;
  /** Inyectables para tests del endpoint. */
  isAlive?: (pid: number) => boolean;
  probe?: (ipcPath: string) => Promise<boolean>;
  now?: () => number;
}

/** Ajustes de una sesión nueva que no caben en `sessions.open { resume }`. */
const RESUME_EXCLUSIVE = [
  'cwd',
  'agent',
  'fresh',
  'provider',
  'model',
  'readOnly',
  'sessionProfile',
] as const;

/** El aviso de una sesión guardada que se montó con otro provider o modelo. */
function fallbackMessage(fallback: StartupFallback): string {
  const { saved, using } = fallback;
  if (fallback.reason === 'provider-missing') {
    const model = saved.model ? ` (model "${saved.model}")` : '';
    return (
      `This session used provider "${saved.provider}"${model}, which is no longer configured. ` +
      `It now uses "${using.provider}" / "${using.model}".`
    );
  }
  return (
    `Model "${saved.model}" is no longer offered by provider "${using.provider}". ` +
    `This session now uses "${using.model}".`
  );
}

function invalid(path: string, message: string): ProtocolError {
  return new ProtocolError('INVALID_PARAMS', message, { issues: [{ path, message }] });
}

/** Una orden de ciclo de vida de la caja, con sus errores traducidos al protocolo. */
async function boxOperation(fn: () => Promise<BoxStatus>): Promise<{ box: BoxStatus }> {
  try {
    return { box: await fn() };
  } catch (err) {
    if (err instanceof BoxBusyError) {
      throw new ProtocolError('BUSY', err.message, { reason: 'box-busy' });
    }
    if (err instanceof BoxUnavailableError) {
      throw new ProtocolError('UNAVAILABLE', err.message, { reason: 'no-runtime' });
    }
    if (err instanceof BoxCommandError) {
      throw new ProtocolError('UNAVAILABLE', err.message, { reason: 'box-failed' });
    }
    throw err;
  }
}

/** La sesión de una rutina, tal como la ve el planificador. */
function asRoutineSession(s: HostedSession): RoutineSession {
  return {
    sessionId: s.sessionId,
    get running() {
      return s.running;
    },
    startRun: (input, mode, turn) => s.startRun(input, mode, turn),
    cancel: (runId) => s.cancel(runId),
    idle: () => s.idle(),
    snapshot: () => s.snapshot(),
    waitAtSafePoint: () => s.host.agent.pause.waitAtSafePoint(),
    setModel: (model) => s.setModel(model),
    get model() {
      return s.host.agent.model;
    },
  };
}

/** La sesión principal del `companion`, tal como la ve un canal externo (M18). */
function asCompanionTurns(s: HostedSession): CompanionTurns {
  return {
    sessionId: s.sessionId,
    get running() {
      return s.running;
    },
    startRun: (input, images = []) =>
      s.startRun(input, 'normal', { via: 'telegram', imageData: images }),
    steer: (text, images = []) => s.steer(text, undefined, images),
    waitAtSafePoint: () => s.host.agent.pause.waitAtSafePoint(),
    idle: () => s.idle(),
    // M25 fase 3 — los metadatos de una nota de voz, solo a la traza de la sesión.
    traceVoice: (meta) =>
      s.traceRuntime({ event: 'voice', source: 'telegram', ...meta, model: VOICE_MODEL_ID }),
  };
}

export class Stratumd {
  readonly endpoint: Endpoint;
  /** M16 — el planificador de rutinas, o `null` con `routines: null`. */
  readonly routines: RoutineScheduler | null;
  /** M21 — el planificador de los recordatorios del `companion`, o `null`. */
  readonly reminders: ReminderScheduler | null;
  /** M22 — el planificador de los vigilantes del `companion`, o `null`. */
  readonly watches: WatchScheduler | null;
  /** M19 — pasada automática de dreaming (`memory.dreaming.schedule`), o `null` si está apagada. */
  readonly dreamingSchedule: DreamingScheduler | null;
  /** M18 — los canales externos, o `null` con `channels: null`. */
  readonly channels: ChannelHost | null;
  /** M25 fase 3 — las notas de voz, o `null` con `voiceNotes: null`. */
  readonly voiceNotes: VoiceNotes | null;
  /** M25 fase 4 — las subidas de push-to-talk, o `null` sin voz. */
  readonly voiceUploads: VoiceUploads | null;
  /** Se resuelve cuando el daemon ha terminado de apagarse, con el motivo. */
  readonly closed: Promise<ShutdownReason>;

  private readonly sessions = new Map<string, HostedSession>();
  /** M11 — sesiones guardadas, recuperadas al arrancar y aún sin montar. */
  private readonly dormant = new Map<
    string,
    { archived: ArchivedSession; snapshot: ProtocolSessionSnapshot }
  >();
  /** Montajes de sesiones guardadas en curso: dos peticiones a la vez montan una vez. */
  private readonly waking = new Map<string, Promise<HostedSession>>();
  /** M14 — la apertura del `companion` en curso: dos peticiones a la vez abren una sesión. */
  private companionOpening: Promise<HostedSession> | null = null;
  /** M16 — la sesión de cada rutina que se está abriendo: dos disparos a la vez la abren una vez. */
  private readonly routineOpening = new Map<string, Promise<RoutineSession>>();
  private readonly archive: SessionArchive;
  /** M19 fase 5 — dreaming por el protocolo. */
  private readonly dreaming: DreamingService;
  /** Sesiones a medio cerrar: ya no se pueden pedir, pero el apagado las espera. */
  private readonly closingSessions = new Set<Promise<void>>();
  private readonly registry = new RunRegistry();
  private readonly hub: EventHub;
  /** `trace.subscribe`: la traza de cada sesión, leída de su fichero. */
  private readonly traces: TraceFeeds;
  /** Sesiones que alojan otros procesos: aquí solo está su proyección. */
  private readonly peers: PeerSessions;
  /** Aprobaciones, preguntas y planes pendientes de todas las sesiones, y quién los resuelve. */
  private readonly approvals: ApprovalCenter;
  /** M13 — la caja: el daemon pide sus órdenes fijas; no es dueño del contenedor. */
  private readonly box: BoxManager;
  /** M23 — `box.autostart`. */
  readonly boxAutostart: BoxAutostart;
  /** M23 — avisos de degradación; `null` sin ellos. */
  readonly health: HealthMonitor | null;
  private readonly approvalTimeoutMs: number;
  private readonly operations: OperationCache;
  private readonly serverInfo: ProtocolServerInfo;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly startup: typeof resolveSessionStartup;
  private readonly maxSessions: number;
  private readonly idleExitMs: number;

  private server!: ControlServer;
  private claim!: EndpointClaim;
  /** Subcarpeta propia del socket de reserva en el temporal (POSIX), si la hay. */
  private socketDir: string | null = null;
  private activeOperations = 0;
  private opening = 0;
  private lastActivity: number;
  private idleTimer: NodeJS.Timeout | null = null;
  private shuttingDown: Promise<void> | null = null;
  private resolveClosed!: (reason: ShutdownReason) => void;

  private constructor(
    private readonly opts: StratumdOptions,
    endpoint: Endpoint,
  ) {
    this.endpoint = endpoint;
    this.now = opts.now ?? Date.now;
    this.startedAt = this.now();
    this.lastActivity = this.startedAt;
    this.startup = opts.startup ?? resolveSessionStartup;
    this.serverInfo = {
      version: opts.version,
      platform: process.platform,
      revision: STRATUM_PROTOCOL_REVISION,
    };
    this.maxSessions = opts.maxSessions ?? opts.config.daemon.maxSessions;
    this.idleExitMs = opts.idleExitMs ?? Math.round(opts.config.daemon.idleExitMinutes * 60_000);
    this.operations = new OperationCache({ now: this.now, ...opts.operations });
    this.archive = new SessionArchive(opts.sessionsDir ?? null);
    this.dreaming = new DreamingService(opts.sessionsDir ?? null, opts.dreamingModel);
    const dreamSchedule = opts.config.memory.dreaming.schedule;
    this.dreamingSchedule = dreamSchedule.enabled
      ? new DreamingScheduler({
          every: dreamSchedule.every,
          targets: dreamSchedule.targets,
          now: this.now,
          run: (agent) => this.dreaming.run(this.dreamTarget(undefined, agent)),
          isRunning: (agent) => this.dreaming.isRunning(this.dreamTarget(undefined, agent)),
          onFire: (fire) =>
            log.info('scheduled dreaming', {
              agent: fire.agent,
              outcome: fire.outcome,
              ...(fire.status ? { status: fire.status } : {}),
              ...(fire.reason ? { reason: fire.reason } : {}),
              ...(fire.proposals !== undefined ? { proposals: fire.proposals } : {}),
            }),
        })
      : null;
    this.hub = new EventHub({
      bufferSize: opts.eventBuffer ?? opts.config.daemon.eventBuffer,
      ...(opts.subscriptionQueue ? { maxQueue: opts.subscriptionQueue } : {}),
      snapshotOf: (sessionId) =>
        this.sessions.get(sessionId)?.snapshot() ??
        this.peers.snapshotOf(sessionId) ??
        this.dormant.get(sessionId)?.snapshot ??
        null,
      overviewOf: () => this.overview(),
    });
    this.traces = new TraceFeeds(opts.tracePollMs ? { pollMs: opts.tracePollMs } : {});
    this.routines =
      opts.routines === null
        ? null
        : new RoutineScheduler({
            store: opts.routines ?? new RoutineStore(routinesFile(this.companionDir)),
            sessionFor: (routine) => this.routineSession(routine),
            existingSession: (routineId) => this.existingRoutineSession(routineId),
            closeSession: (routineId) => this.closeRoutineSession(routineId),
            now: this.now,
            // Solo al log (sin prompt ni resumen): Dot ve el final por el `run.*` de la
            // sesión de la rutina y el resultado por `routines.list`.
            onFire: (fire) =>
              log.info('routine fired', {
                routineId: fire.routineId,
                outcome: fire.outcome,
                manual: fire.manual,
                ...(fire.runId ? { runId: fire.runId } : {}),
              }),
            onFinished: (done) => {
              log.info('routine run finished', {
                routineId: done.routineId,
                sessionId: done.sessionId,
                runId: done.run.id,
                status: done.run.status,
              });
              // M18 — el aviso llega también a los chats emparejados.
              const name = this.routines?.get(done.routineId)?.routine.name;
              if (name) this.channels?.routineFinished(name, done.run.status, done.summary);
            },
          });
    this.reminders =
      opts.reminders === null
        ? null
        : new ReminderScheduler({
            store: opts.reminders ?? new ReminderStore(remindersFile(this.companionDir)),
            // M21 — el aviso sale por el protocolo, en la sesión del `companion`.
            deliver: (reminder) => this.deliverReminder(reminder),
            // Solo al log, y sin el texto: el aviso es de la persona.
            onDelivered: (reminder) => this.reminderDelivered(reminder),
            now: this.now,
          });
    // M22 — la sonda de los conectores (vigilantes y, M23, comprobación de acceso).
    const probe =
      opts.watchProbe ??
      connectorProbe({
        dataDir: this.companionDir,
        box: opts.config.box,
        secretsDir: this.daemonDir,
        catalog: this.connectorCatalog,
      });
    // M22 — los vigilantes: se evalúan sin el LLM, cada `watchTickMs`.
    this.watches =
      opts.watches === null
        ? null
        : new WatchScheduler({
            store: opts.watches ?? new WatchStore(watchesFile(this.companionDir)),
            probe,
            // El aviso sale por el protocolo, en la sesión del `companion`.
            notify: (notice) => this.deliverWatchNotice(notice),
            launchRoutine: (routineId, trigger) => this.launchWatchRoutine(routineId, trigger),
            now: this.now,
            ...(opts.watchTickMs ? { tickMs: opts.watchTickMs } : {}),
          });
    // La caja vive fuera del daemon: apagarlo o reiniciarlo no la toca.
    this.box =
      opts.box ??
      new BoxManager({
        config: opts.config.box,
        onProgress: (line) => log.debug('box build', { line }),
        // M20: con algún conector activo, `start` arranca también su caja.
        connectorsWanted: () =>
          desktopConnectorsWanted(this.daemonDir) ||
          enabledConnectorIds(connectorsFile(this.companionDir)).length > 0,
      });
    // M23 — avisos de degradación: sin el LLM, por la misma sonda.
    this.health =
      opts.health === null
        ? null
        : new HealthMonitor({
            store: opts.health ?? new HealthStore(healthFile(this.companionDir)),
            probe,
            connectors: () => this.healthConnectors(),
            box: opts.config.box.enabled ? this.box : null,
            notify: (notice) => this.deliverHealthNotice(notice),
            now: this.now,
            ...(opts.healthTiming ?? {}),
          });
    const autostart = opts.boxAutostart ?? {};
    this.boxAutostart = new BoxAutostart({
      enabled: autostart.enabled ?? opts.config.box.autostart,
      start: () => this.box.start(),
      log: (event, data) => log.info(event, data),
      now: this.now,
      ...(autostart.retryMs !== undefined ? { retryMs: autostart.retryMs } : {}),
      ...(autostart.windowMs !== undefined ? { windowMs: autostart.windowMs } : {}),
    });
    this.approvalTimeoutMs =
      opts.approvalTimeoutMs ?? Math.round(opts.config.daemon.approvalTimeoutMinutes * 60_000);
    this.approvals = new ApprovalCenter({
      // Alojada aquí: su promesa está en este proceso. Par: en el de su anfitrión.
      routeOf: (sessionId) =>
        this.sessions.get(sessionId)?.host.interactions ??
        (this.peers.connected(sessionId) ? this.peers.route(sessionId) : null),
      hostsSession: (link, sessionId) => this.peers.isHost(link, sessionId),
      reachable: (sessionId) => this.sessions.has(sessionId) || this.peers.connected(sessionId),
      now: this.now,
    });
    this.peers = new PeerSessions({
      hub: this.hub,
      registry: this.registry,
      pending: this.approvals,
      isLocalSession: (sessionId) => this.sessions.has(sessionId) || this.dormant.has(sessionId),
      detachedTtlMs:
        opts.detachedTtlMs ?? Math.round(opts.config.daemon.detachedTtlMinutes * 60_000),
      ...(opts.peerWatchIntervalMs ? { watchIntervalMs: opts.peerWatchIntervalMs } : {}),
      ...(opts.isAlive ? { isAlive: opts.isAlive } : {}),
      now: this.now,
      onActivity: () => {
        this.lastActivity = this.now();
      },
    });
    // M25 fase 3 — las notas de voz de Telegram: en local, con el modelo de
    // `~/.stratum/models/`, que se descarga la primera vez que hace falta. Como
    // `channels`, solo cuenta la sección `voice` de la config **global**.
    this.voiceNotes =
      opts.voiceNotes === null
        ? null
        : (opts.voiceNotes ??
          new VoiceNotes({ config: () => loadConfig(opts.home ?? homedir()).voice }));
    // M25 fase 4 — el push-to-talk sube el audio por el protocolo y comparte la
    // cola de las notas de Telegram: mismo worker, mismo modelo y mismo `busy`.
    // Nunca descarga el modelo; que esté lo mira `voice.begin`.
    this.voiceUploads = this.voiceNotes ? new VoiceUploads({ transcriber: this.voiceNotes }) : null;
    // Tras el centro de aprobaciones: el canal se suscribe a él al crearse.
    this.channels =
      opts.channels === null
        ? null
        : new ChannelHost({
            dir: opts.dir ?? defaultEndpointDir(),
            // `channels` es solo de la capa global: un repo no enciende el canal.
            enabled: () => loadConfig(opts.home ?? homedir()).channels.telegram.enabled,
            ...(opts.config.box.enabled ? { exchangeDir: this.box.exchangeDir } : {}),
            now: this.now,
            // M25 fase 3 — las notas de voz, si las hay.
            ...(this.voiceNotes ? { voiceNotes: this.voiceNotes } : {}),
            // La misma conversación que Dot: la sesión principal del `companion`.
            companion: {
              currentId: () => this.companionSessionId(),
              open: async () => {
                if (this.shuttingDown) {
                  throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
                }
                return asCompanionTurns(await this.openCompanion({ agent: COMPANION_AGENT }));
              },
            },
            // Lo pendiente de todas las sesiones (también las pares), con su tarjeta.
            approvals: this.approvals,
            sessionLabel: (sessionId) => this.sessionLabel(sessionId),
            // Lo que sale al chat vuelve a pasar por la redacción.
            redact: (text) => redactText(text, opts.config),
            // 6E: las imágenes que envía el asistente, del almacén de compartidas.
            readImage: (imageId) => {
              try {
                const image = this.sharedImage(imageId);
                return { data: image.data, mime: image.mime };
              } catch {
                return null;
              }
            },
            ...opts.channels,
          });
    this.closed = new Promise<ShutdownReason>((r) => (this.resolveClosed = r));
  }

  /**
   * Arranca el daemon: escucha, y solo entonces publica el endpoint.
   *
   * @throws DaemonAlreadyRunningError si ya hay uno vivo en ese directorio.
   */
  static async start(opts: StratumdOptions): Promise<Stratumd> {
    const dir = opts.dir ?? defaultEndpointDir();
    const endpoint: Endpoint = {
      protocol: STRATUM_PROTOCOL_VERSION,
      pid: process.pid,
      startedAt: new Date((opts.now ?? Date.now)()).toISOString(),
      version: opts.version,
      ipcPath: newIpcPath(dir),
      token: newToken(),
    };
    const daemon = new Stratumd(opts, endpoint);
    daemon.server = new ControlServer({
      ipcPath: endpoint.ipcPath,
      token: endpoint.token,
      server: daemon.serverInfo,
      handlers: (conn) => daemon.handlers(conn),
      onRequest: () => daemon.operationStarted(),
      onDisconnected: (conn) => {
        daemon.hub.dropClient(conn);
        daemon.traces.dropClient(conn);
        // Las sesiones que alojaba quedan sin anfitrión; no se cierran.
        daemon.peers.disconnected(conn);
        for (const session of daemon.sessions.values()) session.disconnectExtensions(conn.id);
        // M25 fase 4 — su push-to-talk a medias se tira con la conexión.
        daemon.voiceUploads?.dropConnection(conn.id);
      },
      onDrain: (conn) => {
        daemon.hub.pump(conn);
        daemon.traces.pump(conn);
      },
      approver: opts.approver ?? null,
      ...(opts.approverFailureDelayMs !== undefined
        ? { approverFailureDelayMs: opts.approverFailureDelayMs }
        : {}),
      ...(opts.highWaterBytes ? { highWaterBytes: opts.highWaterBytes } : {}),
      ...(opts.maxBufferedBytes ? { maxBufferedBytes: opts.maxBufferedBytes } : {}),
    });
    // En POSIX el canal es un unix socket **dentro** de esta carpeta: tiene que
    // existir antes de escuchar (un named pipe de Windows no la necesita). Y
    // tiene que ser privada: si no lo es, no se arranca (`private-dir.ts`).
    await ensurePrivateDir(dir);
    // Un socket de reserva en el temporal (ruta demasiado larga) va en su subcarpeta, también privada.
    const socketDir = dirname(endpoint.ipcPath);
    if (process.platform !== 'win32' && resolve(socketDir) !== resolve(dir)) {
      await ensurePrivateDir(socketDir);
      daemon.socketDir = socketDir;
    }
    await daemon.server.listen();
    try {
      // El socket, solo para este usuario, antes de que el endpoint diga dónde está.
      await restrictSocket(endpoint.ipcPath);
      daemon.claim = await claimEndpoint({
        dir,
        endpoint,
        ...(opts.isAlive ? { isAlive: opts.isAlive } : {}),
        ...(opts.probe ? { probe: opts.probe } : {}),
      });
    } catch (err) {
      await daemon.server.close();
      throw err;
    }
    if (daemon.claim.replacedStale) log.info('stale endpoint replaced', { dir });
    // Ya somos el daemon de esta carpeta: las sesiones guardadas son nuestras.
    daemon.recoverArchived();
    // Las sesiones guardadas de rutinas ya están en `dormant`: el planificador las encuentra.
    daemon.routines?.start();
    // M21 — los avisos perdidos se entregan al arrancar, marcados `late`.
    daemon.reminders?.start();
    // M22 — los vigilantes, con lo que pasó con el daemon apagado olvidado.
    daemon.watches?.start();
    daemon.dreamingSchedule?.start();
    // M18 — el canal empieza a escuchar con el daemon ya publicado.
    daemon.channels?.start();
    // M23 — la caja, sin esperarla: la primera vez puede construir la imagen.
    daemon.boxAutostart.start();
    // M23 — la primera pasada, un rato después (deja arrancar la caja).
    daemon.health?.start();
    log.info('daemon started', {
      pid: process.pid,
      version: opts.version,
      protocol: STRATUM_PROTOCOL_VERSION,
      idleExitMs: daemon.idleExitMs,
    });
    daemon.armIdleTimer();
    return daemon;
  }

  // ---------------------------------------------------------------------------
  // Estado de conjunto
  // ---------------------------------------------------------------------------

  get liveSessions(): number {
    return this.sessions.size;
  }

  get clients(): ClientConnection[] {
    return this.server.clients;
  }

  /** Cola y descartes del bus para una conexión (diagnóstico y tests). */
  clientStats(connectionId: number): HubClientStats | null {
    const conn = this.server.clients.find((c) => c.id === connectionId);
    return conn ? this.hub.stats(conn) : null;
  }

  private overview(): ProtocolOverviewSnapshot {
    return { sessions: this.registry.listSessions(), ...this.approvals.list() };
  }

  private need(sessionId: string): HostedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new ProtocolError('NOT_FOUND', 'Session not found.');
    return session;
  }

  /**
   * Una sesión que el daemon aloja y conduce. De una par solo tiene la
   * proyección: lo que pide `what` es cosa del proceso que la aloja.
   */
  private local(sessionId: string, what: string): HostedSession {
    if (this.peers.has(sessionId)) throw peerHostedOnly(what);
    return this.need(sessionId);
  }

  // ---------------------------------------------------------------------------
  // Actividad y apagado por inactividad
  // ---------------------------------------------------------------------------

  private operationStarted(): () => void {
    this.activeOperations++;
    return () => {
      this.activeOperations--;
      this.lastActivity = this.now();
    };
  }

  private armIdleTimer(): void {
    if (this.idleExitMs <= 0) return;
    const period = Math.max(50, Math.min(this.idleExitMs / 4, 30_000));
    this.idleTimer = setInterval(() => {
      if (this.isIdle()) {
        log.info('idle, shutting down', { idleExitMs: this.idleExitMs });
        void this.shutdown('idle');
      }
    }, period);
  }

  /**
   * Solo se está ocioso sin sesiones vivas **y** sin operaciones en curso. Que
   * no haya clientes conectados no cuenta: una sesión viva mantiene el daemon.
   */
  private isIdle(): boolean {
    return (
      // Una rutina habilitada tiene que poder vencer: el daemon no se apaga solo.
      !this.routines?.hasEnabled &&
      // Un recordatorio pendiente también tiene que poder avisar.
      !this.reminders?.hasPending &&
      // Y un vigilante activo tiene que poder saltar.
      !this.watches?.hasActive &&
      // Un chat emparejado tiene que poder hablarle al asistente.
      !this.channels?.keepsAlive &&
      // M25 fase 3 — ni una nota de voz a medio transcribir.
      !this.voiceNotes?.busy &&
      this.sessions.size === 0 &&
      this.peers.size === 0 &&
      this.closingSessions.size === 0 &&
      this.waking.size === 0 &&
      this.opening === 0 &&
      this.activeOperations === 0 &&
      this.now() - this.lastActivity >= this.idleExitMs
    );
  }

  /**
   * Apagado ordenado, una sola vez: cierra cada sesión por su propio camino,
   * despide a los clientes, retira el endpoint y, lo último, cierra el runtime
   * global del proceso.
   */
  shutdown(reason: ShutdownReason = 'requested'): Promise<void> {
    this.shuttingDown ??= (async () => {
      log.info('daemon shutting down', { reason, sessions: this.sessions.size });
      // Lo primero: ninguna rutina vence mientras se apaga.
      this.routines?.stop();
      // M23 — ni un reintento de arrancar la caja (la caja no es del daemon: no se para).
      this.boxAutostart.stop();
      // M21 — ni un recordatorio avisa a mitad del apagado.
      this.reminders?.stop();
      // M22 — ni un vigilante se evalúa mientras se apaga.
      this.watches?.stop();
      // M23 — ni una comprobación de acceso más.
      this.health?.stop();
      this.dreamingSchedule?.stop();
      // Una pasada de dreaming en vuelo se corta: no retiene el apagado.
      this.dreaming.close();
      // M25 fase 4 — ninguna subida a medias sobrevive al apagado, y sus plazos
      // se cancelan antes que las notas (que es la cola que usan).
      await this.settle('voice uploads', () => this.voiceUploads?.close());
      // M25 fase 3 — la voz lo primero: aborta la descarga del modelo y cierra
      // el worker, para que el apagado no se quede esperando a una
      // transcripción (ni a 4 GB). La cola queda cerrada: ni una nota más entra.
      await this.settle('voice', () => this.voiceNotes?.close());
      // Y ningún mensaje de un canal entra: deja de escuchar antes de cerrar sesiones.
      await this.settle('channels', () => this.channels?.stop());
      if (this.idleTimer) clearInterval(this.idleTimer);
      const sessions = [...this.sessions.values()];
      this.sessions.clear();
      await Promise.allSettled([
        ...sessions.map((s) => this.closeSession(s, 'server-shutdown')),
        ...this.closingSessions,
      ]);
      // Las sesiones pares no se cierran: siguen en sus procesos, sin daemon.
      this.peers.shutdown();
      // Los últimos eventos (`session.closed`) salen antes de la despedida.
      this.hub.flushAll();
      this.traces.closeAll();
      await this.settle('server', () => this.server.close(reason === 'idle' ? 'idle' : 'shutdown'));
      await this.settle('endpoint', () => this.claim.release());
      const socketDir = this.socketDir;
      if (socketDir)
        await this.settle('socket folder', () => rmdir(socketDir).catch(() => undefined));
      await this.settle('process teardown', () =>
        (this.opts.processTeardown ?? closeExecRuntime)(),
      );
      log.info('daemon stopped', { reason });
      this.resolveClosed(reason);
    })();
    return this.shuttingDown;
  }

  /** Muere sin limpiar nada, como con `kill -9`: el endpoint queda rancio. Solo tests. */
  async crash(): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer);
    await this.server.abort();
  }

  private async settle(step: string, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (err) {
      log.warn('shutdown step failed', { step, err });
    }
  }

  // ---------------------------------------------------------------------------
  // Sesiones
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Sesiones guardadas (M11)
  // ---------------------------------------------------------------------------

  /**
   * Al arrancar: cada sesión guardada vuelve a estar en la lista, con su foto
   * (saneada: nada en curso) y su `seq`, pero **sin montar**. Síncrono: ningún
   * cliente la ve a medias. Una que no se puede leer se deja en disco.
   */
  private recoverArchived(): void {
    if (!this.archive.persistent) return;
    const { sessions, skipped } = this.archive.list();
    for (const archived of sessions) {
      const id = archived.meta.sessionId;
      try {
        const files = this.archive.read(id);
        if (!files) continue;
        let snapshot: ProtocolSessionSnapshot;
        try {
          snapshot = restorableSnapshot(archived.snapshot, files.store, DAEMON_HOST);
        } finally {
          files.store.close();
        }
        this.dormant.set(id, { archived, snapshot });
        this.hub.openSession(id, snapshot.seq);
        this.registry.replace(snapshot);
      } catch (err) {
        log.warn('archived session not recovered', { sessionId: id, err });
      }
    }
    if (sessions.length > 0 || skipped.length > 0) {
      log.info('archived sessions recovered', {
        recovered: this.dormant.size,
        skipped: skipped.length,
      });
    }
  }

  /**
   * La sesión del daemon con su runtime montado: si es una guardada sin montar,
   * se monta ahora (una vez, aunque lo pidan dos a la vez).
   *
   * @throws ProtocolError `NOT_FOUND`, `UNAVAILABLE` (`peer-hosted`, `startup`, `cwd`).
   */
  private wake(sessionId: string, what: string): Promise<HostedSession> {
    if (this.peers.has(sessionId)) throw peerHostedOnly(what);
    const live = this.sessions.get(sessionId);
    if (live) return Promise.resolve(live);
    const pending = this.waking.get(sessionId);
    if (pending) return pending;
    const dormant = this.dormant.get(sessionId);
    if (!dormant) throw new ProtocolError('NOT_FOUND', 'Session not found.');
    const mounting = this.mountArchived(sessionId, dormant.archived).finally(() =>
      this.waking.delete(sessionId),
    );
    this.waking.set(sessionId, mounting);
    return mounting;
  }

  private async mountArchived(
    sessionId: string,
    archived: ArchivedSession,
  ): Promise<HostedSession> {
    if (this.shuttingDown) throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
    if (this.sessions.size + this.opening >= this.maxSessions) {
      throw new ProtocolError('UNAVAILABLE', 'Too many live sessions.');
    }
    const { meta } = archived;
    this.opening++;
    let files: SessionFiles | null = null;
    let session: HostedSession | null = null;
    let fallbackNotice: string | null = null;
    try {
      const unusable = await this.unusableCwd(meta.cwd);
      if (unusable) {
        throw new ProtocolError('UNAVAILABLE', `Cannot restore that session: ${unusable}.`, {
          reason: 'cwd',
        });
      }
      const startup = await this.startup({
        cwd: meta.cwd,
        provider: meta.provider,
        model: meta.model,
        sessionProfile: meta.sessionProfile,
        restoring: true,
      });
      if (startup.ok && startup.fallback) {
        const { fallback } = startup;
        fallbackNotice = fallbackMessage(fallback);
        log.warn('archived session started with another provider', {
          sessionId,
          reason: fallback.reason,
          savedProvider: fallback.saved.provider,
          savedModel: fallback.saved.model,
          provider: fallback.using.provider,
          model: fallback.using.model,
        });
      }
      if (!startup.ok) {
        log.warn('archived session startup failed', { sessionId, stage: startup.stage });
        throw new ProtocolError(
          'UNAVAILABLE',
          `Cannot restore that session here (${startup.stage}).`,
          { reason: 'startup' },
        );
      }
      files = this.archive.open(sessionId);
      session = await HostedSession.restore({
        sessionId,
        env: createSessionEnv({ cwd: meta.cwd, env: this.opts.env }),
        config: startup.config,
        router: startup.router,
        version: this.opts.version,
        sink: this.sinkFor(sessionId),
        remoteApprovals: () => this.opts.approver != null,
        approvalTimeoutMs: this.approvalTimeoutMs,
        files,
        archived,
        ...(this.opts.assistantData ? { assistantData: this.opts.assistantData } : {}),
        companionDataDir: this.companionDir,
        connectorSecretsDir: this.daemonDir,
        ...(this.opts.sessionsDir ? { transcriptsDir: this.opts.sessionsDir } : {}),
        ...this.routineProposals(),
        ...this.reminderBook(),
        ...this.watchProposals(),
        ...(this.opts.snapshotsHome ? { snapshotsHome: this.opts.snapshotsHome } : {}),
        snapshot: restorableSnapshot(archived.snapshot, files.conversation.store, DAEMON_HOST),
      });
      if (this.shuttingDown) {
        throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
      }
    } catch (err) {
      try {
        if (session) await session.host.dispose({ cancelBackground: true });
      } catch (disposeErr) {
        log.warn('restore teardown failed', { sessionId, err: disposeErr });
      } finally {
        files?.close();
      }
      if (err instanceof ProtocolError) throw err;
      log.error('archived session not restored', { sessionId, err });
      throw new ProtocolError('UNAVAILABLE', 'The daemon could not restore that session.', {
        reason: 'startup',
      });
    } finally {
      this.opening--;
    }
    // Síncrono desde aquí: la sesión pasa de guardada a montada.
    this.dormant.delete(sessionId);
    this.sessions.set(sessionId, session);
    session.publisher.start();
    session.publisher.flush();
    // Con otro provider/modelo del guardado: se avisa en la sesión y se persiste
    // ya el nuevo, para que el aviso no se repita en cada arranque.
    if (fallbackNotice) session.warn(fallbackNotice);
    session.persist();
    // Lo que quedó por heredar de la anterior (el daemon se paró antes).
    session.carryOverFrom(this.archive, this.opts.carryOver);
    log.info('archived session restored', { sessionId });
    return session;
  }

  /** Cierra de verdad una sesión guardada sin montar: deja de existir, también en disco. */
  private closeDormant(sessionId: string): void {
    const dormant = this.dormant.get(sessionId);
    if (!dormant) return;
    this.dormant.delete(sessionId);
    this.archive.remove(sessionId);
    this.registry.remove(sessionId);
    this.hub.endSession(sessionId, {
      ...dormant.snapshot,
      session: { ...dormant.snapshot.session, state: 'closed' },
    });
    log.info('session closed', { sessionId, reason: 'closed', archived: true });
  }

  /** Lectura de una sesión guardada sin montar (historial, contexto, memoria). */
  private readArchived<T>(
    sessionId: string,
    fn: (files: NonNullable<ReturnType<SessionArchive['read']>>) => T,
  ): T {
    const files = this.archive.read(sessionId);
    if (!files) throw new ProtocolError('NOT_FOUND', 'Session not found.');
    try {
      return fn(files);
    } finally {
      files.store.close();
    }
  }

  /** Lo que publica una sesión: primero la proyección, después el reparto. */
  private sinkFor(sessionId: string): {
    onEvents(events: ProtocolEvent[]): void;
    onOverflow(): void;
  } {
    return {
      onEvents: (events) => {
        for (const event of events) {
          this.registry.apply(event);
          this.approvals.apply(event);
        }
        this.hub.ingest(sessionId, events);
        // M18 — el espejo de los canales. Un fallo suyo no toca el reparto.
        const channels = this.channels;
        if (channels) {
          for (const event of events) {
            try {
              channels.observe(event);
            } catch (err) {
              log.warn('channel mirror failed', { err });
            }
          }
        }
      },
      onOverflow: () => {
        log.warn('session queue overflow, resync forced', { sessionId });
        const snapshot = this.sessions.get(sessionId)?.snapshot();
        if (snapshot) {
          this.registry.replace(snapshot);
          this.approvals.sync(snapshot);
        }
        this.hub.resync(sessionId);
      },
    };
  }

  /**
   * `sessions.open { resume }`: la sesión guardada del daemon con ese id, montada
   * (M11). Es la misma sesión, con sus ajustes: no admite los de una sesión nueva.
   * Una que ya está montada se devuelve tal cual; `origin` no cambia.
   *
   * @throws ProtocolError `INVALID_PARAMS` (otros ajustes), `NOT_FOUND`,
   *   `UNAVAILABLE` (`peer-hosted`, `startup`, `cwd`).
   */
  private resumeSession(
    params: Parameters<NonNullable<RequestHandlers['sessions.open']>>[0],
  ): Promise<HostedSession> {
    for (const field of RESUME_EXCLUSIVE) {
      if (params[field] !== undefined) {
        throw invalid(field, 'a resumed session keeps its own settings');
      }
    }
    return this.wake(params.resume as string, 'Resuming it');
  }

  private async openSession(
    params: Parameters<NonNullable<RequestHandlers['sessions.open']>>[0],
    origin?: ClientKind,
  ): Promise<HostedSession> {
    if (this.shuttingDown) throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
    if (params.resume !== undefined) return this.resumeSession(params);
    if (params.fresh !== undefined && params.agent !== COMPANION_AGENT) {
      throw invalid('fresh', 'only the companion starts a fresh conversation');
    }
    if (params.agent === COMPANION_AGENT) return this.openCompanion(params, origin);
    return this.openNewSession(params, origin);
  }

  /** La carpeta privada del daemon (`endpoint.json`, `telegram.json`, `connector-secrets.json`). */
  private get daemonDir(): string {
    return this.opts.dir ?? defaultEndpointDir();
  }

  /** Dónde guarda lo suyo el `companion` (M14). */
  private get companionDir(): string {
    return this.opts.companionDataDir ?? companionDataDir(this.opts.home ?? homedir());
  }

  /**
   * M18 parte 6E — una imagen que el asistente envió al chat, del almacén de
   * compartidas. `NOT_FOUND` si caducó o nunca existió; lo que ya no es una
   * imagen admitida, también (no se sirve).
   */
  sharedImage(imageId: string): SharedImage {
    let image: SharedImage | null;
    try {
      image = readSharedImage(imageId, sharedImagesDir(this.companionDir));
    } catch (err) {
      if (!(err instanceof UserImageError)) throw err;
      log.warn('shared image not served', { reason: err.message });
      image = null;
    }
    if (!image) throw new ProtocolError('NOT_FOUND', 'No such image (it may have expired).');
    return image;
  }

  /**
   * M14 — `sessions.open { agent: 'companion' }`: la sesión del asistente de
   * Stratum Dot, que es **una** y de larga vida. Si ya hay una (montada o
   * guardada sin montar) se devuelve esa, con sus ajustes; si no, se abre en su
   * propio directorio, que elige el daemon y nunca el cliente. Una sesión nueva
   * es explícita: se cierra la actual (`sessions.close`) y se abre otra.
   *
   * @throws ProtocolError `INVALID_PARAMS` (`cwd`), y los de `openNewSession`/`wake`.
   */
  private openCompanion(
    params: Parameters<NonNullable<RequestHandlers['sessions.open']>>[0],
    origin?: ClientKind,
  ): Promise<HostedSession> {
    if (params.cwd !== undefined) {
      throw invalid('cwd', 'the companion works in its own directory; do not pass cwd');
    }
    if (this.companionOpening) return this.companionOpening;
    const opening = (async (): Promise<HostedSession> => {
      const existing = this.companionSessionId();
      if (existing) return this.wake(existing, 'Opening the companion');
      const cwd = ensureCompanionWorkspace(this.companionDir);
      return this.openNewSession({ ...params, cwd }, origin);
    })().finally(() => {
      this.companionOpening = null;
    });
    this.companionOpening = opening;
    return opening;
  }

  /**
   * Cierre de M14 — `sessions.open { agent: 'companion', fresh: true }`: una
   * conversación **nueva** del asistente, sin esperar al modelo. Se abre con lo
   * que ya se sabía y los últimos mensajes de la actual, que solo entonces se
   * cierra y se archiva (`archived/<id>/`, no se borra); la nueva la compacta en
   * segundo plano y hereda su memoria (`CarryOver`). Cualquier fallo antes de
   * abrir la nueva deja la actual como estaba y siendo la del asistente.
   *
   * @throws ProtocolError `INVALID_PARAMS` (`cwd`, `fresh` sin `companion`),
   *   `BUSY` (un run en curso, u otra apertura del asistente), y los de `openNewSession`/`wake`.
   */
  private freshCompanion(
    params: Parameters<NonNullable<RequestHandlers['sessions.open']>>[0],
    origin?: ClientKind,
  ): Promise<{
    session: HostedSession;
    archived: { sessionId: string; memoryCarried: boolean } | null;
  }> {
    if (this.shuttingDown) throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
    if (params.agent !== COMPANION_AGENT) {
      throw invalid('fresh', 'only the companion starts a fresh conversation');
    }
    if (params.cwd !== undefined) {
      throw invalid('cwd', 'the companion works in its own directory; do not pass cwd');
    }
    if (this.companionOpening) {
      throw new ProtocolError('BUSY', 'The companion conversation is already being opened.');
    }
    const { fresh: _fresh, ...rest } = params;
    let archived: { sessionId: string; memoryCarried: boolean } | null = null;
    const opening = (async (): Promise<HostedSession> => {
      const cwd = ensureCompanionWorkspace(this.companionDir);
      const existing = this.companionSessionId();
      if (!existing) return this.openNewSession({ ...rest, cwd }, origin);

      const current = await this.wake(existing, 'Starting a new conversation');
      const keep = current.beginArchive();
      const conversation = current.conversation;
      const recent = current.recentMessages();
      let inherited: InheritedMemory | null = null;
      const next = await this.openNewSession(
        {
          ...rest,
          cwd,
          provider: rest.provider ?? current.host.agent.providerName,
          model: rest.model ?? current.host.agent.model,
        },
        origin,
        undefined,
        (sessionId) =>
          (inherited = provisionalInherited({
            sessionId,
            from: conversation.memory,
            previous: conversation.inherited,
            recent,
            now: new Date(this.now()).toISOString(),
          })),
      ).catch((err: unknown) => {
        keep();
        throw err;
      });
      // Desde aquí la nueva es la del asistente: la anterior se cierra y se archiva.
      this.sessions.delete(existing);
      await this.closeSession(current, 'closed');
      try {
        this.archive.archiveAway(existing, conversation);
      } catch (err) {
        // Sigue en disco con su conversación; al arrancar volverá como una sesión
        // guardada más antigua que la nueva, que es la que se elige.
        log.error('archived conversation not moved', { sessionId: existing, err });
      }
      archived = { sessionId: existing, memoryCarried: inherited !== null };
      log.info('companion conversation archived', {
        sessionId: existing,
        next: next.sessionId,
        memoryCarried: inherited !== null,
      });
      next.carryOverFrom(this.archive, this.opts.carryOver);
      return next;
    })().finally(() => {
      this.companionOpening = null;
    });
    this.companionOpening = opening;
    return opening.then((session) => ({ session, archived }));
  }

  /** La sesión del `companion` que ya tiene el daemon (la más reciente), o `null`. */
  private companionSessionId(): string | null {
    for (const [id, s] of this.sessions) {
      if (s.host.agent.promptPreset === 'companion' && !s.routineId) return id;
    }
    let best: { id: string; updatedAt: number } | null = null;
    for (const [id, d] of this.dormant) {
      // Las sesiones de rutinas (M16) no son «la» del companion.
      if (d.archived.meta.agent !== COMPANION_AGENT || d.archived.meta.routineId) continue;
      const updatedAt = d.archived.meta.updatedAt;
      if (!best || updatedAt > best.updatedAt) best = { id, updatedAt };
    }
    return best?.id ?? null;
  }

  // ---------------------------------------------------------------------------
  // Rutinas (M16)
  // ---------------------------------------------------------------------------

  /** El id de la sesión de una rutina (montada o guardada), o `null`. */
  private routineSessionId(routineId: string): string | null {
    for (const [id, s] of this.sessions) {
      if (s.routineId === routineId) return id;
    }
    let best: { id: string; updatedAt: number } | null = null;
    for (const [id, d] of this.dormant) {
      if (d.archived.meta.routineId !== routineId) continue;
      const updatedAt = d.archived.meta.updatedAt;
      if (!best || updatedAt > best.updatedAt) best = { id, updatedAt };
    }
    return best?.id ?? null;
  }

  /** Lo que ya hay de la sesión de una rutina, sin montar ni abrir nada. */
  private existingRoutineSession(
    routineId: string,
  ): { sessionId: string; running: boolean } | null {
    const id = this.routineSessionId(routineId);
    if (!id) return null;
    return { sessionId: id, running: this.sessions.get(id)?.running ?? false };
  }

  /**
   * La sesión de una rutina: la montada, la guardada (se monta) o una nueva del
   * `companion` en su directorio, con la misma caja y la misma memoria. Dos
   * disparos a la vez comparten la apertura.
   */
  private routineSession(routine: Routine): Promise<RoutineSession> {
    const pending = this.routineOpening.get(routine.id);
    if (pending) return pending;
    const opening = (async (): Promise<RoutineSession> => {
      if (this.shuttingDown) {
        throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
      }
      const existing = this.routineSessionId(routine.id);
      const hosted = existing
        ? await this.wake(existing, 'Running a routine')
        : await this.openNewSession(
            {
              agent: COMPANION_AGENT,
              cwd: ensureCompanionWorkspace(this.companionDir),
              ...(routine.model ? { model: routine.model } : {}),
            },
            undefined,
            routine.id,
          );
      return asRoutineSession(hosted);
    })().finally(() => {
      this.routineOpening.delete(routine.id);
    });
    this.routineOpening.set(routine.id, opening);
    return opening;
  }

  /** Cierra y borra la sesión de una rutina que se elimina (como `sessions.close`). */
  private async closeRoutineSession(routineId: string): Promise<void> {
    await this.routineOpening.get(routineId)?.catch(() => undefined);
    const id = this.routineSessionId(routineId);
    if (!id) return;
    if (this.dormant.has(id) && !this.waking.has(id)) {
      this.closeDormant(id);
      return;
    }
    const session = this.sessions.get(id) ?? (await this.wake(id, 'Closing it'));
    this.sessions.delete(id);
    await this.closeSession(session, 'closed');
    this.archive.remove(id);
  }

  private async openNewSession(
    params: Parameters<NonNullable<RequestHandlers['sessions.open']>>[0],
    origin?: ClientKind,
    /** M16 — solo el planificador de rutinas; `sessions.open` no puede pedirlo. */
    routineId?: string,
    /** Cierre de M14 — lo que hereda la sesión nueva, a partir de su id. */
    inherit?: (sessionId: string) => InheritedMemory | null,
  ): Promise<HostedSession> {
    if (this.sessions.size + this.opening >= this.maxSessions) {
      throw new ProtocolError('UNAVAILABLE', 'Too many live sessions.');
    }
    // El directorio lo valida quien va a trabajar en él, no quien lo pide.
    // El asistente lee todo lo que hay bajo su directorio: lo elige quien lo abre
    // (Desktop, una carpeta por conversación), y nunca vale el home (M12).
    const assistant = params.agent === ASSISTANT_AGENT;
    if (assistant && !params.cwd)
      throw invalid('cwd', 'the assistant needs its own directory (cwd)');
    const requested = params.cwd ?? this.opts.defaultCwd ?? homedir();
    if (!isAbsolute(requested)) throw invalid('cwd', 'cwd must be an absolute path');
    const cwd = resolve(requested);
    const assistantProblem = assistant
      ? assistantCwdProblem(cwd, this.opts.home ?? homedir())
      : null;
    if (assistantProblem) throw invalid('cwd', assistantProblem);
    // `params.env` está reservado: ni se usa ni se registra.

    // Desde aquí cuenta como sesión que se está abriendo (para `maxSessions`).
    this.opening++;
    try {
      const unusable = await this.unusableCwd(cwd);
      if (unusable) throw invalid('cwd', unusable);
      const startup: SessionStartup = await this.startup({
        cwd,
        ...(params.provider ? { provider: params.provider } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.sessionProfile ? { sessionProfile: params.sessionProfile } : {}),
      });
      if (!startup.ok) {
        log.warn('session startup failed', { stage: startup.stage });
        throw startup.stage === 'config'
          ? new ProtocolError('UNAVAILABLE', `Cannot load the configuration: ${startup.error}`)
          : invalid(
              startup.stage === 'profile' ? 'sessionProfile' : startup.stage,
              startup.error.slice(0, 1_000),
            );
      }
      let sessionId = generateSessionId();
      while (
        this.sessions.has(sessionId) ||
        this.peers.has(sessionId) ||
        this.dormant.has(sessionId) ||
        this.archive.has(sessionId) ||
        this.hub.hasSession(sessionId)
      ) {
        sessionId = generateSessionId();
      }
      const inherited = inherit?.(sessionId) ?? null;
      const files = this.archive.open(sessionId, inherited ? { inherited } : {});
      let session: HostedSession;
      try {
        session = await HostedSession.open({
          sessionId,
          env: createSessionEnv({ cwd, env: this.opts.env }),
          config: startup.config,
          router: startup.router,
          version: this.opts.version,
          sink: this.sinkFor(sessionId),
          remoteApprovals: () => this.opts.approver != null,
          approvalTimeoutMs: this.approvalTimeoutMs,
          files,
          ...(this.opts.assistantData ? { assistantData: this.opts.assistantData } : {}),
          companionDataDir: this.companionDir,
          connectorSecretsDir: this.daemonDir,
          ...(this.opts.sessionsDir ? { transcriptsDir: this.opts.sessionsDir } : {}),
          ...this.routineProposals(),
          ...this.reminderBook(),
          ...this.watchProposals(),
          ...(this.opts.snapshotsHome ? { snapshotsHome: this.opts.snapshotsHome } : {}),
          ...(params.readOnly !== undefined ? { readOnly: params.readOnly } : {}),
          ...(params.sessionProfile ? { sessionProfile: params.sessionProfile } : {}),
          ...(params.agent ? { agent: params.agent } : {}),
          ...(origin ? { origin } : {}),
          ...(routineId ? { routineId } : {}),
        });
      } catch (err) {
        // Nada de una sesión que no llegó a abrirse queda en disco.
        files.close();
        this.archive.remove(sessionId);
        throw err;
      }
      if (this.shuttingDown) {
        await session.host.dispose({ cancelBackground: true });
        files.close();
        this.archive.remove(sessionId);
        throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
      }
      this.sessions.set(sessionId, session);
      this.hub.openSession(sessionId);
      session.publisher.start();
      session.publisher.flush();
      session.persist();
      log.info('session opened', { sessionId, cwd });
      return session;
    } finally {
      this.opening--;
    }
  }

  /** Por qué el daemon no puede trabajar en ese directorio, o `null` si puede. */
  private async unusableCwd(cwd: string): Promise<string | null> {
    // Sin bloquear el bucle: la ruta la elige un cliente y puede ser una unidad de red.
    const isDirectory = await stat(cwd).then(
      (s) => s.isDirectory(),
      () => false,
    );
    if (!isDirectory) return 'cwd is not an existing directory';
    const accessible = await access(cwd, constants.R_OK | constants.X_OK).then(
      () => true,
      () => false,
    );
    return accessible ? null : 'cwd is not accessible to the daemon';
  }

  // ---------------------------------------------------------------------------
  // Traspaso de una sesión par al daemon (M10)
  // ---------------------------------------------------------------------------

  /**
   * `sessions.detach`: que una sesión par pase a alojarse aquí. Lo hace su
   * anfitrión (se le pide con `host.detach` y él traspasa con `host.handoff*`);
   * lo que se contesta sale del estado del daemon, no de su respuesta: si la
   * respuesta se pierde pero la sesión ya es de aquí, el traspaso se hizo.
   */
  private async detachSession(
    sessionId: string,
  ): Promise<{ status: 'detached' | 'already-daemon'; session: ProtocolSession }> {
    const hosted = this.sessions.get(sessionId);
    if (hosted) return { status: 'already-daemon', session: hosted.session() };
    if (!this.peers.has(sessionId)) throw new ProtocolError('NOT_FOUND', 'Session not found.');
    try {
      await this.peers.requestDetach(sessionId);
    } catch (err) {
      const now = this.sessions.get(sessionId);
      if (now) return { status: 'detached', session: now.session() };
      throw err;
    }
    const now = this.sessions.get(sessionId);
    if (!now) {
      throw new ProtocolError('UNAVAILABLE', 'The handoff did not complete.', {
        reason: 'host-unavailable',
      });
    }
    return { status: 'detached', session: now.session() };
  }

  /**
   * `host.handoffCommit`: monta la sesión con el contexto que entregó su
   * anfitrión par y, **solo si todo salió bien**, pasa a ser su único
   * anfitrión en un paso síncrono (valla al par, registra la sesión aquí y
   * anuncia el cambio con el `seq` siguiente). Si algo falla antes de ese paso,
   * la sesión montada se desmonta sin haber publicado nada y la sesión sigue
   * siendo del par.
   */
  private async commitHandoff(
    conn: ClientConnection,
    params: { sessionId: string; handoffId: string },
  ): Promise<{ session: ProtocolSession; epoch: number }> {
    const { sessionId } = params;
    // Desde aquí el traspaso está en `committing`: cualquier fallo lo devuelve al par.
    const { context, snapshot } = this.peers.takeHandoff(conn, params);
    this.opening++;
    let session: HostedSession | null = null;
    let files: SessionFiles | null = null;
    try {
      if (this.shuttingDown) {
        throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
      }
      // M11: ese id ya es de una sesión guardada aquí; no se mezclan dos historias.
      if (this.dormant.has(sessionId) || this.archive.has(sessionId)) {
        throw new ProtocolError(
          'NOT_TRANSFERABLE',
          'The daemon already has a saved session with that id; use `stratum attach`.',
          { reason: 'context' },
        );
      }
      if (this.sessions.size + this.opening - 1 >= this.maxSessions) {
        throw new ProtocolError('UNAVAILABLE', 'Too many live sessions.');
      }
      // M14: el companion es una sesión del daemon, nunca de un anfitrión par.
      if (embeddedPresetOf(context.agent) === 'companion') {
        throw new ProtocolError(
          'NOT_TRANSFERABLE',
          'A companion session lives in the daemon; it cannot be handed over.',
          { reason: 'context' },
        );
      }
      const cwd = resolve(context.cwd);
      const unusable = isAbsolute(context.cwd)
        ? ((context.agent === ASSISTANT_AGENT
            ? assistantCwdProblem(cwd, this.opts.home ?? homedir())
            : null) ?? (await this.unusableCwd(cwd)))
        : 'not absolute';
      if (unusable) {
        throw new ProtocolError('NOT_TRANSFERABLE', 'The daemon cannot use that directory.', {
          reason: 'cwd',
        });
      }
      const startup = await this.startup({
        cwd,
        provider: context.provider,
        model: context.model,
        sessionProfile: context.sessionProfile,
      });
      if (!startup.ok) {
        log.warn('handoff startup failed', { sessionId, stage: startup.stage });
        throw new ProtocolError(
          'NOT_TRANSFERABLE',
          `The daemon cannot start that session here (${startup.stage}).`,
          { reason: 'startup' },
        );
      }
      files = this.archive.open(sessionId);
      session = await HostedSession.adopt({
        files,
        sessionId,
        env: createSessionEnv({ cwd, env: this.opts.env }),
        config: startup.config,
        router: startup.router,
        version: this.opts.version,
        sink: this.sinkFor(sessionId),
        remoteApprovals: () => this.opts.approver != null,
        approvalTimeoutMs: this.approvalTimeoutMs,
        context,
        snapshot,
        ...(this.opts.assistantData ? { assistantData: this.opts.assistantData } : {}),
        companionDataDir: this.companionDir,
        connectorSecretsDir: this.daemonDir,
        ...(this.opts.sessionsDir ? { transcriptsDir: this.opts.sessionsDir } : {}),
        ...(this.opts.snapshotsHome ? { snapshotsHome: this.opts.snapshotsHome } : {}),
      });
      if (this.shuttingDown) {
        throw new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.');
      }
    } catch (err) {
      try {
        if (session) await session.host.dispose({ cancelBackground: true });
      } catch (disposeErr) {
        log.warn('handoff teardown failed', { sessionId, err: disposeErr });
      } finally {
        // Lo que se llegó a guardar no es de nadie: la sesión sigue en el par.
        if (files) {
          files.close();
          this.archive.remove(sessionId);
        }
        this.peers.abortHandoff(sessionId, params.handoffId);
      }
      if (err instanceof ProtocolError) throw err;
      log.error('handoff failed', { sessionId, err });
      throw new ProtocolError('NOT_TRANSFERABLE', 'The daemon could not take that session.', {
        reason: 'startup',
      });
    } finally {
      this.opening--;
    }

    // Commit: síncrono desde aquí. El par queda vallado y la sesión es de aquí.
    const { epoch } = this.peers.release(sessionId);
    this.sessions.set(sessionId, session);
    // Ya es de aquí: lo que falle al anunciarlo no deshace el traspaso (el
    // publicador nunca lanza; si lo hiciera, la foto lo corrige al resincronizar).
    try {
      session.publisher.start();
      session.publisher.flush();
      session.persist();
    } catch (err) {
      log.error('handoff announce failed', { sessionId, err });
    }
    log.info('session handed off to the daemon', { sessionId, epoch, cwd: context.cwd });
    return { session: session.session(), epoch };
  }

  private closeSession(
    session: HostedSession,
    reason: StateEventData['session.closed']['reason'],
  ): Promise<void> {
    const sessionId = session.sessionId;
    const closing = (async () => {
      try {
        await session.close(reason);
      } catch (err) {
        log.error('session close failed', { sessionId, err });
      } finally {
        // Nada de una sesión cerrada sigue pendiente de decisión.
        this.approvals.forget(sessionId);
        this.hub.closeSession(sessionId);
        this.lastActivity = this.now();
        log.info('session closed', { sessionId, reason });
      }
    })();
    this.closingSessions.add(closing);
    void closing.finally(() => this.closingSessions.delete(closing));
    return closing;
  }

  // ---------------------------------------------------------------------------
  // Métodos del protocolo
  // ---------------------------------------------------------------------------

  private handlers(conn: ClientConnection): RequestHandlers {
    const handlers: RequestHandlers = {
      'core.status': () => ({
        server: this.serverInfo,
        protocol: STRATUM_PROTOCOL_VERSION,
        startedAt: this.startedAt,
        clients: this.server.clients.length,
        liveSessions: this.registry.liveSessions,
        activeRuns: this.registry.activeRuns,
        pendingApprovals: this.approvals.count,
      }),
      'core.shutdown': (params) => {
        if (!params.force && this.registry.activeRuns > 0) {
          throw new ProtocolError('BUSY', 'There are runs in progress. Use force to stop anyway.');
        }
        log.info('shutdown requested', { connectionId: conn.id, force: params.force === true });
        // Después de contestar: la respuesta sale antes de la despedida.
        setImmediate(() => void this.shutdown('requested'));
        return {};
      },

      'agents.list': (params) => {
        // Una ruta relativa se resolvería contra el directorio del proceso del daemon.
        if (params.cwd !== undefined && !isAbsolute(params.cwd)) {
          throw invalid('cwd', 'cwd must be an absolute path');
        }
        const loader = new ProfileLoader(
          params.cwd ? [params.cwd] : [],
          pluginResourceRoots(params.cwd),
        );
        return {
          // Los agentes embebidos (M12, M14) van primero; un perfil con su
          // nombre no se puede abrir como tal (`sessions.open` elige el embebido).
          agents: [
            assistantAgentInfo(),
            companionAgentInfo(),
            ...loader
              .list()
              .filter((p) => !EMBEDDED_AGENTS.includes(p.name))
              .map((p) => ({
                name: p.name,
                description: p.description ?? '',
                mode: profileMode(p),
                origin: p.source?.scope ?? 'builtin',
                allowedTools: p.allowedTools ?? null,
                ...(p.provider ? { provider: p.provider } : {}),
                ...(p.model ? { model: p.model } : {}),
              })),
          ],
        };
      },
      'skills.list': (params) => {
        const embedded = embeddedPresetOf(params.agent);
        const assistant = embedded !== null;
        if (params.cwd !== undefined && !isAbsolute(params.cwd)) {
          throw invalid('cwd', 'cwd must be an absolute path');
        }
        // Las de código dependen del proyecto: sin `cwd` se listarían las del
        // directorio del proceso del daemon, que no es el de nadie.
        if (!assistant && params.cwd === undefined) {
          throw invalid('cwd', 'cwd is required to list the skills of a coding agent');
        }
        const config = assistant ? this.opts.config : this.configFor(params.cwd);
        if (!config.skills.enabled) return { skills: [] };
        // El asistente no mira ningún directorio: su `cwd` no se usa.
        const registry = sessionSkills(
          config,
          embedded ?? 'coding',
          params.cwd ?? '',
          assistant ? [] : pluginResourceRoots(params.cwd),
        );
        // Sin ruta ni cuerpo: un cliente no lee ficheros del anfitrión.
        return {
          skills: registry.entries.map((e) => ({
            name: e.name,
            description: e.description,
            scope: e.scope,
            presets: e.presets,
          })),
        };
      },
      'models.list': async (params) => {
        // De la config solo salen alias e ids: ni `baseUrl`, ni claves, ni cabeceras.
        const providers = this.opts.config.provider?.providers ?? {};
        const defaultProvider = this.opts.config.provider?.default;
        const names = params.provider ? [params.provider] : Object.keys(providers);
        const models: ProtocolModel[] = [];
        let error: string | undefined;
        for (const name of names) {
          const entry = providers[name];
          if (!entry) throw new ProtocolError('NOT_FOUND', 'Provider not found.');
          const found: ProtocolModel[] = [];
          try {
            const infos = await fetchModelInfos(entry.baseUrl, entry.apiKey, { timeoutMs: 3000 });
            for (const m of infos) {
              found.push({ provider: name, id: m.id, contextWindow: m.contextWindow ?? null });
            }
          } catch {
            // Sin el detalle: puede nombrar la URL del backend.
            error ??= `Could not list the models of "${name}".`;
          }
          // El modelo configurado se ofrece aunque el backend no liste modelos.
          if (entry.model && !found.some((m) => m.id === entry.model)) {
            found.unshift({ provider: name, id: entry.model, contextWindow: null });
          }
          for (const m of found) {
            // M15: la visión solo es la declarada en la config, nunca la de `/models`.
            const vision = entry.models?.[m.id]?.vision;
            const withVision = vision ? { ...m, vision: { coordinates: vision.coordinates } } : m;
            models.push(
              name === defaultProvider && m.id === entry.model
                ? { ...withVision, default: true }
                : withVision,
            );
          }
        }
        return { models, ...(error ? { error } : {}) };
      },

      'sessions.list': (params) => {
        // Las guardadas no se listan todavía: el daemon solo conoce las vivas.
        const sessions = params.live === false ? [] : this.registry.listSessions();
        return { sessions: params.limit ? sessions.slice(0, params.limit) : sessions };
      },
      'sessions.get': (params) => ({
        snapshot:
          this.peers.snapshotOf(params.sessionId) ??
          this.dormant.get(params.sessionId)?.snapshot ??
          this.need(params.sessionId).snapshot(),
      }),
      // M11 — conversación guardada, contexto y memoria de sesión. De una par
      // el daemon solo tiene la proyección: no guarda su conversación.
      'sessions.history': (params) => {
        if (this.peers.has(params.sessionId)) throw peerHostedOnly('Its saved conversation');
        const live = this.sessions.get(params.sessionId);
        if (live) return historyPage(live.conversation.store, params.before, params.limit);
        if (!this.dormant.has(params.sessionId)) {
          throw new ProtocolError('NOT_FOUND', 'Session not found.');
        }
        return this.readArchived(params.sessionId, (files) =>
          historyPage(files.store, params.before, params.limit),
        );
      },
      'sessions.context': (params) => {
        if (this.peers.has(params.sessionId)) throw peerHostedOnly('Its context');
        const live = this.sessions.get(params.sessionId);
        if (live) {
          return {
            report: liveContextReport(
              params.sessionId,
              live.host.agent.getContextReport(),
              live.conversation.memory,
            ),
          };
        }
        const dormant = this.dormant.get(params.sessionId);
        if (!dormant) throw new ProtocolError('NOT_FOUND', 'Session not found.');
        const enabled = this.configFor(dormant.archived.meta.cwd).memory.session.enabled;
        return this.readArchived(params.sessionId, (files) => ({
          report: archivedContextReport(
            params.sessionId,
            files.store,
            files.state,
            files.memory,
            enabled,
          ),
        }));
      },
      'sessions.memory': (params) => {
        if (this.peers.has(params.sessionId)) throw peerHostedOnly('Its session memory');
        const live = this.sessions.get(params.sessionId);
        if (live) {
          return {
            memory: protocolMemory(live.conversation.memory, live.conversation.inherited),
          };
        }
        if (!this.dormant.has(params.sessionId)) {
          throw new ProtocolError('NOT_FOUND', 'Session not found.');
        }
        return this.readArchived(params.sessionId, (files) => ({
          memory: protocolMemory(files.memory, files.inherited),
        }));
      },
      'sessions.open': async (params) => {
        if (params.fresh === true && params.resume === undefined) {
          const { session, archived } = await this.freshCompanion(params, conn.client?.kind);
          return { session: session.session(), ...(archived ? { archived } : {}) };
        }
        return { session: (await this.openSession(params, conn.client?.kind)).session() };
      },
      'sessions.close': async (params) => {
        if (this.dormant.has(params.sessionId) && !this.waking.has(params.sessionId)) {
          this.closeDormant(params.sessionId);
          return {};
        }
        const session = this.sessions.has(params.sessionId)
          ? this.local(params.sessionId, 'Closing it')
          : await this.wake(params.sessionId, 'Closing it');
        // Deja de existir ya para los demás; lo que se desmonta es solo lo suyo.
        this.sessions.delete(params.sessionId);
        await this.closeSession(session, 'closed');
        // Cerrarla es acabarla: no vuelve al reiniciar (M11).
        this.archive.remove(params.sessionId);
        return {};
      },
      'sessions.setModel': async (params) => ({
        session: (await this.wake(params.sessionId, 'Changing its model')).setModel(
          params.model,
          params.provider,
        ),
      }),
      'sessions.setAgent': async (params) => ({
        session: (await this.wake(params.sessionId, 'Changing its agent')).setAgent(params.agent),
      }),
      'sessions.setReadOnly': async (params) => ({
        session: (await this.wake(params.sessionId, 'Changing read-only')).setReadOnly(
          params.readOnly,
        ),
      }),
      'sessions.setProfile': async (params) => ({
        session: (await this.wake(params.sessionId, 'Changing its session profile')).setProfile(
          params.profile,
        ),
      }),
      'sessions.extensions': ({ sessionId, action }) =>
        this.mounted(sessionId, 'Plugins').extensionRequest(conn.id, action),
      // Solo leen y nunca montan: de una sesión guardada no hay nada montado que enseñar.
      'sessions.inspect': (params) => ({
        inspection: this.mounted(params.sessionId, 'Its setup').inspect(),
      }),
      'sessions.turns': async (params) => ({
        turns: await this.mounted(params.sessionId, 'Its undoable turns').undoableTurns(),
      }),
      // La pregunta lateral usa el contexto de la sesión: una guardada se monta.
      'sessions.ask': async (params) =>
        (await this.wake(params.sessionId, 'Asking a side question')).ask(params.question),
      'sessions.init': async (params) => ({
        run: (await this.wake(params.sessionId, 'Initializing its project')).initProject(
          params.focus,
        ),
      }),
      'sessions.reloadMcp': async (params) =>
        (await this.wake(params.sessionId, 'Reloading its MCP servers')).reloadMcp(),
      'sessions.detach': (params) => this.detachSession(params.sessionId),
      // `approve` lo comprueba `authorize` antes de llegar aquí. Una sesión par
      // deshace en su terminal (`/undo`); una guardada se monta para hacerlo.
      'sessions.revert': async ({ sessionId, operationId: _op, ...params }) => {
        void _op;
        const session = await this.wake(sessionId, 'Reverting its files');
        log.info('session revert requested', {
          sessionId,
          connectionId: conn.id,
          client: conn.client?.name,
          dryRun: params.dryRun === true,
          force: params.force === true,
        });
        return session.revert(params);
      },

      'runs.list': (params) => ({ runs: this.registry.listRuns(params) }),
      'runs.get': (params) => {
        const run = this.registry.run(params.runId);
        if (!run) throw new ProtocolError('NOT_FOUND', 'Run not found.');
        return { run };
      },
      'runs.start': async (params) => ({
        run: (await this.wake(params.sessionId, 'Starting a run')).startRun(
          params.input,
          params.mode ?? 'normal',
          params.images?.length ? { images: params.images } : {},
        ),
      }),
      // Sobre una sesión par, cancelar y redirigir se reenvían a su anfitrión:
      // el resultado es el que da su runtime, no uno calculado aquí.
      'runs.steer': async (params) => ({
        status: this.peers.has(params.sessionId)
          ? await this.peers.steer(params.sessionId, params.text, params.images)
          : this.dormant.has(params.sessionId)
            ? 'not-accepting'
            : this.need(params.sessionId).steer(params.text, params.images),
      }),
      'runs.cancel': async (params) => ({
        status: this.peers.has(params.sessionId)
          ? await this.peers.cancel(params.sessionId, params.runId)
          : this.dormant.has(params.sessionId)
            ? 'not-running'
            : this.need(params.sessionId).cancel(params.runId),
      }),
      // Pausa cooperativa. El daemon no pausa nada: entrega la orden a quien
      // aloja la sesión —su `SessionHost`, aquí o en otro proceso— y no da el run
      // por pausado hasta que su anfitrión lo publique (`run.updated`).
      'runs.pause': async (params) => ({
        status: this.peers.has(params.sessionId)
          ? await this.peers.pause(params.sessionId, params.runId)
          : this.dormant.has(params.sessionId)
            ? 'not-running'
            : this.need(params.sessionId).pause(params.runId),
      }),
      'runs.resume': async (params) => ({
        status: this.peers.has(params.sessionId)
          ? await this.peers.resume(params.sessionId, params.runId)
          : this.dormant.has(params.sessionId)
            ? 'not-running'
            : this.need(params.sessionId).resume(params.runId),
      }),

      // Centro de aprobaciones. Listar es de quien observa; resolver exige la
      // capacidad `approve` (`authorize.ts`) y, además, no ser el anfitrión de
      // esa sesión (`ApprovalCenter`). Gana la primera respuesta válida.
      'approvals.list': (params) => this.approvals.list(params.sessionId),
      'approvals.resolve': async (params) => {
        await this.approvals.resolve(conn, {
          kind: 'approval',
          id: params.approvalId,
          ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
          decision: params.decision,
          ...(params.phrase !== undefined ? { phrase: params.phrase } : {}),
          ...(params.grant ? { grant: params.grant } : {}),
        });
        return {};
      },
      // M17 — revocar una concesión solo resta autoridad: basta `control`. La
      // concesión está en memoria de quien aloja la sesión.
      'grants.revoke': async (params) => {
        if (this.peers.has(params.sessionId)) {
          return { grant: await this.peers.revokeGrant(params.sessionId, params.grantId) };
        }
        if (this.dormant.has(params.sessionId)) {
          throw new ProtocolError('NOT_FOUND', 'No such grant.');
        }
        const grant = this.need(params.sessionId).host.interactions.grants.revoke(params.grantId);
        if (!grant) throw new ProtocolError('NOT_FOUND', 'No such grant.');
        return { grant };
      },
      'questions.answer': async (params) => {
        await this.approvals.resolve(conn, {
          kind: 'question',
          id: params.requestId,
          ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
          answers: params.answers,
        });
        return {};
      },
      'plans.decide': async (params) => {
        await this.approvals.resolve(conn, {
          kind: 'plan',
          id: params.requestId,
          ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
          decision: params.decision,
          ...(params.plan ? { plan: params.plan } : {}),
        });
        return {};
      },

      'jobs.list': (params) => ({
        jobs:
          this.peers.snapshotOf(params.sessionId)?.jobs ??
          this.dormant.get(params.sessionId)?.snapshot.jobs ??
          this.need(params.sessionId).jobs(),
      }),
      'jobs.cancel': async (params) => {
        // Una sesión guardada sin montar no tiene jobs: murieron con su proceso.
        if (this.dormant.has(params.sessionId)) {
          throw new ProtocolError('NOT_FOUND', 'Job not found.');
        }
        await this.local(params.sessionId, 'Cancelling a job').cancelJob(params.jobId);
        return {};
      },
      'jobs.background': (params) => {
        // Una sesión guardada sin montar no tiene nada corriendo.
        if (this.dormant.has(params.sessionId) && !this.sessions.has(params.sessionId)) {
          return { moved: 0, errors: [] };
        }
        return this.local(params.sessionId, 'Backgrounding a command').backgroundJobs();
      },

      // Modo código de Desktop: el working tree del proyecto de la sesión. Solo
      // lee el disco (la lógica de git está en `git/`), también de una par o de
      // una guardada sin montar, que no se monta para esto.
      'git.changes': async (params) => {
        const cwd = this.projectCwdOf(params.sessionId);
        const summary = await collectWorkingTreeChanges(cwd);
        return { changes: boundedChanges(summary, GIT_CHANGES_LIMITS) };
      },
      'git.diff': async (params) => {
        const cwd = this.projectCwdOf(params.sessionId);
        // Los literales extra de la sesión se redactan como en su salida.
        const extraRedactions = this.configFor(cwd).tools?.redaction?.extraPatterns ?? [];
        const result = await collectFileDiff(cwd, params.path, {
          maxBytes: GIT_DIFF_LIMITS.bytes,
          extraRedactions,
        });
        if (!result.ok) {
          if (result.reason === 'invalid-path') throw invalid('path', result.message);
          throw new ProtocolError('UNAVAILABLE', result.message, { reason: 'not-a-repo' });
        }
        return { diff: result.diff, truncated: result.truncated, binary: result.binary };
      },

      // El navegador del agente de una sesión: vive en el proceso que la aloja,
      // así que de una par solo hay proyección. Mirarlo nunca lo arranca ni
      // monta una sesión guardada.
      'browser.screen': async (params) => {
        if (this.peers.has(params.sessionId)) throw peerHostedOnly('Its browser');
        const live = this.sessions.get(params.sessionId);
        if (live) return live.browserScreen(BROWSER_SCREEN_LIMITS.maxBytes);
        const dormant = this.dormant.get(params.sessionId);
        if (!dormant) throw new ProtocolError('NOT_FOUND', 'Session not found.');
        return {
          browser:
            embeddedPresetOf(dormant.archived.meta.agent) === 'companion'
              ? { state: 'unavailable' as const, reason: 'not-supported' }
              : { state: 'closed' as const },
          screen: null,
        };
      },
      'browser.navigate': async (params) => {
        const session = await this.wake(params.sessionId, 'Its browser');
        return session.browserNavigate(params.action, params.url);
      },

      'memory.documents': (params) => {
        const cwd = this.projectCwdOf(params.sessionId);
        const config = this.configFor(cwd);
        const { projectContent, globalContent } = new MemoryManager(
          config,
          cwd,
          'project',
        ).getProjectMemory();
        const document = (content: string) => {
          if (!content) return null;
          const text = redactText(content, config);
          return {
            content: text.slice(0, MEMORY_DOCUMENT_LIMITS.chars),
            truncated: text.length > MEMORY_DOCUMENT_LIMITS.chars,
          };
        };
        return { project: document(projectContent), global: document(globalContent) };
      },
      'memory.status': async (params) => {
        const memory = getDecisionMemory(
          this.memoryConfigFor(this.memoryCwd(params), params.agent),
        );
        const backend = await memory.vectors.backendName().catch(() => 'none');
        return {
          decisions: memory.list().length,
          indexed: backend === 'sqlite-vec' || backend === 'fallback',
          backend:
            backend === 'sqlite-vec' ? 'sqlite-vec' : backend === 'none' ? 'none' : 'fallback',
        };
      },
      'memory.decisions': async (params) => {
        const projectCwd = this.memoryCwd(params);
        const config = this.memoryConfigFor(projectCwd, params.agent);
        const memory = getDecisionMemory(config);
        const limit = params.limit ?? 50;
        const records = params.query
          ? (await memory.search(params.query, limit)).map((r) => r.record)
          : memory.list().slice(-limit).reverse();
        // Lo guardado puede llevar lo que llevaba la conversación: sale redactado.
        const redact = (text: string) => redactText(text, config);
        // M19: la memoria de un agente embebido es con secciones; la de un proyecto, no.
        const sections = projectCwd === undefined;
        return {
          decisions: records.map((r) => ({
            id: r.id,
            title: redact(r.title),
            type: sections ? presentedType(r.type, 'sections') : r.type,
            tags: r.tags,
            importance: r.importance,
            timestamp: r.timestamp,
            ...(r.updatedAt ? { updatedAt: r.updatedAt } : {}),
            ...(sections ? { summary: redact(summaryOf(r)) } : {}),
            content: redact(r.content),
            ...(r.source ? { source: r.source } : {}),
            ...(r.session_id ? { sessionId: r.session_id } : {}),
          })),
        };
      },
      'memory.forget': async (params) => {
        const projectCwd = this.memoryCwd(params);
        const memory = getDecisionMemory(this.memoryConfigFor(projectCwd, params.agent));
        const removed = await memory.remove(params.decisionId);
        // Ninguna línea de log lleva el título ni el contenido.
        log.info('memory decision forgotten', {
          decisionId: params.decisionId,
          memory: projectCwd !== undefined ? 'project' : (params.agent ?? 'assistant'),
          removed,
          connectionId: conn.id,
        });
        return { removed };
      },
      'memory.reclassify': async (params) => {
        const memory = getDecisionMemory(this.memoryConfigFor(undefined, params.agent));
        const updated = await memory.reclassify(params.decisionId, { type: params.type });
        log.info('memory decision reclassified', {
          decisionId: params.decisionId,
          memory: params.agent,
          type: params.type,
          updated: updated !== undefined,
          connectionId: conn.id,
        });
        return { updated: updated !== undefined };
      },
      'memory.changes': (params) => {
        const config = this.memoryConfigFor(this.memoryCwd(params), params.agent);
        const memory = getDecisionMemory(config);
        const redact = (text: string) => redactText(text, config);
        const text = (value: unknown) => (typeof value === 'string' ? redact(value) : '');
        return {
          changes: openMemoryHistory(config)
            .list()
            .slice(0, params.limit ?? 50)
            .map((c) => ({
              id: c.id,
              at: c.at,
              action: c.action,
              by: c.by,
              decisionId: c.decisionId,
              title: text(c.before['title']),
              content: text(c.before['content']).slice(0, 2400),
              ...(c.after
                ? {
                    newTitle: redact(c.after.title),
                    newContent: redact(c.after.content).slice(0, 2400),
                  }
                : {}),
              reason: redact(c.reason).slice(0, 1000),
              undone: c.undoneAt !== undefined,
              undoable: isUndoable(memory, c),
            })),
        };
      },
      'memory.undoChange': async (params) => {
        const projectCwd = this.memoryCwd(params);
        const config = this.memoryConfigFor(projectCwd, params.agent);
        const result = await undoChange(
          getDecisionMemory(config),
          openMemoryHistory(config),
          params.changeId,
        );
        // Sin título, contenido ni motivo en el log.
        log.info('memory change undone', {
          changeId: params.changeId,
          memory: projectCwd !== undefined ? 'project' : (params.agent ?? 'assistant'),
          undone: result.ok,
          connectionId: conn.id,
        });
        if (!result.ok) return { undone: false, message: result.error.slice(0, 1000) };
        return {
          undone: true,
          message:
            result.change.action === 'corrected'
              ? 'The memory is back as it was before the change.'
              : 'The memory is back.',
        };
      },

      'memory.proposals': (params) => ({
        proposals: this.dreaming.list(this.dreamTarget(params.cwd, params.agent)),
      }),
      'memory.dream': async (params) => {
        const target = this.dreamTarget(params.cwd, params.agent);
        if (this.dreaming.isRunning(target)) {
          throw new ProtocolError('BUSY', 'A dreaming pass is already running for this memory.');
        }
        return this.dreaming.run(target, { ...(params.force ? { force: true } : {}) });
      },
      'memory.applyProposal': async (params) => {
        const result = await this.dreaming.apply(
          this.dreamTarget(params.cwd, params.agent),
          params.proposalId,
        );
        // Sin título ni contenido en el log.
        log.info('memory proposal applied', {
          proposalId: params.proposalId,
          memory: params.cwd !== undefined ? 'project' : (params.agent ?? 'assistant'),
          applied: result.applied,
          connectionId: conn.id,
        });
        return result;
      },
      'memory.rejectProposal': (params) => {
        const result = this.dreaming.reject(
          this.dreamTarget(params.cwd, params.agent),
          params.proposalId,
        );
        log.info('memory proposal rejected', {
          proposalId: params.proposalId,
          rejected: result.rejected,
          connectionId: conn.id,
        });
        return result;
      },

      'box.status': async () => ({ box: await this.box.status() }),
      'box.screen': async () => {
        try {
          return { screen: await this.box.screen(BOX_SCREEN_LIMITS.maxBytes) };
        } catch (err) {
          if (err instanceof BoxScreenUnavailableError) {
            throw new ProtocolError('UNAVAILABLE', err.message, { reason: err.reason });
          }
          if (err instanceof BoxUnavailableError) {
            throw new ProtocolError('UNAVAILABLE', err.message, { reason: 'no-runtime' });
          }
          if (err instanceof BoxCommandError) {
            throw new ProtocolError('UNAVAILABLE', err.message, { reason: 'box-failed' });
          }
          throw err;
        }
      },
      'box.start': () => boxOperation(() => this.box.start()),
      'box.stop': () => boxOperation(() => this.box.stop()),
      'box.reset': () => boxOperation(() => this.box.reset()),

      // M18 parte 6E — una imagen que el asistente envió, por trozos (no cabe en un mensaje).
      'images.get': ({ imageId, offset = 0 }) => {
        const image = this.sharedImage(imageId);
        if (offset > image.bytes)
          throw new ProtocolError('INVALID_PARAMS', 'offset is past the end.');
        const end = Math.min(image.bytes, offset + SHARED_IMAGE_LIMITS.chunkBytes);
        return {
          image: { id: image.id, mime: image.mime, bytes: image.bytes },
          offset,
          data: image.data.subarray(offset, end).toString('base64'),
          next: end < image.bytes ? end : null,
        };
      },

      // M16 — rutinas. Ninguna línea de log lleva el `prompt`.
      'routines.list': () => {
        const routines = this.routinesOrThrow();
        return { routines: routines.list().map(toProtocolRoutine), readOnly: routines.readOnly };
      },
      'routines.add': (params) =>
        routineOperation(() => {
          const { operationId: _op, ...input } = params;
          // Por el protocolo crea la persona; el agente solo con `propose_routine`.
          return {
            routine: toProtocolRoutine(this.routinesOrThrow().add({ ...input, origin: 'person' })),
          };
        }),
      'routines.update': (params) =>
        routineOperation(() => ({
          routine: toProtocolRoutine(
            this.routinesOrThrow().update(params.routineId, toRoutinePatch(params.patch)),
          ),
        })),
      'routines.remove': (params) =>
        routineOperation(async () => {
          const routines = this.routinesOrThrow();
          const status = routines.get(params.routineId);
          await routines.remove(params.routineId);
          // `remove` ya lanzó `not-found` si no existía.
          return { routine: toProtocolRoutine(status!) };
        }),
      'routines.run': (params) =>
        routineOperation(async () => {
          const routines = this.routinesOrThrow();
          const fire = await routines.runNow(params.routineId);
          return {
            fire: toProtocolFire(fire),
            routine: toProtocolRoutine(routines.get(params.routineId)!),
          };
        }),

      // M21 — sus recordatorios. Sin `reminders.add`: los crea el `companion`
      // con su tool (crear no se confirma, solo avisa a la persona).
      'reminders.list': () => {
        const reminders = this.remindersOrThrow();
        return { reminders: reminders.list(this.now()), readOnly: reminders.readOnly };
      },
      'reminders.cancel': (params) =>
        reminderOperation(() => ({
          reminder: this.remindersOrThrow().cancel(params.reminderId, this.now()),
        })),

      // M22 — sus vigilantes. Crear exige `approve` (aquí, la persona; el
      // agente solo con `propose_watch` confirmado); lo demás solo resta.
      // Ninguna línea de log lleva el nombre ni los argumentos.
      'doctor.run': async () => ({
        report: await this.doctorReport(conn.client?.kind === 'cli' ? conn.client.version : null),
      }),

      // M25 fase 4 — push-to-talk (§35). El texto vuelve solo a quien lo pidió:
      // sin eventos y sin entrar en ninguna conversación. Ni el audio ni el
      // texto pasan por el log.
      'voice.begin': async (params) => {
        const uploads = this.voiceUploadsOrThrow();
        // La sesión solo dice en qué traza se anota la nota al final.
        if (
          !this.sessions.has(params.sessionId) &&
          !this.dormant.has(params.sessionId) &&
          !this.peers.connected(params.sessionId)
        ) {
          throw new ProtocolError('NOT_FOUND', 'Session not found.');
        }
        const voice = this.voiceConfig();
        if (!voice.enabled) {
          throw new ProtocolError('UNAVAILABLE', 'Voice is disabled in the configuration.', {
            reason: 'voice-disabled',
          });
        }
        // Sin `verify`: son 4 GB de sumas, y desde aquí nunca se descarga.
        const status = await (this.opts.voiceModelStatus ?? defaultVoiceModelStatus)(
          voiceModelDir(),
        );
        if (status.state !== 'ready') {
          throw new ProtocolError(
            'UNAVAILABLE',
            'The speech model is not downloaded. Run "stratum voice download".',
            { reason: 'voice-model-missing' },
          );
        }
        return uploads.begin(conn.id, params.sessionId);
      },
      'voice.append': (params) =>
        this.voiceUploadsOrThrow().append(conn.id, params.uploadId, params.seq, params.pcm),
      'voice.end': async (params) => {
        const uploads = this.voiceUploadsOrThrow();
        const done = await uploads.end(conn.id, params.uploadId).catch((err: unknown) => {
          throw this.voiceEndFailure(err, conn.id);
        });
        // La nota se anota en la traza de su sesión como una de Telegram: solo
        // metadatos. Si no está montada, no hay dónde dejarla y no pasa nada.
        this.sessions.get(done.sessionId)?.traceRuntime({
          event: 'voice',
          source: conn.client?.kind ?? 'other',
          ...done.meta,
          model: VOICE_MODEL_ID,
        });
        return { transcript: done.transcript };
      },
      'voice.cancel': (params) => {
        this.voiceUploadsOrThrow().cancel(conn.id, params.uploadId);
        return {};
      },
      'watches.list': () => {
        const watches = this.watchesOrThrow();
        return {
          watches: watches.list().map(toProtocolWatch),
          checks: this.watchChecks(),
          readOnly: watches.readOnly,
        };
      },
      'watches.add': (params) =>
        watchOperation(() => {
          const watches = this.watchesOrThrow();
          // Antes que validar: con el almacén en solo lectura no se crea nada.
          if (watches.readOnly) {
            throw new ProtocolError('UNAVAILABLE', 'The watches file cannot be modified.', {
              reason: 'read-only',
            });
          }
          const { operationId: _op, ...request } = params;
          const outcome = this.defineWatch({ ...request, origin: 'person' });
          if (!outcome.ok) throw invalidWatch(outcome.error);
          const watch = watches.add(outcome.definition);
          log.info('watch added', {
            watchId: watch.id,
            connector: watch.connector,
            connectionId: conn.id,
          });
          return { watch: toProtocolWatch(watch) };
        }),
      'watches.pause': (params) =>
        watchOperation(() => ({
          watch: toProtocolWatch(this.watchesOrThrow().setStatus(params.watchId, 'paused')),
        })),
      'watches.resume': (params) =>
        watchOperation(() => ({
          watch: toProtocolWatch(this.watchesOrThrow().setStatus(params.watchId, 'active')),
        })),
      'watches.remove': (params) =>
        watchOperation(() => {
          const watch = this.watchesOrThrow().remove(params.watchId);
          log.info('watch removed', { watchId: watch.id, connectionId: conn.id });
          return { watch: toProtocolWatch(watch) };
        }),

      // M20 — conectores del asistente. Lo activo vive en `connectors.json`,
      // que solo escribe el daemon; la sesión lo lee al empezar cada turno.
      'connectors.list': () => this.connectorsList(),
      'connectors.enable': async (params) => {
        const result = this.changeConnector(params.connectorId, true);
        // Con la caja ya en marcha, la de conectores arranca ahora; si no, con
        // el siguiente `box.start`. Un fallo aquí no deshace la activación:
        // el conector no conecta y la sesión lo avisa.
        if (result.changed) await this.box.ensureConnectors().catch(() => undefined);
        log.info('connector enabled', { connectorId: params.connectorId, connectionId: conn.id });
        return result;
      },
      'connectors.disable': (params) => {
        const result = this.changeConnector(params.connectorId, false);
        log.info('connector disabled', { connectorId: params.connectorId, connectionId: conn.id });
        return result;
      },

      // M18 — canales externos. Nada de esto devuelve ni registra el token.
      'channels.status': () => this.channelsOrThrow().status(),
      'channels.reload': () => this.channelsOrThrow().reload(),
      'channels.pairBegin': () => this.channelsOrThrow().pairBegin(),
      'channels.pairConfirm': (params) => {
        const paired = this.channelsOrThrow().pairConfirm(params.userId);
        log.info('telegram pairing confirmed', { connectionId: conn.id });
        return { paired };
      },
      'channels.unpair': (params) => ({ removed: this.channelsOrThrow().unpair(params.userId) }),

      'events.subscribe': (params) => this.hub.subscribe(conn, params.scope),
      'events.unsubscribe': (params) => {
        this.hub.unsubscribe(conn, params.subscriptionId);
        return {};
      },
      'trace.subscribe': (params) =>
        this.traces.subscribe(conn, params.sessionId, this.traceFileOf(params.sessionId)),
      'trace.unsubscribe': (params) => {
        this.traces.unsubscribe(conn, params.subscriptionId);
        return {};
      },

      // Anfitriones pares. La capacidad `host` da acceso a estos tres métodos;
      // sobre qué sesiones, lo decide `PeerSessions`: las que registró esa conexión.
      'host.register': (params) => this.peers.register(conn, params),
      'host.publish': (params) => {
        this.peers.publish(conn, params);
        return {};
      },
      'host.unregister': (params) => {
        this.peers.unregister(conn, params.sessionId);
        return {};
      },
      // Traspaso al daemon (M10): solo de la sesión que aloja esa conexión, con su época.
      'host.handoffBegin': (params) => this.peers.beginHandoff(conn, params),
      'host.handoffChunk': (params) => {
        this.peers.addChunk(conn, params);
        return {};
      },
      'host.handoffCommit': (params) => this.commitHandoff(conn, params),
      'host.handoffAbort': (params) => {
        this.peers.abortOwnHandoff(conn, params);
        return {};
      },
    };
    return this.withOperationIds(conn, handlers);
  }

  /**
   * La memoria de decisiones que miran `memory.*`: la del proyecto de `cwd`
   * (la del agente de código) o, sin `cwd`, la de un agente embebido: el
   * `companion` (M17, su carpeta) o, por defecto, el asistente. Nunca la que
   * resultaría del directorio del proceso del daemon.
   */
  /**
   * El directorio de proyecto de una petición `memory.*`: el `cwd` dado o, con
   * `sessionId` (modo código), el de esa sesión; `undefined` si es la memoria
   * de un agente embebido.
   */
  private memoryCwd(params: { cwd?: string; sessionId?: string }): string | undefined {
    if (params.cwd !== undefined) return params.cwd;
    return params.sessionId !== undefined ? this.projectCwdOf(params.sessionId) : undefined;
  }

  /**
   * Una sesión del daemon ya montada, para una lectura que no debe montarla.
   *
   * @throws ProtocolError `UNAVAILABLE` (`peer-hosted`, `not-loaded`), `NOT_FOUND`.
   */
  private mounted(sessionId: string, what: string): HostedSession {
    if (this.peers.has(sessionId)) throw peerHostedOnly(what);
    const live = this.sessions.get(sessionId);
    if (live) return live;
    if (!this.dormant.has(sessionId)) throw new ProtocolError('NOT_FOUND', 'Session not found.');
    throw new ProtocolError('UNAVAILABLE', 'The session is saved but not loaded yet.', {
      reason: 'not-loaded',
    });
  }

  private memoryConfigFor(cwd: string | undefined, agent?: ProtocolMemoryAgent): StratumConfig {
    if (cwd) return this.configFor(cwd);
    if (agent === 'companion') return buildCompanionConfig(this.opts.config, this.companionDir);
    return buildAssistantConfig(
      this.opts.config,
      this.opts.assistantData?.dir ?? assistantDataDir(),
    );
  }

  /**
   * El fichero de traza de una sesión del daemon, montada o guardada sin montar
   * (con la config de su directorio, sin montarla). La de una sesión par la
   * escribe su proceso: no es del daemon.
   *
   * @throws ProtocolError `NOT_FOUND`, `UNAVAILABLE` (`peer-hosted`, config).
   */
  private traceFileOf(sessionId: string): string {
    if (this.peers.has(sessionId)) throw peerHostedOnly('Its trace');
    const live = this.sessions.get(sessionId);
    const recorded = live?.host.trace?.file;
    if (recorded) return recorded;
    const cwd = live?.session().cwd ?? this.dormant.get(sessionId)?.archived.meta.cwd;
    const file = cwd !== undefined ? traceFilePath(this.configFor(cwd), sessionId) : null;
    if (!file) throw new ProtocolError('NOT_FOUND', 'Session not found.');
    return file;
  }

  /**
   * Modo código — el directorio de proyecto de una sesión, para `git.*`:
   * montada, guardada sin montar o par (el daemon solo lee su disco, no la
   * monta). La de un agente embebido no es de un proyecto.
   *
   * @throws ProtocolError `NOT_FOUND`, `UNAVAILABLE` (`embedded-agent`).
   */
  private projectCwdOf(sessionId: string): string {
    const live = this.sessions.get(sessionId);
    const dormant = this.dormant.get(sessionId);
    const peer = this.peers.snapshotOf(sessionId)?.session;
    let found: { cwd: string; embedded: boolean } | null = null;
    if (live) {
      found = {
        cwd: live.session().cwd,
        embedded: embeddedAgentName(live.host.agent.promptPreset) !== null,
      };
    } else if (dormant) {
      found = {
        cwd: dormant.archived.meta.cwd,
        embedded: embeddedPresetOf(dormant.archived.meta.agent) !== null,
      };
    } else if (peer) {
      found = { cwd: peer.cwd, embedded: embeddedPresetOf(peer.agent) !== null };
    }
    if (!found) throw new ProtocolError('NOT_FOUND', 'Session not found.');
    if (found.embedded) {
      throw new ProtocolError(
        'UNAVAILABLE',
        'An embedded agent (assistant, companion) does not work on a project.',
        { reason: 'embedded-agent' },
      );
    }
    return found.cwd;
  }

  /** M19 fase 5 — sobre qué memoria y conversaciones actúa una petición de dreaming. */
  private dreamTarget(cwd: string | undefined, agent?: ProtocolMemoryAgent): DreamTarget {
    const memory = this.memoryConfigFor(cwd, agent);
    return {
      memory,
      base: this.opts.config,
      taxonomy: cwd !== undefined ? 'code' : 'sections',
      scope:
        cwd !== undefined
          ? { cwd: findWorktreeRoot(cwd).worktree }
          : { agent: agent ?? 'assistant' },
    };
  }

  private configFor(cwd: string | undefined): StratumConfig {
    if (!cwd) return this.opts.config;
    try {
      return loadConfig(cwd);
    } catch {
      throw new ProtocolError('UNAVAILABLE', 'Cannot load the configuration of that directory.');
    }
  }

  /**
   * M16 — `propose_routine` del `companion`: crea, con `origin: 'agent'`, la
   * rutina que una persona ya aprobó. Sin planificador, la tool no existe.
   * `HostedSession` solo se lo da a la sesión principal, nunca a la de una rutina.
   */
  private routineProposals(): { routineProposals?: RoutineProposals } {
    const routines = this.routines;
    if (!routines) return {};
    return {
      routineProposals: {
        create: (proposal) => {
          const status = routines.add({ ...proposal, origin: 'agent' });
          return {
            id: status.routine.id,
            name: status.routine.name,
            nextFireAt: status.nextFireAt,
          };
        },
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Recordatorios (M21)
  // ---------------------------------------------------------------------------

  /**
   * M21 — `set_reminder` / `list_reminders` / `cancel_reminder` del
   * `companion`: las tres tools solo existen con planificador, y solo en su
   * sesión principal (`HostedSession` nunca se las da a la de una rutina).
   * Crear o cancelar rearma el planificador.
   */
  private reminderBook(): { reminders?: ReminderBook } {
    const reminders = this.reminders;
    if (!reminders) return {};
    return {
      reminders: {
        now: () => this.now(),
        readOnly: () => reminders.readOnly,
        // El `now` entra por parámetro: la antelación se valida una sola vez,
        // con el mismo instante que se usó para resolver la hora.
        add: (input, now) => reminders.add(input, now),
        list: (now) => reminders.list(now),
        cancel: (id, now) => reminders.cancel(id, now),
      },
    };
  }

  /**
   * M21 — el aviso a su hora: `reminder.due` en la sesión principal del
   * `companion`. Un aviso no se pierde, así que **abre** esa sesión si no existe
   * (lo mismo que `sessions.open`) o despierta la guardada. Si no se puede
   * publicar, **lanza**: el planificador lo deja pendiente y lo reintenta.
   */
  private async deliverReminder(reminder: ProtocolReminder): Promise<void> {
    // Un aviso no se pierde: si no hay sesión del `companion`, se abre (lo mismo
    // que `sessions.open { agent: 'companion' }`); si está guardada, se despierta.
    // Si no se puede publicar, esto lanza y el planificador lo reintenta.
    const session = await this.openCompanion({ agent: COMPANION_AGENT });
    session.reminderDue(reminder);
    log.info('reminder delivered', { reminderId: reminder.id, sessionId: session.sessionId });
  }

  /** M21 — el aviso ya publicado, también a los chats emparejados (M18). */
  private reminderDelivered(reminder: ProtocolReminder): void {
    try {
      this.channels?.reminderDue(reminder);
    } catch (err) {
      // Un canal caído no es un fallo del aviso: ya está publicado y marcado.
      log.warn('reminder notice not sent to the channels', {
        reminderId: reminder.id,
        err,
      });
    }
  }

  /**
   * M22 — un vigilante saltó: `watch.notice` en la sesión principal del
   * `companion` (se abre o se despierta, como `sessions.open`) y, después,
   * también a los chats emparejados. Un canal caído no impide el aviso, y un
   * fallo al publicarlo en la sesión **sí lanza**, para que el planificador lo
   * registre (el aviso ya no se repite: el estado ya cambió).
   */
  private async deliverWatchNotice(notice: ProtocolWatchNotice): Promise<void> {
    let failure: unknown;
    try {
      const session = await this.openCompanion({ agent: COMPANION_AGENT });
      session.watchNotice(notice);
      log.info('watch notice delivered', {
        watchId: notice.watchId,
        kind: notice.kind,
        sessionId: session.sessionId,
      });
    } catch (err) {
      failure = err;
      // Ni el nombre ni el texto del aviso: son de la persona.
      log.warn('watch notice not published in the companion session', {
        watchId: notice.watchId,
        kind: notice.kind,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      this.channels?.watchNotice(notice);
    } catch (err) {
      // Un canal caído no es un fallo del aviso.
      log.warn('watch notice not sent to the channels', {
        watchId: notice.watchId,
        kind: notice.kind,
        err,
      });
    }
    if (failure) throw failure;
  }

  /**
   * M23 — un aviso de degradación: `health.notice` en la sesión principal del
   * `companion` (se abre o se despierta, como un aviso de vigilante) y en los
   * chats emparejados. Si no se publica en la sesión, **lanza**: el monitor no
   * lo marca como avisado y lo reintenta en la pasada siguiente.
   */
  private async deliverHealthNotice(notice: ProtocolHealthNotice): Promise<void> {
    const session = await this.openCompanion({ agent: COMPANION_AGENT });
    session.healthNotice(notice);
    log.info('health notice delivered', {
      cause: notice.cause,
      kind: notice.kind,
      sessionId: session.sessionId,
    });
    try {
      this.channels?.healthNotice(notice);
    } catch (err) {
      // Un canal caído no es un fallo del aviso.
      log.warn('health notice not sent to the channels', { cause: notice.cause, err });
    }
  }

  /** M23 — los conectores activos que declaran comprobación de acceso. */
  private healthConnectors(): HealthConnector[] {
    const out: HealthConnector[] = [];
    for (const id of enabledConnectorIds(connectorsFile(this.companionDir))) {
      const manifest = this.connectorCatalog.get(id)?.manifest;
      const tool = manifest ? accessCheckOf(manifest) : null;
      if (manifest && tool) out.push({ id, name: manifest.name, tool });
    }
    return out;
  }

  /** M20 — el catálogo de conectores (el del paquete, salvo en tests). */
  private get connectorCatalog(): ConnectorCatalog {
    return this.opts.connectorCatalog ?? bundledCatalog();
  }

  /** M23 — `doctor.run`. Solo lee: nada de aquí arranca, monta ni cambia. */
  private doctorReport(clientVersion: string | null): Promise<ProtocolDoctorReport> {
    const companionId = this.companionSessionId();
    const mounted = companionId ? this.sessions.get(companionId)?.session() : undefined;
    const meta = companionId ? this.dormant.get(companionId)?.archived.meta : undefined;
    const model = mounted ?? meta;
    const stores: DoctorStoreFacts[] = [];
    if (this.routines) stores.push({ name: 'routines.json', readOnly: this.routines.readOnly });
    if (this.reminders) stores.push({ name: 'reminders.json', readOnly: this.reminders.readOnly });
    if (this.watches) stores.push({ name: 'watches.json', readOnly: this.watches.readOnly });
    const active = this.watches?.list().filter((w) => w.status === 'active') ?? [];
    return daemonDoctorReport({
      version: this.opts.version,
      pid: process.pid,
      clientVersion,
      config: this.opts.config,
      box: this.box,
      boxAutostart: this.boxAutostart.state(),
      catalog: this.connectorCatalog,
      companionDir: this.companionDir,
      secretsDir: this.daemonDir,
      channels: () => (this.channels ? this.channels.status() : null),
      companionModel: model ? { provider: model.provider, model: model.model } : null,
      stores,
      ...(this.health ? { access: this.health.accessResults() } : {}),
      ...(this.voiceNotes ? { voice: () => this.voiceNotes!.health() } : {}),
      watches: this.watches
        ? {
            active: active.length,
            suspended: active.filter((w) => w.state.suspendedNotified).length,
            failing: active.filter((w) => !w.state.suspendedNotified && w.state.failingNotified)
              .length,
          }
        : null,
      loginAutostart:
        this.opts.loginAutostart ??
        (async () => {
          const s = await autostartStatus(defaultAutostartDeps());
          return { enabled: s.enabled, detail: s.method };
        }),
      now: this.now(),
    });
  }

  /** M20 — `connectors.list`. */
  private async connectorsList(): Promise<ProtocolConnectorsList> {
    const state = readConnectorsFile(connectorsFile(this.companionDir));
    const enabled = new Map(state.state === 'ok' ? state.enabled.map((e) => [e.id, e]) : []);
    // Solo se mira qué nombres hay: ningún valor sale de aquí.
    const secrets = readConnectorSecrets(this.daemonDir);
    return {
      connectors: this.connectorCatalog.entries.map((e) =>
        toProtocolConnector(e.manifest, enabled.get(e.manifest.id), secrets),
      ),
      box: toProtocolConnectorsBox(await this.box.connectorsStatus()),
      readOnly: state.state !== 'ok' && state.state !== 'absent',
    };
  }

  /** M20 — activa o desactiva un conector del catálogo en `connectors.json`. */
  private changeConnector(
    id: string,
    enable: boolean,
  ): { connector: ProtocolConnector; changed: boolean } {
    const entry = this.connectorCatalog.get(id);
    if (!entry) {
      throw new ProtocolError('NOT_FOUND', `There is no connector "${id}" in this Stratum.`);
    }
    const file = connectorsFile(this.companionDir);
    let changed: boolean;
    try {
      changed = enable
        ? enableConnector(file, id, new Date(this.now()))
        : disableConnector(file, id);
    } catch (err) {
      if (err instanceof ConnectorsStoreError) {
        throw new ProtocolError('UNAVAILABLE', err.message, { reason: 'read-only' });
      }
      throw err;
    }
    const state = readConnectorsFile(file);
    const current = state.state === 'ok' ? state.enabled.find((e) => e.id === id) : undefined;
    return {
      connector: toProtocolConnector(entry.manifest, current, readConnectorSecrets(this.daemonDir)),
      changed,
    };
  }

  private routinesOrThrow(): RoutineScheduler {
    if (!this.routines) {
      throw new ProtocolError('UNAVAILABLE', 'Routines are disabled in this daemon.', {
        reason: 'routines-disabled',
      });
    }
    return this.routines;
  }

  /** M21 — el planificador de recordatorios, o `UNAVAILABLE` si corre sin él. */
  private remindersOrThrow(): ReminderScheduler {
    if (!this.reminders) {
      throw new ProtocolError('UNAVAILABLE', 'Reminders are disabled in this daemon.', {
        reason: 'reminders-disabled',
      });
    }
    return this.reminders;
  }

  /** M22 — el planificador de vigilantes, o `UNAVAILABLE` si corre sin él. */
  private watchesOrThrow(): WatchScheduler {
    if (!this.watches) {
      throw new ProtocolError('UNAVAILABLE', 'Watches are disabled in this daemon.', {
        reason: 'watches-disabled',
      });
    }
    return this.watches;
  }

  /** M22 — valida un vigilante contra el catálogo (y sus rutinas), sin conectar. */
  private defineWatch(request: WatchRequest): ReturnType<typeof defineWatch> {
    return defineWatch(request, this.connectorCatalog, {
      get: (id) => this.routineNamed(id),
    });
  }

  /** M22 fase 4 — una rutina por id (para validar y enseñar un vigilante). */
  private routineNamed(id: string): { name: string; enabled: boolean } | undefined {
    const status = this.routines?.get(id);
    return status ? { name: status.routine.name, enabled: status.routine.enabled } : undefined;
  }

  /**
   * M22 fase 4 — un vigilante saltó y lanza su rutina: con sus reglas (su
   * sesión, sin solapes, lo pendiente caduca a `deny`) y el aviso como contexto
   * no confiable. Quitada o deshabilitada, no se lanza.
   */
  private async launchWatchRoutine(routineId: string, trigger: WatchTrigger): Promise<void> {
    if (!this.routines) throw new Error('routines are disabled in this daemon');
    const fire = await this.routines.runFromWatch(routineId, trigger);
    if (!fire) {
      log.warn('watch routine not launched: removed or disabled', { routineId });
      return;
    }
    log.info('watch routine fired', { routineId, outcome: fire.outcome });
  }

  /** M22 — las comprobaciones del catálogo, con si su conector está activo. */
  private watchChecks(): ReturnType<typeof toProtocolWatchChecks> {
    const state = readConnectorsFile(connectorsFile(this.companionDir));
    const enabled = new Set(state.state === 'ok' ? state.enabled.map((e) => e.id) : []);
    return toProtocolWatchChecks(
      this.connectorCatalog.entries.map((e) => e.manifest),
      enabled,
    );
  }

  /**
   * M22 — `propose_watch` del `companion`: crea, con `origin: 'agent'`, el
   * vigilante que una persona ya aprobó. Sin planificador, la tool no existe.
   * `HostedSession` solo se lo da a la sesión principal.
   */
  private watchProposals(): { watchProposals?: WatchProposals } {
    const watches = this.watches;
    if (!watches) return {};
    return {
      watchProposals: {
        define: (request) => this.defineWatch({ ...request, origin: 'agent' }),
        routine: (id) => this.routineNamed(id),
        blocked: () => {
          if (watches.readOnly) return 'the watches file cannot be modified.';
          if (watches.list().length >= WATCH_LIMITS.watches) {
            return `there are already ${WATCH_LIMITS.watches} watches; the user has to remove one first.`;
          }
          return null;
        },
        create: (definition) => {
          const watch = watches.add(definition);
          log.info('watch added', {
            watchId: watch.id,
            connector: watch.connector,
            origin: 'agent',
          });
          return { id: watch.id, name: watch.name };
        },
      },
    };
  }

  /** M18 — lo que una tarjeta de Telegram enseña de una sesión (como Dot). */
  private sessionLabel(sessionId: string): SessionLabel | null {
    const s = this.registry.session(sessionId);
    if (!s) return null;
    const routine = s.routineId ? this.routines?.get(s.routineId)?.routine.name : undefined;
    return {
      ...(s.title ? { title: s.title } : {}),
      ...(s.agent ? { agent: s.agent } : {}),
      ...(s.origin ? { origin: s.origin } : {}),
      ...(s.cwd ? { cwd: s.cwd } : {}),
      ...(routine ? { routine } : {}),
    };
  }

  /** Los canales externos, o `UNAVAILABLE` si el daemon corre sin ellos. */
  private channelsOrThrow(): ChannelHost {
    if (!this.channels) {
      throw new ProtocolError('UNAVAILABLE', 'External channels are disabled in this daemon.', {
        reason: 'channels-disabled',
      });
    }
    return this.channels;
  }

  /** M25 fase 4 - las subidas de push-to-talk, o `UNAVAILABLE` sin voz. */
  private voiceUploadsOrThrow(): VoiceUploads {
    if (!this.voiceUploads) {
      throw new ProtocolError('UNAVAILABLE', 'Voice is disabled in the configuration.', {
        reason: 'voice-disabled',
      });
    }
    return this.voiceUploads;
  }

  /** M25 fase 4 - la sección `voice` de la config **global**, releída en cada `begin`. */
  private voiceConfig(): VoiceConfig {
    return (this.opts.voiceConfig ?? (() => loadConfig(this.opts.home ?? homedir()).voice))();
  }

  /**
   * Un fallo de `voice.end`, traducido al protocolo. El detalle de lo que no es
   * del protocolo va **solo al log**: al cliente no se le cuenta nada del worker.
   */
  private voiceEndFailure(err: unknown, connectionId: number): unknown {
    if (err instanceof ProtocolError) return err;
    if (err instanceof VoiceNotesDisabledError) {
      return new ProtocolError('UNAVAILABLE', 'Voice is disabled in the configuration.', {
        reason: 'voice-disabled',
      });
    }
    if (err instanceof VoiceQueueFullError) {
      return new ProtocolError('UNAVAILABLE', 'The transcriber is busy with other recordings.', {
        reason: 'voice-busy',
      });
    }
    if (err instanceof VoiceModelUnavailableError) {
      return new ProtocolError(
        'UNAVAILABLE',
        'The speech model is not downloaded. Run "stratum voice download".',
        { reason: 'voice-model-missing' },
      );
    }
    if (err instanceof VoiceNotesClosedError) {
      return new ProtocolError('UNAVAILABLE', 'The daemon is shutting down.', {
        reason: 'voice-closed',
      });
    }
    log.warn('voice.end failed', { connectionId, err });
    return new ProtocolError('UNAVAILABLE', 'The recording could not be transcribed.', {
      reason: 'voice-failed',
    });
  }

  /**
   * `operationId`: toda petición que cambia estado y lo trae pasa por la caché
   * de operaciones, en un único sitio. Los handlers no saben de él.
   */
  private withOperationIds(conn: ClientConnection, handlers: RequestHandlers): RequestHandlers {
    const out: Record<string, unknown> = {};
    for (const [method, handler] of Object.entries(handlers)) {
      const fn = handler as (params: unknown) => unknown;
      if (!METHODS[method as MethodName].mutating) {
        out[method] = fn;
        continue;
      }
      out[method] = (params: unknown) => {
        const operationId = (params as { operationId?: string }).operationId;
        if (!operationId) return fn(params);
        const client = conn.client ? `${conn.client.kind}:${conn.client.name}` : `#${conn.id}`;
        return this.operations.run({ client, operationId, method, params }, async () => fn(params));
      };
    }
    return out as RequestHandlers;
  }
}
