import type { Capability, ClientKind, Role } from './roles.js';
import type {
  ProtocolAgent,
  ProtocolSkill,
  ProtocolApproval,
  ProtocolApprovalDecision,
  ProtocolApprovalGrant,
  ProtocolBoxStatus,
  ProtocolBoxScreen,
  ProtocolBrowserAction,
  ProtocolBrowserScreen,
  ProtocolBrowserStatus,
  ProtocolChangesSummary,
  ProtocolFileDiff,
  ProtocolSessionInspection,
  ProtocolUndoableTurn,
  ProtocolMemoryDocument,
  ProtocolSharedImage,
  ProtocolVoiceTranscript,
  ProtocolReminder,
  ProtocolWatch,
  ProtocolWatchArgs,
  ProtocolWatchCheck,
  ProtocolWatchCondition,
  ProtocolRoutine,
  ProtocolRoutineFire,
  ProtocolRoutineLimits,
  ProtocolChannelsStatus,
  ProtocolDoctorReport,
  ProtocolTelegramPaired,
  ProtocolConnector,
  ProtocolConnectorsList,
  Timestamp,
  ProtocolContextReport,
  ProtocolDecision,
  ProtocolGrantMinutes,
  ProtocolHistoryPage,
  ProtocolJob,
  ProtocolMemoryAgent,
  ProtocolMemorySection,
  ProtocolDreamResult,
  ProtocolProposal,
  ProtocolMemoryChange,
  ProtocolMemoryStatus,
  ProtocolModel,
  ProtocolPlan,
  ProtocolPlanRequest,
  ProtocolQuestionAnswer,
  ProtocolQuestionRequest,
  ProtocolResolver,
  ProtocolRun,
  ProtocolServerInfo,
  ProtocolServerStatus,
  ProtocolSession,
  ProtocolSessionMemory,
} from './model.js';
import type { ProtocolEvent, ProtocolOverviewSnapshot, ProtocolSessionSnapshot } from './events.js';
import type { HANDOFF_FORMAT } from './handoff.js';

/**
 * Métodos del protocolo: nombre, parámetros, resultado, capacidad que exigen y
 * si cambian algo. Esta es la única definición; los schemas (`schemas.ts`)
 * validan los mismos nombres y un test comprueba que no falta ninguno.
 */

/** Sin parámetros / sin resultado: un objeto vacío, para poder añadir campos después. */
export type Empty = Record<string, never>;

/**
 * Campo común de las peticiones que cambian algo. Reservado: identifica la
 * operación para que el servidor pueda reconocer un reenvío deliberado. En la
 * v1 el servidor puede ignorarlo; el cliente **nunca** reenvía por su cuenta
 * (ver `mutating`).
 */
export interface Mutation {
  operationId?: string;
}

// --- core -------------------------------------------------------------------

export interface HelloParams {
  /** Versión del protocolo que habla el cliente. */
  protocol: number;
  token: string;
  client: { kind: ClientKind; name: string; version: string };
  /** Roles que pide. El servidor contesta con las capacidades que concede. */
  roles: Role[];
  /** Extensiones opcionales que el cliente entiende. */
  features?: string[];
  /**
   * **De solo entrada.** Lo que acredita a quien pide el rol `approver`: una
   * clave que la persona teclea, que el servidor comprueba contra lo que tenga
   * configurado y que no guarda. El token del canal **no** basta para obtener
   * la capacidad `approve`. No se devuelve en ningún resultado, evento ni
   * error, y no se registra.
   */
  approverKey?: string;
}

/** Paneles y comandos interactivos de los plugins de la sesión de código. */
export const FEATURE_SESSION_EXTENSIONS = 'session-extensions';

/**
 * Extensión que el servidor anuncia en `core.hello.features` cuando tiene
 * configurada una forma de acreditar aprobadores: solo entonces una solicitud
 * pendiente puede resolverse desde otro cliente.
 */
export const FEATURE_REMOTE_APPROVALS = 'remote-approvals';

/**
 * M17 — el servidor entiende `approvals.resolve` con `grant` y `grants.revoke`.
 * Un cliente no ofrece concesiones a un servidor que no lo anuncia.
 */
export const FEATURE_APPROVAL_GRANTS = 'approval-grants';

/** M17 — pedir, al aprobar, una concesión temporal para esa tool y target. */
export interface ProtocolGrantRequest {
  minutes: ProtocolGrantMinutes;
}

export interface HelloResult {
  protocol: number;
  server: ProtocolServerInfo;
  /** Identifica esta conexión en `resolvedBy` y en los logs. */
  connectionId: number;
  /** Capacidades concedidas: puede ser un subconjunto de lo pedido. */
  capabilities: Capability[];
  /** Extensiones opcionales que el servidor ofrece. */
  features: string[];
}

// --- sesiones ---------------------------------------------------------------

export interface SessionsListParams {
  /** `true`: solo vivas; `false`: solo guardadas; ausente: todas. */
  live?: boolean;
  limit?: number;
}

export interface SessionsOpenParams extends Mutation {
  /**
   * Directorio de la sesión: absoluto, existente y accesible para el servidor,
   * que es quien lo comprueba. Ausente: el directorio por defecto del servidor
   * (el *home* de su usuario).
   */
  cwd?: string;
  /**
   * **Reservado y de solo entrada.** Variables de entorno para la sesión. No
   * forma parte de `ProtocolSession`, no se devuelve en ningún resultado,
   * snapshot, evento ni error, y no se registra. La v1 no lo usa.
   */
  env?: Record<string, string>;
  /** Reanudar esta sesión guardada en lugar de crear una. */
  resume?: string;
  /**
   * Perfil de agente principal. Ausente: ninguno (`general`). `assistant` (M12)
   * y `companion` (M14) son agentes embebidos: el segundo no admite `cwd` y, si
   * ya existe su sesión, se devuelve esa (§22 de `docs/protocol.md`).
   */
  agent?: string;
  /**
   * Solo con `agent: 'companion'`: empezar una conversación **nueva** del
   * asistente. La actual (que debe estar en reposo) se compacta entera a su
   * memoria de sesión y se archiva; la nueva hereda esa memoria (§22.1 de
   * `docs/protocol.md`). Sin conversación actual, es como no pasarlo.
   */
  fresh?: boolean;
  /** Ausentes: los de la configuración que aplique a `cwd`. */
  provider?: string;
  model?: string;
  readOnly?: boolean;
  sessionProfile?: string;
}

export interface SessionsOpenResult {
  session: ProtocolSession;
  /**
   * Con `fresh`: la conversación que se archivó y si su memoria pasó a la nueva
   * (`false` si la sesión no tenía memoria de sesión o no había nada que pasar).
   */
  archived?: { sessionId: string; memoryCarried: boolean };
}

/**
 * Cómo quedó un `sessions.detach`. `detached`: este traspaso la ha pasado al
 * daemon. `already-daemon`: ya la alojaba el daemon (no ha cambiado nada).
 */
export type DetachStatus = 'detached' | 'already-daemon';

/** Topes de `sessions.revert`: turnos de una vez y rutas por lista. */
export const REVERT_LIMITS = { turns: 100, paths: 200 } as const;

export interface SessionsRevertParams extends Mutation {
  sessionId: string;
  /** Cuántos de los últimos turnos con cambios se deshacen. Por defecto 1. */
  turns?: number;
  /** Solo calcular qué se haría: no toca nada. */
  dryRun?: boolean;
  /** Deshacer aunque haya rutas cambiadas después del último turno (se pisan). */
  force?: boolean;
}

/**
 * Qué haría (o hizo) deshacer esos turnos. Las listas son rutas relativas a la
 * raíz del proyecto, recortadas a `REVERT_LIMITS.paths` (`truncated`).
 */
export interface ProtocolRevertPlan {
  turns: number[];
  /** Existían antes del turno más antiguo: se restauran. */
  restore: string[];
  /** No existían: se borran. */
  remove: string[];
  /** Cambiadas después del último turno: deshacer las pisaría. */
  conflicts: string[];
  /** Tocadas por esos turnos pero sin copia (demasiado grandes): no se deshacen. */
  skipped: string[];
  truncated: boolean;
}

/**
 * Cómo quedó un `sessions.revert`. `planned`: era `dryRun`. `reverted`: hecho.
 * `conflicts`: no se tocó nada (falta `force`). `nothing`: no hay turnos que
 * deshacer (o la sesión no guarda copias). `failed`: falló a medias; `plan`
 * dice lo que sí se llegó a deshacer.
 */
export type RevertStatus = 'planned' | 'reverted' | 'conflicts' | 'nothing' | 'failed';

// --- runs -------------------------------------------------------------------

export interface RunsStartParams extends Mutation {
  sessionId: string;
  input: string;
  mode?: 'normal' | 'plan';
  /**
   * Imágenes adjuntas, como rutas (absolutas o relativas al `cwd` de la
   * sesión). Solo se leen del `cwd` de la sesión o de `~/.stratum/images`; una
   * que no vale rechaza el run con `INVALID_PARAMS`. Van al modelo solo si
   * tiene visión declarada, y no sobreviven a un reinicio del anfitrión.
   */
  images?: string[];
}

/** Cómo quedó un mensaje de steering. Solo `accepted` lo encola. */
export type SteerStatus = 'accepted' | 'not-accepting' | 'empty' | 'too-large';

/**
 * Cómo quedó una cancelación. `not-running`: no había turno en curso (ya había
 * terminado). Un `runId` que no es el vigente es `STALE_STATE`, y un anfitrión
 * par sin conexión, `UNAVAILABLE` con `reason: 'host-unavailable'`.
 */
export type CancelStatus = 'cancelled' | 'not-running';

/**
 * Cómo quedó una petición de pausa. La pausa es cooperativa: `requested` quiere
 * decir que el run dejará de empezar trabajo en su siguiente punto seguro, no
 * que ya esté parado — eso lo dice `run.status: 'paused'`, que publica su
 * anfitrión. Pedirla otra vez no es un error (`already-requested`,
 * `already-paused`). `not-running`: no hay run que pausar.
 */
export type PauseStatus = 'requested' | 'already-requested' | 'already-paused' | 'not-running';

/**
 * Cómo quedó una reanudación. `resumed`: estaba en pausa (o con la pausa
 * pedida, que se retira) y continúa, el mismo run. `not-paused`: hay un run,
 * pero no estaba en pausa. `not-running`: no hay run.
 */
export type ResumeStatus = 'resumed' | 'not-paused' | 'not-running';

// --- suscripciones ----------------------------------------------------------

export type SubscriptionScope =
  /** Qué sesiones hay y qué esperan: eventos de `OVERVIEW_EVENT_TYPES`. */
  | { kind: 'overview' }
  /** Todo lo de una sesión, incluidos los eventos volátiles. */
  | { kind: 'session'; sessionId: string; sinceSeq?: number; volatile?: boolean };

export interface EventsSubscribeResult {
  subscriptionId: string;
  /**
   * `replay`: los eventos de estado posteriores a `sinceSeq` llegan a
   * continuación. `snapshot`: el hueco no se puede cubrir (o no se pidió
   * `sinceSeq`) y llega primero una foto, que sustituye el estado del cliente.
   */
  mode: 'replay' | 'snapshot';
}

// --- anfitrión par ----------------------------------------------------------

export interface HostRegisterParams extends Mutation {
  /** Foto de la sesión: es la autoridad, y sustituye lo que el servidor tuviera de ella. */
  snapshot: ProtocolSessionSnapshot;
  /**
   * Pid del proceso que aloja la sesión. Solo sirve para que el servidor, si
   * pierde la conexión, distinga un anfitrión muerto de uno que puede volver.
   */
  pid?: number;
  /**
   * Para reclamar una sesión que el servidor ya conoce y quedó sin anfitrión:
   * el `claim` que devolvió su primer registro. Sin él, o con otro, no se puede.
   */
  claim?: string;
}

export interface HostRegisterResult {
  claim: string;
  /**
   * Época de propiedad que el servidor da a este anfitrión para esta sesión.
   * Va en cada `host.publish`: tras un traspaso la sesión tiene otra y lo que
   * publique con esta se rechaza (`STALE_STATE`, `stale-epoch`).
   */
  epoch: number;
}

export interface HostPublishParams {
  sessionId: string;
  /** La época que devolvió `host.register`. */
  epoch: number;
  /**
   * Foto autoritativa: sustituye el estado que el servidor tuviera. El
   * anfitrión la envía cuando perdió eventos (su cola se llenó). Los eventos
   * del mismo lote son posteriores a ella.
   */
  snapshot?: ProtocolSessionSnapshot;
  /** Lote en orden. Los de estado, con `seq` consecutivo por sesión. */
  events: ProtocolEvent[];
}

export interface HostResolveApprovalParams {
  sessionId: string;
  approvalId: string;
  decision: ProtocolApprovalDecision;
  /** Frase tecleada, si la solicitud lleva `confirmPhrase`. El anfitrión la comprueba. */
  phrase?: string;
  /** M17 — solo con `decision: 'approve'` y una solicitud `grantable`. */
  grant?: ProtocolGrantRequest;
  by: ProtocolResolver;
}

/**
 * Empieza a traspasar al servidor una sesión que aloja esta conexión (M10). El
 * anfitrión ya ha dejado de empezar trabajo nuevo y ha publicado todo hasta
 * `seq`; el contexto llega después en `chunks` trozos (`host.handoffChunk`).
 */
export interface HostHandoffBeginParams extends Mutation {
  sessionId: string;
  epoch: number;
  /** Último `seq` publicado: el servidor tiene que estar exactamente ahí. */
  seq: number;
  format: typeof HANDOFF_FORMAT;
  chunks: number;
  /** Longitud total del contexto serializado. */
  chars: number;
}

/** Una entrada de la tabla de métodos, como tipo. */
interface Spec<P, R> {
  params: P;
  result: R;
}

export interface ProtocolMethods {
  'core.hello': Spec<HelloParams, HelloResult>;
  'core.status': Spec<Empty, ProtocolServerStatus>;
  'core.shutdown': Spec<Mutation & { force?: boolean }, Empty>;

  'agents.list': Spec<{ cwd?: string }, { agents: ProtocolAgent[] }>;
  /**
   * Skills que vería una sesión nueva de ese agente: las de serie, de usuario
   * y del proyecto de `cwd` (obligatorio) para uno de código; solo las de
   * serie que declaran `assistant` para el asistente (sin `cwd`).
   */
  'skills.list': Spec<{ cwd?: string; agent?: string }, { skills: ProtocolSkill[] }>;
  'models.list': Spec<{ provider?: string }, { models: ProtocolModel[]; error?: string }>;

  'sessions.list': Spec<SessionsListParams, { sessions: ProtocolSession[] }>;
  'sessions.get': Spec<{ sessionId: string }, { snapshot: ProtocolSessionSnapshot }>;
  /** M11 — conversación guardada, de lo más reciente hacia atrás (`before`: el id del primero que ya se tiene). */
  'sessions.history': Spec<
    { sessionId: string; before?: string; limit?: number },
    ProtocolHistoryPage
  >;
  /** M11 — contexto activo por capas, conversación guardada y memoria de sesión (recuentos). */
  'sessions.context': Spec<{ sessionId: string }, { report: ProtocolContextReport }>;
  /** M11 — la memoria de sesión, con su procedencia. */
  'sessions.memory': Spec<{ sessionId: string }, { memory: ProtocolSessionMemory }>;
  'sessions.open': Spec<SessionsOpenParams, SessionsOpenResult>;
  'sessions.close': Spec<Mutation & { sessionId: string }, Empty>;
  /** `provider`: otro alias de la config para la sesión; sin él, el modelo es del provider actual. */
  'sessions.setModel': Spec<
    Mutation & { sessionId: string; model: string; provider?: string },
    { session: ProtocolSession }
  >;
  'sessions.setAgent': Spec<
    Mutation & { sessionId: string; agent: string | null },
    { session: ProtocolSession }
  >;
  'sessions.setReadOnly': Spec<
    Mutation & { sessionId: string; readOnly: boolean },
    { session: ProtocolSession }
  >;
  /**
   * Modo código — el perfil de sesión (`code`, `infra`, `full`, `auto` o uno de
   * la config) de una sesión parada: qué tools ve el modelo desde el próximo
   * turno. No cambia ninguna guarda ni confirmación. Un nombre que no existe o
   * una sesión de un agente embebido: `INVALID_PARAMS`.
   */
  'sessions.setProfile': Spec<
    Mutation & { sessionId: string; profile: string },
    { session: ProtocolSession }
  >;
  /** PL5.5. Diálogo privado de la conexión que lo inició, ajeno a las aprobaciones. */
  'sessions.extensions': Spec<
    { sessionId: string; action: import('./extensions.js').ExtensionAction },
    import('./extensions.js').ExtensionView
  >;
  /**
   * Modo código — cómo está montada una sesión viva del daemon: perfil de
   * sesión, tools que se ofrecen, servers MCP, plugins y entornos. Solo lee y
   * nunca monta nada: una sesión guardada sin montar es `UNAVAILABLE`
   * (`not-loaded`); una par, `UNAVAILABLE` (`peer-hosted`).
   */
  'sessions.inspect': Spec<{ sessionId: string }, { inspection: ProtocolSessionInspection }>;
  /**
   * Modo código — pregunta lateral (`/btw`): el modelo de la sesión contesta
   * sobre la conversación **sin tools**, y ni la pregunta ni la respuesta entran
   * en el historial, la memoria ni el uso de la sesión. Vale con un turno en
   * curso. Una a la vez por sesión (`BUSY`); si el modelo falla, `UNAVAILABLE`
   * (`provider-failed`). La respuesta llega entera, redactada y recortada a
   * `ASK_LIMITS.answerChars`.
   */
  'sessions.ask': Spec<
    Mutation & { sessionId: string; question: string },
    { answer: string; truncated: boolean }
  >;
  /**
   * Modo código — los turnos con cambios que se pueden deshacer, el más
   * reciente primero (`/rewind`). Solo lee y nunca monta: guardada sin montar,
   * `UNAVAILABLE` (`not-loaded`); par, `UNAVAILABLE` (`peer-hosted`).
   */
  'sessions.turns': Spec<{ sessionId: string }, { turns: ProtocolUndoableTurn[] }>;
  /**
   * Modo código — `/init`: el agente explora el proyecto y crea o actualiza su
   * `STRATUM.md`. Es un run normal que se sigue por eventos, con las guardas y
   * confirmaciones de siempre; si el modelo acaba sin intentar escribirlo, la
   * sesión lanza **un** segundo run que se lo pide. `INVALID_PARAMS` si la
   * sesión no puede escribir ficheros o es de un agente embebido; `BUSY` con
   * algo en curso; par, `UNAVAILABLE` (`peer-hosted`).
   */
  'sessions.init': Spec<Mutation & { sessionId: string; focus?: string }, { run: ProtocolRun }>;
  /**
   * Modo código — `/mcp reload`: cierra los servers MCP de la sesión y los
   * vuelve a conectar, con la config con la que se montó. Solo en reposo, y nada
   * arranca mientras dura. Un server que no conecta es un aviso, no un error.
   */
  'sessions.reloadMcp': Spec<
    Mutation & { sessionId: string },
    { connected: number; total: number; warnings: string[] }
  >;
  /**
   * Pasa una sesión de su anfitrión par al daemon, sin cambiar de id ni perder
   * contexto (M10). Lo hace el par: el servidor se lo pide y comprueba el
   * resultado. `BUSY`/`NOT_TRANSFERABLE` con el motivo si no se puede.
   */
  'sessions.detach': Spec<
    Mutation & { sessionId: string },
    { status: DetachStatus; session: ProtocolSession }
  >;
  /**
   * Deshace los ficheros de los últimos turnos de una sesión del daemon (UX-1).
   * Exige `approve`: pisa ficheros sin pasar por las aprobaciones del agente.
   * `BUSY` con un turno en curso; `UNAVAILABLE` (`peer-hosted`) en una sesión par.
   */
  'sessions.revert': Spec<
    SessionsRevertParams,
    { status: RevertStatus; plan: ProtocolRevertPlan | null }
  >;

  'runs.list': Spec<
    { sessionId?: string; active?: boolean; limit?: number },
    { runs: ProtocolRun[] }
  >;
  'runs.get': Spec<{ runId: string }, { run: ProtocolRun }>;
  'runs.start': Spec<RunsStartParams, { run: ProtocolRun }>;
  'runs.steer': Spec<
    Mutation & { sessionId: string; text: string; images?: string[] },
    { status: SteerStatus }
  >;
  'runs.pause': Spec<Mutation & { sessionId: string; runId?: string }, { status: PauseStatus }>;
  'runs.resume': Spec<Mutation & { sessionId: string; runId?: string }, { status: ResumeStatus }>;
  /** Con `runId`, solo cancela si ese sigue siendo el run en curso (`STALE_STATE` si no). */
  'runs.cancel': Spec<Mutation & { sessionId: string; runId?: string }, { status: CancelStatus }>;

  'approvals.list': Spec<
    { sessionId?: string },
    {
      approvals: ProtocolApproval[];
      questions: ProtocolQuestionRequest[];
      plans: ProtocolPlanRequest[];
    }
  >;
  /**
   * `sessionId` (opcional): la sesión a la que el cliente cree que pertenece la
   * solicitud. Si se da y no es la suya, `NOT_FOUND` y no se resuelve nada: un
   * id cruzado nunca resuelve la solicitud de otra sesión.
   */
  'approvals.resolve': Spec<
    Mutation & {
      sessionId?: string;
      approvalId: string;
      decision: ProtocolApprovalDecision;
      phrase?: string;
      /**
       * M17 — aprobar y no volver a preguntar por esa tool y target durante
       * `minutes`. Solo con `decision: 'approve'` y una solicitud `grantable`.
       */
      grant?: ProtocolGrantRequest;
    },
    Empty
  >;
  /**
   * M17 — retira una concesión vigente. Solo resta autoridad: basta `control`.
   * `NOT_FOUND` si ya no está (caducó, se revocó o la sesión cambió de anfitrión).
   */
  'grants.revoke': Spec<
    Mutation & { sessionId: string; grantId: string },
    { grant: ProtocolApprovalGrant }
  >;
  'questions.answer': Spec<
    Mutation & { sessionId?: string; requestId: string; answers: ProtocolQuestionAnswer[] | null },
    Empty
  >;
  'plans.decide': Spec<
    Mutation & {
      sessionId?: string;
      requestId: string;
      decision: 'approve' | 'reject';
      plan?: ProtocolPlan;
    },
    Empty
  >;

  'jobs.list': Spec<{ sessionId: string }, { jobs: ProtocolJob[] }>;
  'jobs.cancel': Spec<Mutation & { sessionId: string; jobId: string }, Empty>;
  /**
   * Modo código — pasa a jobs los `exec` locales que estén corriendo en primer
   * plano (el Ctrl+B de `chat`): el agente recibe su `jobId` y sigue. Lo pide
   * una persona y no relaja ninguna guarda: la llamada ya pasó por todas.
   * `moved`: cuántos; los nuevos jobs llegan por `job.*`. `errors`: los que no
   * se pudieron adoptar (siguen en primer plano), redactados.
   */
  'jobs.background': Spec<Mutation & { sessionId: string }, { moved: number; errors: string[] }>;

  /**
   * Modo código de Desktop — los cambios del working tree del `cwd` de una
   * sesión (de cualquier anfitrión: el servidor solo lee el disco). Sesión de un
   * agente embebido: `UNAVAILABLE` (`embedded-agent`).
   */
  'git.changes': Spec<{ sessionId: string }, { changes: ProtocolChangesSummary }>;
  /**
   * El diff de un fichero de `git.changes` (`path` relativa a la raíz del repo,
   * confinada a ella: fuera, absoluta o con `..` → `INVALID_PARAMS`). Fuera de
   * un repo: `UNAVAILABLE` (`not-a-repo`).
   */
  'git.diff': Spec<{ sessionId: string; path: string }, ProtocolFileDiff>;

  /**
   * El navegador del agente de una sesión, para enseñarlo: su estado y la
   * pestaña en JPEG (otra captura, del servidor, con orden fija; `screen: null`
   * si no está abierto). Nunca lo arranca. Sesión par: `UNAVAILABLE`
   * (`peer-hosted`); del `companion` o sin navegador: `browser.state: 'unavailable'`.
   */
  'browser.screen': Spec<
    { sessionId: string },
    { browser: ProtocolBrowserStatus; screen: ProtocolBrowserScreen | null }
  >;
  /**
   * La persona mueve el navegador de la sesión: solo en reposo (`BUSY` con un
   * run: el navegador es del agente). `goto` exige `url` y solo lo local o ya
   * aprobado (`control` no aprueba orígenes: `INVALID_PARAMS` con `reason`
   * `needs-approval` o `blocked-url`); puede arrancar el navegador.
   */
  'browser.navigate': Spec<
    Mutation & { sessionId: string; action: ProtocolBrowserAction; url?: string },
    { browser: ProtocolBrowserStatus }
  >;

  /**
   * Memoria de decisiones: la del proyecto de `cwd` o, sin `cwd`, la de un
   * agente embebido (`agent`; por defecto el asistente). Nunca dos a la vez:
   * `cwd` y `agent` juntos son `INVALID_PARAMS`.
   */
  'memory.status': Spec<
    { cwd?: string; agent?: ProtocolMemoryAgent; sessionId?: string },
    ProtocolMemoryStatus
  >;
  /**
   * `sessionId` (modo código): la memoria del proyecto de esa sesión, sin que el
   * cliente nombre un directorio. No se combina con `cwd` ni con `agent`; la
   * sesión de un agente embebido es `UNAVAILABLE` (`embedded-agent`).
   */
  'memory.decisions': Spec<
    {
      cwd?: string;
      agent?: ProtocolMemoryAgent;
      sessionId?: string;
      query?: string;
      limit?: number;
    },
    { decisions: ProtocolDecision[] }
  >;
  /**
   * Modo código — los `STRATUM.md` que ve la sesión (`/memory show`): el del
   * proyecto y el global, cada uno `null` si no existe. Sin rutas.
   */
  'memory.documents': Spec<
    { sessionId: string },
    { project: ProtocolMemoryDocument | null; global: ProtocolMemoryDocument | null }
  >;
  /**
   * M17 — olvidar una decisión (y su entrada del índice). Lo pide una persona
   * desde un inspector; nada de lo recordado decide permisos, así que basta
   * `control`. Un id que ya no está contesta `removed: false`, no un error: un
   * reintento tras un resultado desconocido es inocuo.
   */
  'memory.forget': Spec<
    Mutation & {
      cwd?: string;
      agent?: ProtocolMemoryAgent;
      sessionId?: string;
      decisionId: string;
    },
    { removed: boolean }
  >;
  /**
   * M19 (B2) — reclasificar un recuerdo de una memoria con secciones (la de un
   * agente embebido; con `cwd` no hay secciones: `INVALID_PARAMS`). Lo pide una
   * persona desde un inspector. Cambiar la sección no cambia lo que el agente
   * puede hacer, así que basta `control`. Un id que ya no está contesta
   * `updated: false`.
   */
  'memory.reclassify': Spec<
    Mutation & { agent: ProtocolMemoryAgent; decisionId: string; type: ProtocolMemorySection },
    { updated: boolean }
  >;
  /**
   * Los cambios que el agente hizo en una memoria (corregir o retirar lo que ya
   * no era cierto), del más reciente al más antiguo, con un tope. Ya redactados.
   */
  'memory.changes': Spec<
    { cwd?: string; agent?: ProtocolMemoryAgent; sessionId?: string; limit?: number },
    { changes: ProtocolMemoryChange[] }
  >;
  /**
   * Deshacer un cambio del agente en su memoria: vuelve a dejar el recuerdo como
   * estaba. Lo pide una persona desde un inspector; solo resta lo que hizo el
   * agente, así que basta `control`. Si ya no se puede (ya deshecho, o el
   * recuerdo cambió después) contesta `undone: false` con el motivo: nunca pisa
   * lo posterior, y repetirlo es inocuo.
   */
  'memory.undoChange': Spec<
    Mutation & { cwd?: string; agent?: ProtocolMemoryAgent; sessionId?: string; changeId: string },
    { undone: boolean; message: string }
  >;
  /**
   * M19 fase 5 — las propuestas de *dreaming* pendientes y vigentes de una
   * memoria (la de `cwd` o la de `agent`, nunca las dos).
   */
  'memory.proposals': Spec<
    { cwd?: string; agent?: ProtocolMemoryAgent },
    { proposals: ProtocolProposal[] }
  >;
  /**
   * M19 fase 5 — pedir una pasada de *dreaming* ya: revisa la memoria contra las
   * conversaciones nuevas de su ámbito y **propone** (no escribe la memoria). Gasta
   * modelo, con los topes de `memory.dreaming`; `force` revisa las notas aunque no
   * haya conversaciones nuevas. Una a la vez por memoria (`BUSY` si ya hay una).
   */
  'memory.dream': Spec<
    Mutation & { cwd?: string; agent?: ProtocolMemoryAgent; force?: boolean },
    ProtocolDreamResult
  >;
  /**
   * M19 fase 5 — aplicar una propuesta: es lo que cambia la memoria. Lo pide una
   * persona desde un inspector (`control`, como `memory.forget`). Si ya no se
   * puede (caducó, el objetivo cambió) contesta `applied: false` con el motivo y
   * la propuesta sigue pendiente.
   */
  'memory.applyProposal': Spec<
    Mutation & { cwd?: string; agent?: ProtocolMemoryAgent; proposalId: string },
    { applied: boolean; message: string }
  >;
  /** M19 fase 5 — rechazar una propuesta: la memoria no se toca. */
  'memory.rejectProposal': Spec<
    Mutation & { cwd?: string; agent?: ProtocolMemoryAgent; proposalId: string },
    { rejected: boolean; message: string }
  >;

  /**
   * M13 — la caja del daemon. Las órdenes al runtime son fijas: el cliente
   * solo elige cuál. `box.start` puede tardar minutos la primera vez (construye
   * la imagen). `box.reset` borra la caja **y su home**; quien la pide ya ha
   * confirmado. Sin runtime: `UNAVAILABLE` (`no-runtime`); con otra operación en
   * curso: `BUSY` (`box-busy`); si el runtime la rechaza: `UNAVAILABLE` (`box-failed`).
   */
  'box.status': Spec<Empty, { box: ProtocolBoxStatus }>;
  /**
   * M15 — la pantalla de la caja ahora, en JPEG, para enseñarla en solo
   * lectura (un cliente la pide cada poco mientras se ve). Peticiones a la vez
   * comparten una captura. Caja sin escritorio: `UNAVAILABLE` (`no-desktop`);
   * parada o ausente: `UNAVAILABLE` (`box-stopped`); sin runtime: `no-runtime`.
   */
  'box.screen': Spec<Empty, { screen: ProtocolBoxScreen }>;
  /**
   * M18 parte 6E — los bytes de una imagen que el asistente envió al chat
   * (`image.shared`, `kind: 'image'` en la conversación), **por trozos**: una
   * imagen (≤ 5 MB) no cabe en un mensaje. Se pide desde `offset` (0 al
   * empezar) y se sigue con `next` hasta que sea `null`. `data` es base64 de
   * como mucho `SHARED_IMAGE_LIMITS.chunkBytes`. Caducada o inexistente:
   * `NOT_FOUND`.
   */
  'images.get': Spec<
    { imageId: string; offset?: number },
    {
      image: Pick<ProtocolSharedImage, 'id' | 'mime' | 'bytes'>;
      offset: number;
      data: string;
      next: number | null;
    }
  >;
  'box.start': Spec<Mutation, { box: ProtocolBoxStatus }>;
  'box.stop': Spec<Mutation, { box: ProtocolBoxStatus }>;
  'box.reset': Spec<Mutation, { box: ProtocolBoxStatus }>;

  /**
   * M16 — las rutinas del asistente (`docs/protocol.md` §23). Sin planificador
   * (`routines: null`): `UNAVAILABLE` (`routines-disabled`); almacén en solo
   * lectura (fichero de un Stratum más nuevo o dañado): las mutaciones, `UNAVAILABLE`
   * (`read-only`). `null` en `update` quita `model` o `limits`.
   */
  'routines.list': Spec<Empty, { routines: ProtocolRoutine[]; readOnly: boolean }>;
  'routines.add': Spec<
    {
      name: string;
      schedule: string;
      prompt: string;
      model?: string;
      enabled?: boolean;
      limits?: ProtocolRoutineLimits;
    } & Mutation,
    { routine: ProtocolRoutine }
  >;
  'routines.update': Spec<
    {
      routineId: string;
      patch: {
        name?: string;
        schedule?: string;
        prompt?: string;
        model?: string | null;
        enabled?: boolean;
        limits?: ProtocolRoutineLimits | null;
      };
    } & Mutation,
    { routine: ProtocolRoutine }
  >;
  'routines.remove': Spec<{ routineId: string } & Mutation, { routine: ProtocolRoutine }>;
  'routines.run': Spec<
    { routineId: string } & Mutation,
    { fire: ProtocolRoutineFire; routine: ProtocolRoutine }
  >;

  /**
   * M21 — los recordatorios del `companion` (`docs/protocol.md` §30). Sin
   * planificador (`reminders: null`): `UNAVAILABLE` (`reminders-disabled`);
   * almacén en solo lectura (fichero de un Stratum más nuevo o dañado):
   * `cancel`, `UNAVAILABLE` (`read-only`). `list` da los pendientes y los
   * terminados de los últimos 7 días, por `dueAt`. Cancelar solo resta. Los
   * crea el `companion` con su tool: no hay `reminders.add` en v1.
   */
  'reminders.list': Spec<Empty, { reminders: ProtocolReminder[]; readOnly: boolean }>;
  'reminders.cancel': Spec<{ reminderId: string } & Mutation, { reminder: ProtocolReminder }>;

  /**
   * M22 — los vigilantes del `companion` (`docs/protocol.md` §31). Sin
   * planificador (`watches: null`): `UNAVAILABLE` (`watches-disabled`); almacén
   * en solo lectura: las mutaciones, `UNAVAILABLE` (`read-only`). `list` da
   * también las comprobaciones del catálogo sobre las que se puede declarar uno.
   * Crear suma algo que corre solo, así que `add` exige `approve` (la persona,
   * por la CLI; el agente, con `propose_watch` confirmado); pausar, reanudar y
   * quitar solo restan o devuelven lo ya aprobado: `control`.
   */
  'watches.list': Spec<
    Empty,
    { watches: ProtocolWatch[]; checks: ProtocolWatchCheck[]; readOnly: boolean }
  >;
  'watches.add': Spec<
    {
      name: string;
      connector: string;
      check: string;
      args?: ProtocolWatchArgs;
      condition: ProtocolWatchCondition;
      intervalSec?: number;
      cooldownMinutes?: number;
      notifyResolved?: boolean;
      /** Fase 4 — una rutina que ya existe, lanzada al saltar. */
      routineId?: string;
    } & Mutation,
    { watch: ProtocolWatch }
  >;
  'watches.pause': Spec<{ watchId: string } & Mutation, { watch: ProtocolWatch }>;
  'watches.resume': Spec<{ watchId: string } & Mutation, { watch: ProtocolWatch }>;
  'watches.remove': Spec<{ watchId: string } & Mutation, { watch: ProtocolWatch }>;

  /**
   * M23 — diagnóstico del `companion` (`docs/protocol.md` §33): daemon, caja,
   * conectores, Telegram, modelo y ficheros de datos. **Solo lee** y nunca
   * arregla nada; puede tardar unos segundos (prueba el provider).
   */
  'doctor.run': Spec<Empty, { report: ProtocolDoctorReport }>;

  /**
   * M25 fase 4 — push-to-talk (`docs/protocol.md` §35). Una subida de audio
   * (PCM16 mono a 16 kHz, base64, por trozos) que se transcribe en local; el
   * texto solo vuelve a quien la pide, sin eventos ni nada en la conversación.
   * Una subida abierta por conexión: `voice.begin` tira la anterior. La sesión
   * solo dice en qué traza se anota.
   */
  'voice.begin': Spec<
    { sessionId: string } & Mutation,
    { uploadId: string; sampleRate: number; maxSeconds: number; chunkBytes: number }
  >;
  'voice.append': Spec<
    { uploadId: string; seq: number; pcm: string } & Mutation,
    { seconds: number }
  >;
  'voice.end': Spec<{ uploadId: string } & Mutation, { transcript: ProtocolVoiceTranscript }>;
  'voice.cancel': Spec<{ uploadId: string } & Mutation, Empty>;

  /**
   * M18 — canales externos (`docs/protocol.md` §24). Nada de lo que devuelven
   * lleva el token del bot. `reload` vuelve a leer `telegram.json` y
   * `channels.telegram.enabled` (tras `stratum channels telegram setup`).
   * `pairBegin` da un código de un solo uso; quien lo manda al bot queda como
   * candidato, y solo `pairConfirm` (que exige `approve`: emparejar da autoridad)
   * lo empareja. Canal apagado: `UNAVAILABLE` (`channel-off`).
   */
  'channels.status': Spec<Empty, ProtocolChannelsStatus>;
  'channels.reload': Spec<Mutation, ProtocolChannelsStatus>;
  'channels.pairBegin': Spec<Mutation, { code: string; link: string; expiresAt: Timestamp }>;
  'channels.pairConfirm': Spec<Mutation & { userId: number }, { paired: ProtocolTelegramPaired }>;
  /** Desemparejar solo resta. Un id que no está: `removed: false`. */
  'channels.unpair': Spec<Mutation & { userId: number }, { removed: boolean }>;

  /**
   * M20 — conectores del asistente (`docs/protocol.md` §29). `list`: el
   * catálogo de este Stratum con su estado y el de la caja de conectores.
   * Activar suma capacidad (`approve`; en Dot, con confirmación nativa);
   * desactivar solo resta (`control`). Los dos son idempotentes (`changed`).
   * Id fuera del catálogo: `NOT_FOUND`; `connectors.json` en solo lectura:
   * `UNAVAILABLE` (`read-only`). El cambio llega al siguiente turno del asistente.
   */
  'connectors.list': Spec<Empty, ProtocolConnectorsList>;
  'connectors.enable': Spec<
    Mutation & { connectorId: string },
    { connector: ProtocolConnector; changed: boolean }
  >;
  'connectors.disable': Spec<
    Mutation & { connectorId: string },
    { connector: ProtocolConnector; changed: boolean }
  >;

  'events.subscribe': Spec<{ scope: SubscriptionScope }, EventsSubscribeResult>;
  'events.unsubscribe': Spec<{ subscriptionId: string }, Empty>;
  'trace.subscribe': Spec<{ sessionId: string }, { subscriptionId: string }>;
  'trace.unsubscribe': Spec<{ subscriptionId: string }, Empty>;

  // Anfitrión par → servidor.
  'host.register': Spec<HostRegisterParams, HostRegisterResult>;
  'host.publish': Spec<HostPublishParams, Empty>;
  'host.unregister': Spec<Mutation & { sessionId: string }, Empty>;
  'host.handoffBegin': Spec<HostHandoffBeginParams, { handoffId: string }>;
  'host.handoffChunk': Spec<
    { sessionId: string; handoffId: string; index: number; data: string },
    Empty
  >;
  /**
   * Cierra el traspaso: el servidor monta la sesión con ese contexto y pasa a
   * ser su único anfitrión, o falla y el par sigue siéndolo. No hay término medio.
   */
  'host.handoffCommit': Spec<
    { sessionId: string; handoffId: string },
    { session: ProtocolSession; epoch: number }
  >;
  'host.handoffAbort': Spec<{ sessionId: string; handoffId: string }, Empty>;

  // Servidor → anfitrión par.
  'host.cancel': Spec<{ sessionId: string; runId?: string }, { status: CancelStatus }>;
  'host.pause': Spec<{ sessionId: string; runId?: string }, { status: PauseStatus }>;
  'host.resume': Spec<{ sessionId: string; runId?: string }, { status: ResumeStatus }>;
  'host.steer': Spec<
    { sessionId: string; text: string; images?: string[] },
    { status: SteerStatus }
  >;
  'host.resolveApproval': Spec<HostResolveApprovalParams, Empty>;
  'host.revokeGrant': Spec<
    { sessionId: string; grantId: string },
    { grant: ProtocolApprovalGrant }
  >;
  'host.answerQuestions': Spec<
    {
      sessionId: string;
      requestId: string;
      answers: ProtocolQuestionAnswer[] | null;
      by: ProtocolResolver;
    },
    Empty
  >;
  'host.decidePlan': Spec<
    {
      sessionId: string;
      requestId: string;
      decision: 'approve' | 'reject';
      plan?: ProtocolPlan;
      by: ProtocolResolver;
    },
    Empty
  >;
  /** Que el anfitrión traspase la sesión al servidor (lo pide `sessions.detach`). */
  'host.detach': Spec<{ sessionId: string }, { status: 'detached' }>;
}

export type MethodName = keyof ProtocolMethods;
export type MethodParams<M extends MethodName> = ProtocolMethods[M]['params'];
export type MethodResult<M extends MethodName> = ProtocolMethods[M]['result'];

export interface MethodInfo {
  /** Capacidad que exige. `null`: no exige ninguna (solo `core.hello`). */
  capability: Capability | null;
  /**
   * Cambia estado. Si la conexión cae después de enviar una petición así y
   * antes de recibir su respuesta, el resultado es **desconocido**: el cliente
   * lo dice y no la reenvía.
   */
  mutating: boolean;
  /** Quién la envía: el cliente al servidor, o el servidor a un anfitrión par. */
  direction: 'client-to-server' | 'server-to-host';
}

const read = (capability: Capability): MethodInfo => ({
  capability,
  mutating: false,
  direction: 'client-to-server',
});
const write = (capability: Capability): MethodInfo => ({
  capability,
  mutating: true,
  direction: 'client-to-server',
});
const toHost: MethodInfo = { capability: 'host', mutating: true, direction: 'server-to-host' };

export const METHODS: Readonly<Record<MethodName, MethodInfo>> = {
  'core.hello': { capability: null, mutating: false, direction: 'client-to-server' },
  'core.status': read('observe'),
  'core.shutdown': write('control'),

  'agents.list': read('observe'),
  'skills.list': read('observe'),
  'models.list': read('observe'),

  'sessions.list': read('observe'),
  'sessions.get': read('observe'),
  'sessions.history': read('observe'),
  'sessions.context': read('observe'),
  'sessions.memory': read('observe'),
  'sessions.open': write('control'),
  'sessions.close': write('control'),
  'sessions.setModel': write('control'),
  'sessions.setAgent': write('control'),
  'sessions.setReadOnly': write('control'),
  'sessions.setProfile': write('control'),
  'sessions.inspect': read('observe'),
  'sessions.extensions': write('control'),
  'sessions.ask': write('control'),
  'sessions.turns': read('observe'),
  'sessions.init': write('control'),
  'sessions.reloadMcp': write('control'),
  'sessions.detach': write('control'),
  // Pisa ficheros sin pasar por las aprobaciones: la autoridad es la de aprobar.
  'sessions.revert': write('approve'),

  'runs.list': read('observe'),
  'runs.get': read('observe'),
  'runs.start': write('control'),
  'runs.steer': write('control'),
  'runs.pause': write('control'),
  'runs.resume': write('control'),
  'runs.cancel': write('control'),

  'approvals.list': read('observe'),
  'approvals.resolve': write('approve'),
  // Revocar solo resta: no exige la autoridad de aprobar.
  'grants.revoke': write('control'),
  'questions.answer': write('approve'),
  'plans.decide': write('approve'),

  'jobs.list': read('observe'),
  'jobs.cancel': write('control'),
  'jobs.background': write('control'),

  // Solo leen el disco del proyecto de la sesión.
  'git.changes': read('observe'),
  'git.diff': read('observe'),

  // Mirar el navegador de la sesión; moverlo (sin aprobar orígenes) es control.
  'browser.screen': read('observe'),
  'browser.navigate': write('control'),

  'memory.status': read('observe'),
  'memory.decisions': read('observe'),
  'memory.documents': read('observe'),
  // Olvidar solo resta, y lo recordado no es autoridad: no exige `approve`.
  'memory.forget': write('control'),
  'memory.reclassify': write('control'),
  'memory.changes': read('observe'),
  'memory.undoChange': write('control'),
  'memory.proposals': read('observe'),
  'memory.dream': write('control'),
  'memory.applyProposal': write('control'),
  'memory.rejectProposal': write('control'),

  'box.status': read('observe'),
  'box.screen': read('observe'),
  // Ver lo que ya está en la conversación: como leerla.
  'images.get': read('observe'),
  'box.start': write('control'),
  'box.stop': write('control'),
  'box.reset': write('control'),

  'routines.list': read('observe'),
  'routines.add': write('control'),
  'routines.update': write('control'),
  'routines.remove': write('control'),
  'routines.run': write('control'),

  'reminders.list': read('observe'),
  // Cancelar un aviso solo resta.
  'reminders.cancel': write('control'),

  'watches.list': read('observe'),
  // Crear un vigilante suma algo que corre solo (y, en la fase 4, lanza rutinas).
  'watches.add': write('approve'),
  // Pausar y quitar solo restan; reanudar devuelve lo ya aprobado.
  'watches.pause': write('control'),
  'watches.resume': write('control'),
  'watches.remove': write('control'),

  'doctor.run': read('observe'),

  // Dictar es como escribir en el campo: el texto vuelve a quien lo pide y
  // enviarlo es otro `runs.start`. Usa la GPU del equipo: `control`.
  'voice.begin': write('control'),
  'voice.append': write('control'),
  'voice.end': write('control'),
  'voice.cancel': write('control'),

  'channels.status': read('observe'),
  'channels.reload': write('control'),
  'channels.pairBegin': write('control'),
  // Emparejar da autoridad (hablar con el asistente y aprobar desde el chat).
  'channels.pairConfirm': write('approve'),
  // Desemparejar solo resta.
  'channels.unpair': write('control'),

  'connectors.list': read('observe'),
  // Activar un conector suma capacidad al asistente.
  'connectors.enable': write('approve'),
  // Desactivar solo resta.
  'connectors.disable': write('control'),

  // Suscribirse solo cambia el estado de la propia conexión: se puede repetir.
  'events.subscribe': read('observe'),
  'events.unsubscribe': read('observe'),
  'trace.subscribe': read('observe'),
  'trace.unsubscribe': read('observe'),

  'host.register': write('host'),
  'host.publish': write('host'),
  'host.unregister': write('host'),
  'host.handoffBegin': write('host'),
  'host.handoffChunk': write('host'),
  'host.handoffCommit': write('host'),
  'host.handoffAbort': write('host'),

  'host.cancel': toHost,
  'host.pause': toHost,
  'host.resume': toHost,
  'host.steer': toHost,
  'host.resolveApproval': toHost,
  'host.revokeGrant': toHost,
  'host.answerQuestions': toHost,
  'host.decidePlan': toHost,
  'host.detach': toHost,
};

export function isMethodName(value: string): value is MethodName {
  return Object.prototype.hasOwnProperty.call(METHODS, value);
}

// --- notificaciones (sin respuesta) -----------------------------------------

export interface ProtocolNotifications {
  /** Eventos de una suscripción, en orden. Puede traer varios (agrupación). */
  events: { subscriptionId: string; events: ProtocolEvent[] };
  /** Foto de una sesión: sustituye el estado que el cliente tuviera de ella. */
  snapshot: { subscriptionId: string; snapshot: ProtocolSessionSnapshot };
  /** Foto de conjunto de una suscripción de resumen. */
  overview: { subscriptionId: string; overview: ProtocolOverviewSnapshot };
  /**
   * Registros de la traza de una sesión. `reset`: empieza de cero. El formato
   * de cada registro es el de la traza de Stratum (`format`), opaco para el
   * protocolo.
   */
  'trace.records': {
    subscriptionId: string;
    sessionId: string;
    reset: boolean;
    format: number;
    records: Array<Record<string, unknown>>;
  };
  /** El servidor va a cerrar la conexión y dice por qué. */
  goodbye: { reason: 'shutdown' | 'replaced' | 'protocol-error' | 'idle' };
}

export type NotificationName = keyof ProtocolNotifications;
export type NotificationParams<N extends NotificationName> = ProtocolNotifications[N];

export const NOTIFICATIONS: readonly NotificationName[] = [
  'events',
  'snapshot',
  'overview',
  'trace.records',
  'goodbye',
];

export function isNotificationName(value: string): value is NotificationName {
  return (NOTIFICATIONS as readonly string[]).includes(value);
}
