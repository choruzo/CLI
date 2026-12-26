import type { ClientKind } from './roles.js';

/**
 * DTOs del protocolo. Son un contrato propio: **no** son las clases ni los
 * tipos internos del runtime (`SessionHost`, `StratumAgent`, `StratumConfig`,
 * `ToolContext`, `DecisionRecord`…), y no se generan a partir de ellos. Quien
 * sirve el protocolo los construye campo a campo, de modo que el interior puede
 * cambiar sin romper a los clientes y al revés.
 *
 * Todo lo que hay aquí es serializable y sale del anfitrión **ya redactado**.
 * Ningún DTO lleva variables de entorno, config ni secretos.
 */

/** Tiempo en epoch ms. */
export type Timestamp = number;

// ---------------------------------------------------------------------------
// Agentes y modelos
// ---------------------------------------------------------------------------

/** Un perfil de agente: la definición, no una sesión viva. */
export interface ProtocolAgent {
  name: string;
  description: string;
  mode: 'subagent' | 'primary' | 'all';
  origin: 'builtin' | 'plugin' | 'global' | 'project';
  /** `null` = todas las tools. */
  allowedTools: string[] | null;
  provider?: string;
  model?: string;
}

/**
 * Una skill disponible para un agente (`skills.list`): la definición que ve el
 * índice del prompt, sin ruta ni cuerpo — un cliente no lee ficheros.
 */
export interface ProtocolSkill {
  name: string;
  description: string;
  scope: 'builtin' | 'plugin' | 'user' | 'project';
  presets: ('coding' | 'assistant' | 'companion')[];
}

export interface ProtocolModel {
  provider: string;
  id: string;
  /** `null` si el backend no la declara. */
  contextWindow: number | null;
  /** El que usa una sesión abierta sin pedir provider ni modelo (config global). */
  default?: boolean;
  /**
   * M15 — el modelo está declarado con visión en la config del servidor
   * (`models.<id>.vision`): solo con ella usa la pantalla de la caja. Ausente →
   * sin visión (nunca se descubre ni se supone).
   */
  vision?: { coordinates: 'pixels' | 'norm1000' };
}

// ---------------------------------------------------------------------------
// Sesiones y runs
// ---------------------------------------------------------------------------

export type ProtocolSessionState =
  /** Viva, sin turno en curso. */
  | 'idle'
  | 'running'
  /** Espera una aprobación, una respuesta o la decisión de un plan. */
  | 'waiting'
  | 'paused'
  /** Su anfitrión perdió la conexión: puede seguir viva, pero no se ve ni se gobierna. */
  | 'detached'
  /** Guardada, no viva. */
  | 'closed';

/** Dónde corre la sesión. */
export interface ProtocolSessionHostInfo {
  /** `daemon`: alojada en el servidor. `peer`: en el proceso de un cliente. */
  kind: 'daemon' | 'peer';
  client: ClientKind;
  connected: boolean;
}

export interface ProtocolContextUsage {
  used: number;
  max: number;
  pct: number;
  /** `true` si no hay `usage` real del backend y es una estimación. */
  estimated: boolean;
}

export interface ProtocolTokenUsage {
  /** `null` si el backend no lo reporta. Nunca se estima. */
  total: number | null;
  status: 'reported' | 'unavailable' | 'unsupported';
}

export interface ProtocolEnvironmentRef {
  name: string;
  tier: 'production' | 'staging' | 'development';
}

/**
 * Una conversación: persistente, y viva o no. Su id es también el de su traza.
 * No incluye el entorno con el que se abrió: `sessions.open.env` es de solo
 * entrada y no se devuelve por ningún camino.
 */
export interface ProtocolSession {
  id: string;
  /** Primera entrada del usuario, recortada y redactada. */
  title: string;
  cwd: string;
  host: ProtocolSessionHostInfo;
  /**
   * Desde qué cliente se inició la sesión (`core.hello` de quien la abrió o la
   * aloja como par). **Solo procedencia**: no decide quién la ve, la conduce ni
   * aprueba nada, y no cambia al traspasarla (M12). Ausente en sesiones de un
   * anfitrión anterior a M12.
   */
  origin?: ClientKind;
  /**
   * M16 — presente solo en la sesión de una rutina del asistente (`routines.*`).
   * **Solo procedencia**: nadie lo lee para autorizar nada. El final de una
   * rutina se ve con el `run.completed|failed|cancelled` de esa sesión.
   */
  routineId?: string;
  state: ProtocolSessionState;
  /** Perfil principal activo, o `general`. */
  agent: string;
  provider: string;
  model: string;
  sessionProfile: string;
  readOnly: boolean;
  /** Último target donde algo se ejecutó: `local`, `ssh:<alias>`. */
  activeTarget: string;
  environment?: ProtocolEnvironmentRef;
  context: ProtocolContextUsage;
  tokens: ProtocolTokenUsage;
  currentRunId: string | null;
  /** `seq` del último evento de estado de la sesión; `0` si aún no hay ninguno. */
  seq: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type ProtocolRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  /** El proceso que lo alojaba murió con el run en marcha. */
  | 'interrupted';

export type ProtocolStopReason =
  | 'stop'
  | 'max_iterations'
  | 'cancelled'
  | 'error'
  | 'budget_tokens';

export interface ProtocolRunCounters {
  llmCalls: number;
  toolCalls: number;
  toolErrors: number;
  /** Llamadas que el runtime no dejó ejecutar (veto, read-only, entorno, plan). */
  blocked: number;
  memoryReads: number;
  memoryWrites: number;
  subagents: number;
  jobs: number;
}

/** Un turno: de una entrada del usuario a su final. */
/** M18 — por dónde llegó una entrada del usuario, si no fue un cliente del protocolo. */
export type ProtocolVia = 'telegram';

export interface ProtocolRun {
  id: string;
  sessionId: string;
  kind: 'run' | 'delegate';
  /** Entrada del turno, recortada y redactada. */
  input: string;
  /** `input` es solo el principio: la entrada era más larga. */
  inputTruncated?: boolean;
  /** M18 — llegó por un canal externo. Solo procedencia: no decide nada. */
  via?: ProtocolVia;
  mode: 'normal' | 'plan' | 'execute';
  status: ProtocolRunStatus;
  stopReason?: ProtocolStopReason;
  startedAt: Timestamp;
  endedAt?: Timestamp;
  counters: ProtocolRunCounters;
  /** Presente si `status` es `failed`. */
  error?: string;
}

// ---------------------------------------------------------------------------
// La conversación
// ---------------------------------------------------------------------------

interface MessageBase {
  /** Estable: sale del `seq` del evento que lo creó. */
  id: string;
  /** Run al que pertenece; vacío si su evento no lo traía. */
  runId: string;
  at: Timestamp;
}

/**
 * Una entrada de la conversación de una sesión, tal como la ve una persona:
 * lo que escribió, lo que contestó el asistente, qué tools usó y cómo acabó un
 * turno que no terminó bien. **No es el historial del agente** (ese se comprime
 * y lleva resultados de tools) **ni la traza**: es una vista acotada, redactada
 * por el anfitrión, que se rehace igual desde los eventos (`applyTranscriptEvent`).
 *
 * Lo que no lleva, a sabiendas: el razonamiento, lo que dicen los subagentes,
 * la salida de las tools y el texto de un mensaje de *steering* (el protocolo
 * no lo transporta). De una tool viaja la misma `description` que en
 * `ProtocolToolCall` —el resumen de la llamada que da el anfitrión, ya
 * redactado—, más corta: no sus parámetros completos.
 */
export type ProtocolChatMessage =
  /** Entrada de un turno. `truncated`: el texto es solo el principio. */
  | (MessageBase & { kind: 'user'; text: string; truncated?: boolean; via?: ProtocolVia })
  /** Un bloque de texto cerrado del asistente. */
  | (MessageBase & { kind: 'assistant'; text: string; truncated?: boolean })
  /** Una llamada a una tool del agente principal. Sin su salida. */
  | (MessageBase & {
      kind: 'tool';
      callId: string;
      name: string;
      /** Descripción legible, ya redactada y recortada. */
      description: string;
      target?: string;
      document?: string;
      state: ProtocolToolCall['state'];
    })
  /** Un turno que no terminó bien. `text`: el error, si lo hay. */
  | (MessageBase & { kind: 'outcome'; status: 'failed' | 'cancelled'; text: string })
  /**
   * M18 parte 6E — una imagen que el asistente enseñó (`send_image`). Solo la
   * referencia: los bytes, con `images.get`. Un cliente que no la conozca la
   * puede saltar.
   */
  | (MessageBase & { kind: 'image'; image: ProtocolSharedImage });

/**
 * M25 fase 4 — límites de `voice.*` (`docs/protocol.md` §35): el audio de un
 * push-to-talk, PCM16 mono a 16 kHz en base64, por trozos que caben en un mensaje.
 */
export const VOICE_UPLOAD_LIMITS = {
  /** La única frecuencia que se acepta. */
  sampleRate: 16_000,
  /** Lo que dura una subida, como mucho (lo mismo que una nota de Telegram). */
  maxSeconds: 300,
  /** Menos que esto no se transcribe (`voice-too-short`): un toque sin querer. */
  minSeconds: 0.5,
  /** Bytes de PCM de un `voice.append` (antes de base64): 2 s. */
  chunkBytes: 64 * 1024,
  /** Una subida sin `append` en este plazo se tira. */
  idleMs: 30_000,
} as const;

/** M25 fase 4 — lo que devuelve `voice.end`. Ni el audio ni nada del modelo más allá. */
export interface ProtocolVoiceTranscript {
  text: string;
  durationSec: number;
  /** Algún trozo llegó al tope de tokens: el texto puede estar cortado. */
  capped: boolean;
  device: 'gpu' | 'cpu' | 'unconfirmed';
}

/** M18 parte 6E — límites de `images.get`: cada trozo cabe en un mensaje. */
export const SHARED_IMAGE_LIMITS = {
  /** Lo que pesa una imagen enviada, como mucho. */
  maxBytes: 5 * 1024 * 1024,
  /** Bytes de un trozo (antes de base64). */
  chunkBytes: 512 * 1024,
} as const;

/**
 * M18 parte 6E — una imagen enviada al chat, copiada al almacén del daemon. El
 * `id` solo sirve para `images.get`; `caption` es texto del modelo, redactado.
 */
export interface ProtocolSharedImage {
  id: string;
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  bytes: number;
  caption?: string;
  /** La llamada a `send_image` que la envió. */
  callId?: string;
}

// ---------------------------------------------------------------------------
// Lo que ocurre dentro de un run
// ---------------------------------------------------------------------------

export interface ProtocolToolCall {
  /** M26.2 · Identificador de la copia aprobada, sin ruta ni contenido. */
  document?: string;
  id: string;
  runId: string;
  subagentId?: string;
  name: string;
  target?: string;
  state: 'pending' | 'running' | 'completed' | 'error' | 'blocked';
  /** Descripción legible de la llamada, ya redactada. */
  description: string;
  /** Salida o error, redactados y recortados. */
  output?: string;
  error?: string;
  startedAt: Timestamp;
  durationMs?: number;
}

export interface ProtocolSubagent {
  id: string;
  runId: string;
  profile: string;
  task: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'budget_exceeded' | 'interrupted';
  summary?: string;
  filesChanged?: Array<{ path: string; action: 'created' | 'modified' | 'deleted' }>;
  iterations?: number;
  durationMs?: number;
  error?: string;
}

/** Una decisión de la memoria, como la ve un cliente. */
export interface ProtocolDecision {
  id: string;
  title: string;
  type: string;
  tags: string[];
  importance: string;
  timestamp: string;
  /** M17 — el texto guardado, redactado. Un servidor anterior no lo manda. */
  content?: string;
  /** Procedencia: `agent` (lo guardó el agente) o `auto` (extracción en segundo plano). */
  source?: 'agent' | 'auto';
  /** La sesión en la que se guardó, si se sabe. */
  sessionId?: string;
  /** M19 — resumen de una línea. Solo en las memorias con secciones. */
  summary?: string;
  /** M19 — última modificación (ISO). Un servidor anterior no lo manda. */
  updatedAt?: string;
}

/**
 * M17 — qué memoria de decisiones mira `memory.*` sin `cwd`: la de un agente
 * embebido. Sin `cwd` ni `agent`, la del asistente (`assistant`).
 */
export type ProtocolMemoryAgent = 'assistant' | 'companion';

/**
 * Un cambio que el agente hizo en su memoria: corregir un recuerdo que ya no
 * era cierto o retirarlo (`memory.changes`). Lo que lleva ya va redactado.
 */
export interface ProtocolMemoryChange {
  id: string;
  at: string;
  action: 'corrected' | 'retired';
  /** Quién lo hizo: el agente en una conversación o una pasada de *dreaming*. */
  by: 'agent' | 'dreaming';
  decisionId: string;
  /** El recuerdo como estaba antes del cambio. */
  title: string;
  content: string;
  /** Solo en `corrected`: como quedó. */
  newTitle?: string;
  newContent?: string;
  reason: string;
  undone: boolean;
  /** Se puede deshacer ahora: no está deshecho y nada ha tocado el recuerdo después. */
  undoable: boolean;
}

/**
 * M19 fase 5 — una propuesta de *dreaming*: un cambio a la memoria que una pasada
 * sugiere y que **una persona** aplica o rechaza. Lo que lleva es lo que un
 * inspector necesita para enseñarla (ya redactado), no el fichero tal cual.
 */
export type ProtocolProposalKind =
  | 'create'
  | 'correct'
  | 'merge'
  | 'prune'
  | 'reclassify'
  | 'promote';

export interface ProtocolProposal {
  id: string;
  kind: ProtocolProposalKind;
  createdAt: string;
  /** Pasada esta fecha ya no se puede aplicar. */
  expiresAt: string;
  rationale: string;
  /** De qué mensajes sale (sesión + mensaje): su procedencia. */
  evidence: Array<{ sessionId: string; messageId: string }>;
  /** Las decisiones a las que afecta, con su título de ahora. Vacío en `create`. */
  targets: Array<{ id: string; title: string }>;
  /** Lo que quedaría (según el tipo): `create`, `correct` y `merge` traen texto; `reclassify`, el tipo. */
  title?: string;
  content?: string;
  summary?: string;
  type?: string;
  importance?: string;
}

/** M19 fase 5 — cómo terminó una pasada pedida con `memory.dream`. */
export interface ProtocolDreamResult {
  /** `done` = hubo pasada (puede no proponer nada); `skipped` = no hacía falta o no se pudo; `failed` = el modelo falló. */
  status: 'done' | 'skipped' | 'failed';
  reason?:
    | 'budget'
    | 'nothing-new'
    | 'model-failed'
    | 'unparsable'
    | 'state'
    | 'cancelled'
    | 'no-model';
  message: string;
  /** Las propuestas nuevas de esta pasada. */
  proposals: ProtocolProposal[];
  /** Propuestas del modelo que no valían y se descartaron. */
  discarded: number;
  /** Tokens que reportó el backend; `null` si no los reportó (nunca un 0 inventado). */
  tokens: number | null;
}

/**
 * M19 — secciones de una memoria con secciones (`assistant`, `companion`). El
 * protocolo es puro: `memory/decisions.ts` (`MEMORY_SECTIONS`) repite la lista y
 * un test las ata.
 */
export const PROTOCOL_MEMORY_SECTIONS = ['profile', 'person', 'project', 'topic', 'area'] as const;
export type ProtocolMemorySection = (typeof PROTOCOL_MEMORY_SECTIONS)[number];

export interface ProtocolMemoryEvent {
  kind: 'read' | 'write' | 'forget';
  source: 'tool' | 'auto-extract' | 'user';
  decisions: Array<{ id: string; title: string }>;
  runId?: string;
  at: Timestamp;
}

export interface ProtocolJob {
  id: string;
  sessionId: string;
  /** Comando, redactado. */
  command: string;
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  exitCode?: number | null;
  startedAt: Timestamp;
  endedAt?: Timestamp;
  /** `main` o el id del subagente dueño. */
  scope: string;
}

export interface ProtocolPlanStep {
  id: string;
  title: string;
  detail?: string;
  status: 'pending' | 'in_progress' | 'done' | 'skipped';
}

export interface ProtocolPlan {
  summary: string;
  steps: ProtocolPlanStep[];
}

export interface ProtocolTodo {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'skipped';
}

// ---------------------------------------------------------------------------
// Decisiones humanas pendientes
// ---------------------------------------------------------------------------

/**
 * Quién resolvió algo. Sin datos del proceso ni credenciales: la vía por la que
 * llegó la decisión y, si fue un cliente remoto, lo que **declaró** ser.
 *
 *  - `local`: la persona delante del proceso que aloja la sesión (su terminal).
 *  - `remote`: un cliente con la capacidad `approve`, a través del servidor.
 *  - `channel`: M18 — un chat emparejado de un canal externo (`channel`), con
 *    los botones que permite ese canal (`checkChannelResolution`).
 *  - `timeout`: nadie contestó a tiempo. Equivale a denegar / omitir / rechazar.
 *  - `policy`: no había a quién preguntar, y se resolvió sin preguntar.
 */
export interface ProtocolResolver {
  kind: 'local' | 'remote' | 'channel' | 'timeout' | 'policy';
  /** Solo con `remote`. No es una identidad verificada. */
  client?: ClientKind;
  /** Solo con `channel`: cuál. */
  channel?: 'telegram';
  /** Solo con `remote`: la conexión del servidor que la resolvió. */
  connectionId?: number;
  at: Timestamp;
}

/** Cómo terminó una pregunta o un plan pendientes. */
export type ProtocolInteractionStatus = 'resolved' | 'expired' | 'cancelled';

export type ProtocolApprovalDecision = 'approve' | 'deny' | 'allow-all';

/** Solicitud de aprobación de una operación (destructiva, de entorno o una host key). */
export interface ProtocolApproval {
  id: string;
  kind: 'tool' | 'host-key';
  sessionId: string;
  runId: string;
  subagentId?: string;
  tool: string;
  /** Qué se va a ejecutar, ya redactado. Los parámetros crudos no viajan. */
  description: string;
  reason?: string;
  target?: string;
  environment?: ProtocolEnvironmentRef;
  /** La exige una política de entorno: no admite `allow-all`. */
  forced: boolean;
  /**
   * Confirmación con nombre: para aprobar hay que teclear exactamente este
   * texto (el alias del target). Un cliente que no sepa pedirlo debe denegar.
   */
  confirmPhrase?: string;
  /**
   * M17 — se puede aprobar con una concesión temporal (`approvals.resolve` con
   * `grant`). Lo decide el anfitrión; ausente = no.
   */
  grantable?: boolean;
  /** Dónde se puede resolver: `origin` = solo en el cliente que aloja la sesión. */
  resolvable: 'anywhere' | 'origin';
  requestedAt: Timestamp;
  /** `null` = no caduca. */
  expiresAt: Timestamp | null;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  decision?: ProtocolApprovalDecision;
  resolvedBy?: ProtocolResolver;
}

/** M17 — duraciones posibles de una concesión, en minutos. Fijas, no libres. */
export const GRANT_MINUTES = [10, 30, 60] as const;
export type ProtocolGrantMinutes = (typeof GRANT_MINUTES)[number];

/**
 * M17 — concesión temporal: durante `minutes`, la sesión no vuelve a preguntar
 * por esa tool sobre ese target (sin `target`, por la tool). Vive en memoria
 * del anfitrión: no se guarda, no sobrevive a un reinicio ni viaja en un
 * traspaso. `expiresAt` es orientativo (reloj del anfitrión); quien decide la
 * caducidad es el anfitrión, con un reloj monotónico.
 */
export interface ProtocolApprovalGrant {
  id: string;
  sessionId: string;
  tool: string;
  target?: string;
  minutes: ProtocolGrantMinutes;
  grantedAt: Timestamp;
  expiresAt: Timestamp;
  grantedBy: ProtocolResolver;
}

export interface ProtocolQuestionOption {
  /** Token opaco: la respuesta devuelve este id, no la etiqueta. */
  id: string;
  label: string;
}

export interface ProtocolQuestion {
  question: string;
  options?: ProtocolQuestionOption[];
  allowCustom?: boolean;
}

export interface ProtocolQuestionAnswer {
  question: string;
  answer: string;
  optionId?: string;
}

/** Tanda de preguntas del agente al usuario. */
export interface ProtocolQuestionRequest {
  id: string;
  sessionId: string;
  runId: string;
  questions: ProtocolQuestion[];
  requestedAt: Timestamp;
  expiresAt: Timestamp | null;
}

/** Plan propuesto, a la espera de decisión. */
export interface ProtocolPlanRequest {
  id: string;
  sessionId: string;
  runId: string;
  plan: ProtocolPlan;
  requestedAt: Timestamp;
  expiresAt: Timestamp | null;
}

// ---------------------------------------------------------------------------
// Estado del servidor y de la memoria
// ---------------------------------------------------------------------------

export interface ProtocolServerInfo {
  /** Versión de Stratum que sirve el protocolo. */
  version: string;
  platform: string;
  /**
   * M23 — `STRATUM_PROTOCOL_REVISION` del servidor. Ausente en uno anterior a
   * que existiera. Solo informa: no decide si se conecta.
   */
  revision?: number;
}

export interface ProtocolServerStatus {
  server: ProtocolServerInfo;
  protocol: number;
  startedAt: Timestamp;
  clients: number;
  liveSessions: number;
  activeRuns: number;
  pendingApprovals: number;
}

export interface ProtocolMemoryStatus {
  decisions: number;
  /** Índice semántico disponible. */
  indexed: boolean;
  backend: 'sqlite-vec' | 'fallback' | 'none';
}

// ---------------------------------------------------------------------------
// M13 — la caja
// ---------------------------------------------------------------------------

/**
 * `unavailable`: no hay runtime de contenedores (o no responde, o hay un
 * contenedor con su nombre que no creó Stratum); `absent`: nunca se creó o se
 * borró con `box.reset`.
 */
export type ProtocolBoxState = 'unavailable' | 'absent' | 'stopped' | 'running';

export interface ProtocolBoxStatus {
  name: string;
  state: ProtocolBoxState;
  runtime: 'podman' | 'docker' | null;
  /** Con `unavailable`: por qué, para personas. */
  reason?: string;
  image: string;
  /** Salida a la red. */
  network: boolean;
  /** Existe con otra imagen o ajustes: `box.start` la recrea sin borrar su home. */
  outdated: boolean;
  /** `exec` admite `container:<name>` en las sesiones. */
  enabled: boolean;
  /** Carpeta del anfitrión que la caja ve en `/exchange`. */
  exchangeDir: string;
  /**
   * M15 — la caja tiene escritorio virtual (`box.desktop`; por defecto, sí con
   * la imagen de Stratum): hay `box.screen` y, con un modelo con visión, el
   * `companion` puede usar su pantalla. Ausente en un servidor anterior.
   */
  desktop?: boolean;
}

/** M15 — límites de `box.screen`: una captura cabe siempre en un mensaje. */
export const BOX_SCREEN_LIMITS = {
  /** Bytes del JPEG (antes de base64). Más grande: el servidor la reduce a la mitad. */
  maxBytes: 512 * 1024,
} as const;

/**
 * M15 — la pantalla de la caja en un momento dado, para que un cliente la
 * enseñe en solo lectura. La toma el servidor con órdenes fijas; no son las
 * capturas que ve el agente (esas no salen de su sesión).
 */
export interface ProtocolBoxScreen {
  mime: 'image/jpeg';
  /** JPEG en base64. */
  data: string;
  /** Dimensiones de la imagen (puede ser la mitad de la pantalla, por tamaño). */
  width: number;
  height: number;
  /** Dimensiones de la pantalla de la caja. */
  screenWidth: number;
  screenHeight: number;
  /** Cuándo se tomó, en ms desde la época. */
  takenAt: number;
}

// ---------------------------------------------------------------------------
// Navegador del agente de una sesión
// ---------------------------------------------------------------------------

/**
 * `unavailable`: la sesión no tiene navegador (o murió); `closed`: lo tiene y
 * no está abierto; `open`: abierto.
 */
export type ProtocolBrowserState = 'unavailable' | 'closed' | 'open';

export interface ProtocolBrowserStatus {
  state: ProtocolBrowserState;
  /**
   * Solo con `unavailable`: `disabled`, `not-found`, `peer-hosted`,
   * `not-supported` o `failed` (el navegador cayó y no vuelve en esta sesión).
   */
  reason?: string;
  /** Solo con `open`. La URL va sin credenciales y redactada. */
  url?: string;
  title?: string;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
}

/** Límites de `browser.screen`: una captura cabe siempre en un mensaje. */
export const BROWSER_SCREEN_LIMITS = { maxBytes: 512 * 1024 } as const;

/** Límites de `browser.navigate`. */
export const BROWSER_NAVIGATE_LIMITS = { urlChars: 2048 } as const;

/** Lo que una persona pide al navegador de una sesión desde un cliente. */
export const BROWSER_NAVIGATE_ACTIONS = ['goto', 'back', 'forward', 'reload'] as const;
export type ProtocolBrowserAction = (typeof BROWSER_NAVIGATE_ACTIONS)[number];

/**
 * La pestaña del navegador de una sesión, en JPEG, para enseñarla. La toma el
 * servidor con orden fija: no es la captura que ve el agente.
 */
export interface ProtocolBrowserScreen {
  mime: 'image/jpeg';
  /** JPEG en base64. */
  data: string;
  width: number;
  height: number;
  /** Cuándo se tomó, en ms desde la época. */
  takenAt: number;
}

// ---------------------------------------------------------------------------
// M16 — rutinas del asistente
// ---------------------------------------------------------------------------

export interface ProtocolRoutineLimits {
  maxIterations?: number;
  timeoutMinutes?: number;
}

export type ProtocolRoutineFireOutcome = 'started' | 'skipped-busy' | 'missed' | 'failed-to-start';

/** Un vencimiento (o disparo manual) de una rutina y qué pasó con él. */
export interface ProtocolRoutineFire {
  at: Timestamp;
  outcome: ProtocolRoutineFireOutcome;
  manual: boolean;
  sessionId?: string;
  runId?: string;
  error?: string;
}

/** Cómo acabó el último run de una rutina (solo en memoria del daemon: un reinicio lo olvida). */
export interface ProtocolRoutineResult {
  runId: string;
  sessionId: string;
  status: ProtocolRunStatus;
  endedAt?: Timestamp;
  /** Último mensaje del asistente en ese run, recortado, o `null`. */
  summary: string | null;
}

/**
 * M21 — un recordatorio del `companion` (PRD de Dot §23.11, *Recordatorios propios*).
 * Lo guarda el daemon; a su hora se entrega (`reminder.due` en la sesión del
 * `companion`, y Telegram si está emparejado) sin lanzar ningún run.
 */
export interface ProtocolReminder {
  id: string;
  /** El texto del aviso, tal como se escribió (corto; nunca va a los logs). */
  text: string;
  /** Cuándo vence. */
  dueAt: Timestamp;
  createdAt: Timestamp;
  /** Quién lo creó: `agent` (tool del `companion`) o `person` (CLI). Solo procedencia. */
  origin: 'agent' | 'person';
  status: 'pending' | 'delivered' | 'cancelled';
  /** Cuándo se entregó o se canceló. */
  endedAt?: Timestamp;
  /** Se entregó tarde (más de un minuto después de `dueAt`): el daemon estaba apagado. */
  late?: boolean;
}

/**
 * Topes de los recordatorios. Crear uno no se confirma (solo avisa a la persona),
 * así que se acota: texto corto, pendientes contados, y entre 1 minuto y 1 año.
 */
export const REMINDER_LIMITS = {
  textChars: 300,
  pending: 100,
  minLeadMs: 60_000,
  maxLeadMs: 366 * 86_400_000,
  /** Con más retraso que esto, la entrega es `late`. */
  lateAfterMs: 60_000,
  /** Lo entregado o cancelado se lista (y se guarda) durante este tiempo. */
  keepEndedMs: 7 * 86_400_000,
} as const;

/** M22 — topes de los vigilantes (PRD de Dot §23.11, M22 parte 1). */
export const WATCH_LIMITS = {
  watches: 20,
  nameChars: 60,
  /** Valores de una condición `state-is` / `state-is-not`. */
  stateValues: 10,
  /** «Durante al menos N minutos». */
  maxForMinutes: 1440,
  /** Descanso mínimo entre dos saltos, por defecto y máximo. */
  defaultCooldownMinutes: 30,
  maxCooldownMinutes: 7 * 1440,
  /** Fallos seguidos de la comprobación antes de avisar de que no puede mirar. */
  failuresBeforeNotice: 3,
  noticeChars: 500,
  /** Un valor de estado (`estado` de una comprobación, o uno de una condición). */
  stateChars: 64,
  /** Intervalo entre dos evaluaciones: el mínimo de la comprobación hasta un día. */
  maxIntervalSec: 86_400,
  /** Argumentos fijos de un vigilante, y largo de uno de texto. */
  args: 8,
  argChars: 500,
} as const;

/**
 * M22 — la condición de un vigilante: cerrada, sin expresiones libres. Todas
 * admiten «durante al menos N minutos» (`forMinutes`).
 */
export type ProtocolWatchCondition =
  | { kind: 'state-is' | 'state-is-not'; values: string[]; forMinutes?: number }
  | { kind: 'above' | 'below'; threshold: number; forMinutes?: number }
  | { kind: 'changes'; forMinutes?: number };

export type ProtocolWatchArgs = Record<string, string | number | boolean>;

/**
 * M22 — un vigilante tal como va por el protocolo (`watches.*`). Lo derivado
 * del estado guardado:
 *  - `firing`: saltó y la condición sigue cumpliéndose;
 *  - `health`: `failing` si avisó de que no puede mirar, `suspended` si avisó
 *    de que no se puede ni intentar; vuelve a `ok` con la siguiente comprobación
 *    que responde.
 */
export interface ProtocolWatch {
  id: string;
  name: string;
  connector: string;
  check: string;
  args: ProtocolWatchArgs;
  condition: ProtocolWatchCondition;
  intervalSec: number;
  cooldownMinutes: number;
  notifyResolved: boolean;
  status: 'active' | 'paused';
  /** Solo procedencia: `agent` (`propose_watch`, aprobado) o `person` (CLI). */
  origin: 'agent' | 'person';
  createdAt: Timestamp;
  firing: boolean;
  lastFiredAt: Timestamp | null;
  health: 'ok' | 'failing' | 'suspended';
  /**
   * Fase 4 — la rutina (M16) que lanza al saltar, con el aviso como contexto no
   * confiable. Corre con sus reglas; una rutina deshabilitada o quitada no se lanza.
   */
  routineId?: string;
}

/**
 * M22 — una comprobación del catálogo sobre la que se puede declarar un
 * vigilante (`checks` del manifiesto). `connectorEnabled` es informativo: un
 * vigilante sobre un conector apagado se crea, pero queda suspendido.
 */
export interface ProtocolWatchCheck {
  connector: string;
  connectorName: string;
  connectorEnabled: boolean;
  tool: string;
  summary: string;
  minIntervalSec: number;
  args: {
    name: string;
    type: 'string' | 'number' | 'integer' | 'boolean';
    required: boolean;
    description: string;
    enum?: string[];
    minimum?: number;
    maximum?: number;
  }[];
}

/**
 * M22 — un aviso de un vigilante. El texto lo compone el daemon con una
 * plantilla (nunca el LLM), con lo que vino del conector ya neutralizado.
 *  - `fired`: la condición pasó de falsa a verdadera.
 *  - `resolved`: volvió a falsa (solo si el vigilante lo pidió).
 *  - `failing`: la comprobación falló varias veces seguidas; no puede mirar.
 *  - `suspended`: sin caja de conectores, o con el conector desactivado o sin configurar.
 */
export interface ProtocolWatchNotice {
  watchId: string;
  name: string;
  kind: 'fired' | 'resolved' | 'failing' | 'suspended';
  text: string;
  at: Timestamp;
}

/** M23 — topes de un aviso de degradación (`health.notice`). */
export const HEALTH_LIMITS = {
  causeChars: 80,
  noticeChars: 500,
} as const;

/**
 * M23 — aviso de degradación del asistente: algo de lo que depende dejó de
 * funcionar sin que nadie mirara, o volvió a funcionar. Lo compone el daemon
 * con una plantilla (nunca el LLM) tras una comprobación propia, y se avisa una
 * vez por causa.
 *  - `cause`: estable para la misma causa (`connector:<id>:auth`,
 *    `connector:<id>:failing`, `box:image`). Es lo que no se repite.
 *  - `degraded`: empezó (credencial rechazada, conector que no responde, caja
 *    con una imagen anterior). `recovered`: una causa ya avisada volvió a ir.
 */
export interface ProtocolHealthNotice {
  cause: string;
  kind: 'degraded' | 'recovered';
  area: 'connectors' | 'box';
  /** El conector, con `area: 'connectors'`; si no, `null`. */
  connector: string | null;
  text: string;
  at: Timestamp;
}

export interface ProtocolRoutine {
  id: string;
  name: string;
  /** Texto del horario tal como se escribió (`parseSchedule`). */
  schedule: string;
  /** La definición que escribió la persona; viaja tal cual y no va a los logs. */
  prompt: string;
  model?: string;
  enabled: boolean;
  limits?: ProtocolRoutineLimits;
  createdAt: Timestamp;
  /**
   * Quién la creó: `person` (CLI, Dot) o `agent` (`propose_routine`, aprobada
   * por una persona). Solo procedencia. Ausente en las anteriores a saberlo.
   */
  origin?: 'person' | 'agent';
  nextFireAt: Timestamp | null;
  /** Por qué no tiene próximo vencimiento aun estando habilitada, o `null`. */
  scheduleError: string | null;
  /** Su sesión, si ya la tiene (se abre en el primer disparo). */
  sessionId: string | null;
  running: boolean;
  lastFire: ProtocolRoutineFire | null;
  lastResult: ProtocolRoutineResult | null;
}

// ---------------------------------------------------------------------------
// M18 — canales externos (Telegram)
// ---------------------------------------------------------------------------

/** Un usuario de Telegram tal como lo dice Telegram. El nombre no identifica: el id, sí. */
export interface ProtocolTelegramUser {
  userId: number;
  name: string;
  username?: string;
}

export interface ProtocolTelegramPaired extends ProtocolTelegramUser {
  pairedAt: Timestamp;
}

export type ProtocolTelegramState =
  /** Sin `stratum channels telegram setup`. */
  | 'not-configured'
  /** Configurado, con `channels.telegram.enabled: false`. */
  | 'disabled'
  /** `telegram.json` no valida: apagado hasta rehacer `setup`. */
  | 'invalid'
  /** `telegram.json` de un Stratum más nuevo: no se lee. */
  | 'newer'
  | 'running'
  /** Telegram rechaza el token: el sondeo está parado. */
  | 'unauthorized';

/** El canal de Telegram. **Nunca** lleva el token ni el código de emparejamiento. */
export interface ProtocolTelegramStatus {
  state: ProtocolTelegramState;
  bot: { id: number; username: string } | null;
  paired: ProtocolTelegramPaired[];
  /** Emparejamiento en curso (`channels.pairBegin`), o `null`. */
  pairing: { expiresAt: Timestamp; candidate: ProtocolTelegramUser | null } | null;
  /** Último fallo del sondeo; se borra con el siguiente que sale bien. */
  lastError: { kind: string; message: string; at: Timestamp } | null;
  lastPollAt: Timestamp | null;
}

export interface ProtocolChannelsStatus {
  telegram: ProtocolTelegramStatus;
}

// ---------------------------------------------------------------------------
// M20 — conectores del asistente (`companion`)
// ---------------------------------------------------------------------------

export interface ProtocolConnectorTool {
  name: string;
  /** Solo lee: no pide confirmación. El resto se confirma cada vez (o con una concesión). */
  readOnly: boolean;
  summary: string;
}

/** Un conector del catálogo de este Stratum, con su estado. */
export interface ProtocolConnector {
  id: string;
  version: string;
  name: string;
  description: string;
  /** A qué se conecta. Informativo: la caja de conectores tiene salida a internet. */
  hosts: string[];
  /**
   * Lo que pide además (claves, tokens, la URL de un servicio: fase 4). Solo el
   * nombre, para qué y si ya está configurado; nunca un valor. Se configura
   * solo con `stratum connectors setup <id>` (por terminal, sin eco).
   */
  needs: { name: string; description: string; configured: boolean }[];
  tools: ProtocolConnectorTool[];
  enabled: boolean;
  enabledAt: Timestamp | null;
}

/** La caja de conectores (`stratum-box-<n>-connectors`). */
export interface ProtocolConnectorsBox {
  state: 'unavailable' | 'absent' | 'stopped' | 'running';
  reason: string | null;
}

export interface ProtocolConnectorsList {
  connectors: ProtocolConnector[];
  box: ProtocolConnectorsBox;
  /** `connectors.json` no se puede reescribir (de un Stratum más nuevo, o dañado). */
  readOnly: boolean;
}

// ---------------------------------------------------------------------------
// M11 — conversación duradera, contexto activo y memoria de sesión
// ---------------------------------------------------------------------------

/** Límites de `sessions.history`: una página cabe siempre en un mensaje. */
export const HISTORY_LIMITS = {
  /** Mensajes de una página. */
  pageMessages: 100,
  /** Bytes de una página serializada: lo antiguo de la página se deja para la siguiente. */
  pageBytes: 768 * 1024,
} as const;

/**
 * Una página de la conversación **guardada** de una sesión: los mismos
 * `ProtocolChatMessage` (mismos ids) que la foto, también los que la foto ya no
 * lleva. En orden cronológico; `hasMore` dice si hay anteriores.
 */
export interface ProtocolHistoryPage {
  messages: ProtocolChatMessage[];
  hasMore: boolean;
  /** Mensajes guardados en total. */
  total: number;
}

/** Topes del contexto activo por capa, en tokens. */
export interface ProtocolContextBudgets {
  recent: number;
  sessionMemory: number;
  projectMemory: number;
  globalMemory: number;
  /** Fracción del presupuesto de entrada a partir de la que se compacta. */
  compactAt: number;
  /** Fracción que se busca tras compactar. */
  target: number;
}

/**
 * Lo que recibiría el modelo ahora, por capas, en tokens **estimados**
 * (`estimated: true`): no es un `usage` del backend.
 */
export interface ProtocolContextBreakdown {
  window: number;
  reserveOutput: number;
  usableInput: number;
  input: number;
  system: number;
  tools: number;
  globalMemory: number;
  projectMemory: number;
  sessionMemory: number;
  recent: number;
  activeMessages: number;
  estimated: boolean;
  budgets: ProtocolContextBudgets;
}

export interface ProtocolConversationStats {
  /** Mensajes de la conversación para personas guardados (los de `sessions.history`). */
  storedMessages: number;
  /** Mensajes del historial del agente guardados. */
  storedAgentMessages: number;
  /** Mensajes de la conversación en el contexto activo. */
  activeMessages: number;
  compactions: number;
  lastCompactionAt: Timestamp | null;
  /** Por qué se aplazó la última compactación, si se aplazó. */
  lastCompactionError: string | null;
  compacting: boolean;
}

export type ProtocolMemoryItemKind =
  | 'fact'
  | 'decision'
  | 'constraint'
  | 'preference'
  | 'task'
  | 'result'
  | 'entity';

export interface ProtocolSessionMemoryStats {
  /** ¿Compacta esta sesión a su memoria de sesión? */
  enabled: boolean;
  version: number;
  updatedAt: Timestamp | null;
  hasSummary: boolean;
  /** Entradas vigentes por clase. */
  items: Record<ProtocolMemoryItemKind, number>;
}

/** `sessions.context`: observabilidad del contexto de una sesión. */
export interface ProtocolContextReport {
  sessionId: string;
  /** `null` si la sesión está recuperada pero aún sin montar (sin su primer turno). */
  context: ProtocolContextBreakdown | null;
  conversation: ProtocolConversationStats | null;
  memory: ProtocolSessionMemoryStats | null;
}

/** Una entrada de la memoria de sesión, con su procedencia. */
export interface ProtocolMemoryItem {
  id: string;
  kind: ProtocolMemoryItemKind;
  key: string;
  text: string;
  status: 'active' | 'superseded' | 'done' | 'conflict';
  /** Ids de las entradas del historial del agente de las que sale (hasta 50). */
  sources: string[];
  supersedes?: string;
  supersededBy?: string;
  updatedAt: Timestamp;
}

/**
 * `sessions.memory`: la memoria de **esa** sesión. Es contexto derivado de la
 * conversación: puede contener lo que contenía la conversación.
 */
export interface ProtocolSessionMemory {
  version: number;
  updatedAt: Timestamp | null;
  summary: {
    text: string;
    sourceCount: number;
    firstSource: string | null;
    lastSource: string | null;
  } | null;
  items: ProtocolMemoryItem[];
  sourceCursor: string | null;
  /**
   * Lo heredado de la conversación anterior, archivada al empezar esta (cierre
   * de M14). Ausente o `null`: nada. Con `pending`, aún puede cambiar.
   */
  inherited?: ProtocolInheritedMemory | null;
}

/** Lo que una conversación heredó de la anterior: de solo lectura, con procedencia. */
export interface ProtocolInheritedMemory {
  fromSessionId: string;
  archivedAt: Timestamp | null;
  summary: string | null;
  /** La anterior aún se está compactando: lo que hay es provisional. */
  pending?: boolean;
  items: Array<{
    kind: ProtocolMemoryItem['kind'];
    key: string;
    text: string;
    conflict?: boolean;
    /** La sesión de la que salió la entrada y cuántas entradas de su conversación la sostienen. */
    origin: { sessionId: string; sourceCount: number };
  }>;
}

/** La sección en la que un inspector muestra un `type`: él mismo si lo es, y si no, `topic`. */
export function memorySectionOf(type: string): ProtocolMemorySection {
  return (PROTOCOL_MEMORY_SECTIONS as readonly string[]).includes(type)
    ? (type as ProtocolMemorySection)
    : 'topic';
}

/**
 * M19 — agrupa recuerdos por sección para un inspector, en el orden de
 * `PROTOCOL_MEMORY_SECTIONS` y sin secciones vacías. Un tipo que no es una
 * sección (un servidor anterior, un tipo de código) va a `topic`, como en el
 * daemon (B2). Dentro de cada sección se conserva el orden recibido.
 */
export function groupDecisionsBySection<T extends { type: string }>(
  decisions: readonly T[],
): Array<{ section: ProtocolMemorySection; items: T[] }> {
  const groups = new Map<ProtocolMemorySection, T[]>();
  for (const d of decisions) {
    const section = memorySectionOf(d.type);
    const list = groups.get(section);
    if (list) list.push(d);
    else groups.set(section, [d]);
  }
  return PROTOCOL_MEMORY_SECTIONS.filter((s) => groups.has(s)).map((section) => ({
    section,
    items: groups.get(section)!,
  }));
}

// ---------------------------------------------------------------------------
// Modo código de Desktop — cambios del working tree de una sesión (`git.*`)
// ---------------------------------------------------------------------------

/**
 * Topes de `git.changes`: como mucho `files` entradas y `bytes` de rutas en
 * total (una respuesta cabe siempre en un mensaje). Lo que no cabe se recorta
 * (`truncated`); los totales siguen siendo los reales.
 */
export const GIT_CHANGES_LIMITS = {
  files: 500,
  bytes: 512 * 1024,
} as const;

/**
 * Tope de `git.diff`: bytes del diff tal como viaja (texto ya escapado en
 * JSON). Por encima se recorta en un límite de línea (`truncated`).
 */
export const GIT_DIFF_LIMITS = {
  bytes: 256 * 1024,
} as const;

export type ProtocolChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

/** Un fichero cambiado respecto a `HEAD`. `path`, relativa a la raíz del repo. */
export interface ProtocolWorkingTreeChange {
  path: string;
  added: number;
  deleted: number;
  status: ProtocolChangeStatus;
  /** Sin líneas que contar (binario, o demasiado grande para leerlo). */
  binary?: boolean;
}

/**
 * El working tree del `cwd` de una sesión, como lo ve git. `isRepo: false` si
 * no es un repo (o git no está). `files`/`added`/`deleted` son los totales
 * reales aunque `changes` venga recortada (`truncated`).
 */
export interface ProtocolChangesSummary {
  isRepo: boolean;
  files: number;
  added: number;
  deleted: number;
  changes: ProtocolWorkingTreeChange[];
  truncated: boolean;
}

/**
 * El diff unificado de un fichero frente a `HEAD` (un untracked, entero como
 * añadido), con los secretos ya redactados. `binary`: no hay texto que enseñar
 * (`diff` vacío).
 */
export interface ProtocolFileDiff {
  diff: string;
  truncated: boolean;
  binary: boolean;
}

// ---------------------------------------------------------------------------
// Modo código de Desktop — inspección de una sesión (`sessions.inspect`)
// ---------------------------------------------------------------------------

/** Topes de `sessions.inspect`: lo que pase de aquí se recorta y se dice. */
export const INSPECT_LIMITS = {
  tools: 1_000,
  profiles: 64,
  environments: 128,
  patterns: 64,
  mcpServers: 128,
  plugins: 128,
  reasonChars: 500,
} as const;

/** Un perfil de sesión (`code`, `infra`, `full` o de la config) y su regla de tools. */
export interface ProtocolSessionProfileInfo {
  name: string;
  description: string;
  /** `null`: todas. Admite globs (`mcp__*`). */
  allowedTools: string[] | null;
  hiddenTools: string[];
  source: 'builtin' | 'config';
}

/** Un entorno definido en la config de la sesión, con sus reglas ya resueltas. */
export interface ProtocolInspectedEnvironment {
  name: string;
  tier: 'production' | 'staging' | 'development';
  policy: 'allow' | 'ask' | 'confirm-always';
  requirePlan: boolean;
  readOnly: boolean;
  confirmation: 'typed' | 'simple';
  /** Patrones de target (`ssh:prod-*`, `container:caja`). */
  match: string[];
}

export interface ProtocolInspectedMcpServer {
  name: string;
  status: string;
  /** Tools que el server anuncia (no todas tienen por qué estar registradas). */
  tools: number;
}

export interface ProtocolInspectedPlugin {
  id: string;
  source: string;
  /** Manejadores por hook (`tool.before: 2`). */
  hooks: Record<string, number>;
}

/**
 * Cómo está montada una sesión **ahora**: lo que la CLI enseña con `/profile`,
 * `/tools`, `/env` y `/plugins`. Solo lectura y solo de una sesión viva del
 * daemon; no lleva rutas, comandos ni configuración de servers o plugins.
 */
export interface ProtocolSessionInspection {
  /** `null` en una sesión de un agente embebido: no tiene perfil de sesión. */
  profile: {
    /** Lo pedido (`auto`, `code`…). */
    requested: string;
    /** El resuelto. */
    active: string;
    /** Solo con `auto`: qué infraestructura se vio. */
    detection?: { detected: boolean; reasons: string[] };
    available: ProtocolSessionProfileInfo[];
  } | null;
  /** Las tools que el modelo recibiría en un turno normal empezado ahora, en orden. */
  tools: { name: string; source: 'builtin' | 'mcp' }[];
  mcp: ProtocolInspectedMcpServer[];
  plugins: {
    enabled: boolean;
    loaded: ProtocolInspectedPlugin[];
    skipped: { id?: string; reason: string }[];
  };
  environments: ProtocolInspectedEnvironment[];
  /** Algo se recortó a `INSPECT_LIMITS`. */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Modo código de Desktop — pregunta lateral, turnos deshacibles y STRATUM.md
// ---------------------------------------------------------------------------

/** Topes de `sessions.ask` (la pregunta lateral, `/btw`). */
export const ASK_LIMITS = { questionChars: 4_000, answerChars: 64_000 } as const;

/** Topes de `sessions.init` (`/init [foco]`). */
export const INIT_LIMITS = { focusChars: 4_000 } as const;

/** Topes de `sessions.turns`: los turnos que `sessions.revert` admite y sus rutas. */
export const TURNS_LIMITS = { turns: 20, paths: 50 } as const;

/** Tope de cada documento de `memory.documents`. */
export const MEMORY_DOCUMENT_LIMITS = { chars: 64_000 } as const;

/**
 * Un turno con cambios de ficheros que se puede deshacer (`/rewind`). Su
 * posición en la lista (el más reciente primero) más uno es el `turns` de
 * `sessions.revert` que deshace desde él hasta ahora.
 */
export interface ProtocolUndoableTurn {
  /** Contador por sesión: solo cuentan los turnos con cambios. */
  turn: number;
  /** ISO 8601. */
  startedAt: string;
  endedAt: string;
  /** Hasta `TURNS_LIMITS.paths`; `totalFiles` dice cuántos son. */
  files: {
    path: string;
    status: 'added' | 'modified' | 'deleted';
    additions?: number;
    deletions?: number;
  }[];
  totalFiles: number;
  /** Ficheros sin copia (demasiado grandes): no se pueden restaurar. */
  skipped: number;
}

/** Un `STRATUM.md`, redactado y recortado a `MEMORY_DOCUMENT_LIMITS.chars`. */
export interface ProtocolMemoryDocument {
  content: string;
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// M23 — diagnóstico del `companion` (`doctor.run`, `docs/protocol.md` §33)
// ---------------------------------------------------------------------------

/**
 * `ok`: bien. `warn`: funciona a medias o algo dejará de funcionar. `fail`: no
 * funciona. `off`: apagado por configuración (no es un fallo).
 */
export type ProtocolDoctorStatus = 'ok' | 'warn' | 'fail' | 'off';

export type ProtocolDoctorArea =
  | 'daemon'
  | 'box'
  | 'connectors'
  | 'telegram'
  | 'model'
  /** M25 — notas de voz (revisión 2). */
  | 'voice'
  | 'data';

/**
 * Una comprobación. Solo describe: nada de lo que dice se ejecuta solo. `fix`
 * es lo que puede hacer la persona (una orden o un paso), nunca una acción del
 * servidor. Nunca lleva un secreto, un token ni una URL con credenciales.
 */
export interface ProtocolDoctorCheck {
  /** Estable entre versiones (`box.state`, `connector.google`…). */
  id: string;
  area: ProtocolDoctorArea;
  status: ProtocolDoctorStatus;
  title: string;
  detail: string | null;
  fix: string | null;
}

export interface ProtocolDoctorReport {
  checkedAt: Timestamp;
  checks: ProtocolDoctorCheck[];
}

/** Límites de `doctor.run`: un informe cabe siempre en un mensaje. */
export const DOCTOR_LIMITS = {
  checks: 64,
  idChars: 80,
  titleChars: 160,
  textChars: 600,
} as const;
