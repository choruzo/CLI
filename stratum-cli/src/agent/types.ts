import type { ZodTypeAny } from 'zod';
import type { ModelVision, StratumConfig } from '../config/schema.js';
import type { SkillRegistry } from '../skills/registry.js';
import type { IProvider } from '../providers/base.js';
import type { FileStateTracker } from '../tools/fs/file-state.js';
import type { TraceScope } from '../trace/recorder.js';
import type { JobManager } from '../jobs/manager.js';
import type { RuntimeInbox } from './inbox.js';
import type { PauseController, SafePointGate } from './pause.js';
import type { UserImage } from './user-images.js';
import type { PluginHost } from '../plugins/host.js';
import type { PluginAgentRef } from '../plugins/api.js';
import type { BrowserManager } from '../browser/manager.js';
import type {
  DestructiveDecision,
  Plan,
  QuestionAnswer,
  QuestionItem,
  SubagentResult,
  TokenStatus,
  ToolBlockSource,
} from './events.js';

// Tipos del evento y de sus datos: viven en `events.ts` (sin dependencias, lo
// importa el webview de Stratum Desktop) y se re-exportan desde aquí.
export type {
  AgentEvent,
  DecisionEntry,
  DestructiveDecision,
  Plan,
  PlanStep,
  PlanStepStatus,
  QuestionAnswer,
  QuestionItem,
  QuestionOption,
  SubagentResult,
  SubagentStatus,
  TodoItem,
  TodoStatus,
  TokenStatus,
  ToolBlockSource,
} from './events.js';

export type PlanDecision = { decision: 'approve'; plan: Plan } | { decision: 'reject' };

export type AgentMode = 'normal' | 'plan' | 'execute';

// ---------------------------------------------------------------------------
// Hito 8 — Multi-agente (§12.16)
// ---------------------------------------------------------------------------

/** Presupuesto de un subagente. maxIterations/timeoutMs son límites duros; maxTokens best-effort. */
export interface SubagentBudget {
  /** Tope de iteraciones del loop hijo (límite duro, siempre disponible). */
  maxIterations: number;
  /** Best-effort: solo si el backend devuelve usage; si no, se ignora (§12.16). */
  maxTokens?: number;
  /** Pared de tiempo → AbortSignal (límite duro, siempre disponible). */
  timeoutMs?: number;
}

/**
 * Perfil de agente (configuración, no clase). Cargado desde un fichero markdown
 * con frontmatter YAML en ~/.stratum/agents/ o <projectRoot>/.stratum/agents/.
 * El perfil `general` viene embebido por defecto.
 */
/**
 * Cómo puede usarse un perfil (Hito 15). `subagent` (default): solo se delega
 * (`delegate_task`, `@perfil`, `run --delegate`). `primary`: solo como agente
 * principal (`/agent`, `run --agent`). `all`: ambas.
 */
export type ProfileMode = 'primary' | 'subagent' | 'all';

/** De dónde salió un perfil (Hito 15): para `/agents` y `stratum agents list`. */
export interface ProfileSource {
  scope: 'builtin' | 'plugin' | 'global' | 'project';
  /** Fichero del perfil. Ausente en el builtin. */
  path?: string;
}

export interface AgentProfile {
  name: string;
  /** Cuándo usar el perfil (Hito 15). Alimenta el índice `# Agent profiles`. */
  description?: string;
  /** Default `subagent` cuando se omite (ver `profileMode`). */
  mode?: ProfileMode;
  source?: ProfileSource;
  /**
   * El frontmatter declaró `budget` (Hito 15). `budget` siempre llega relleno
   * con defaults, así que sin esto no se puede avisar de que como agente
   * principal el presupuesto del perfil no se aplica.
   */
  budgetDeclared?: boolean;
  /**
   * Lo que el frontmatter declaró de `budget`, sin defaults: lo que falte lo
   * pone la config (`agents.subagentTimeoutMs`/`subagentMaxIterations`) al
   * lanzar el subagente (`resolveSubagentBudget`).
   */
  declaredBudget?: Partial<SubagentBudget>;
  /**
   * Tools permitidas al subagente. `null` = hereda todas (salvo delegate_task,
   * filtrado por construcción para forzar profundidad = 1).
   */
  allowedTools: string[] | null;
  /** El triaje de serie solo observa, incluso cuando lo delega un padre con escritura. */
  readOnly?: boolean;
  /** Provider (alias en .stratumrc.json) para el subagente. undefined = default. */
  provider?: string;
  /** Modelo para el subagente. undefined = el del provider. */
  model?: string;
  /** Política destructiva por defecto del perfil. undefined = hereda la del padre. */
  destructivePolicy?: DestructivePolicy;
  /** Presupuesto por defecto del perfil. */
  budget: SubagentBudget;
  /** Cuerpo del fichero del perfil: se inyecta envolviendo la task (no en system-prompt.ts). */
  systemPromptFragment: string;
}

export interface SubagentTask {
  id: string; // sub_YYYYMMDD_HHMMSS_<rnd>
  task: string;
  profile: string; // nombre de perfil resuelto
  context?: string[]; // rutas de ficheros (no contenidos)
  budget: SubagentBudget;
}

/**
 * Forma mínima del router que el loop hijo necesita (la cumple `ProviderRouter`
 * estructuralmente). Permite inyectar un router de prueba en `runSubagent`.
 */
export interface SubagentRouter {
  getActive(): IProvider;
  readonly model: string;
  readonly providerName: string;
  readonly contextWindow: number;
  readonly hasFallback: boolean;
  advanceProvider(): { name: string; model: string; primaryRetry?: boolean } | null;
  switchModel(model: string): void;
}

// ---------------------------------------------------------------------------
// Hito 13 — Contabilidad de tokens con estado explícito (P3 de `gentle-pi`)
// ---------------------------------------------------------------------------

export interface TokenAccounting {
  status: TokenStatus;
  /** Solo presente con `status: 'reported'`. Nunca se estima. */
  tokens?: number;
}

export interface AssistantToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: AssistantToolCall[];
  tool_call_id?: string;
  name?: string;
}

export type DestructivePolicy = 'ask' | 'allow' | 'deny';

export interface ConfirmRequest {
  callId: string;
  toolName: string;
  description: string;
  /**
   * Hito 17 — confirmación con nombre (entorno con `confirmation: typed`). Para
   * aprobar hay que teclear exactamente este texto (el alias del target). Una
   * UI que no sepa pedirlo debe denegar: un sí/no por reflejo es justo lo que
   * esta confirmación existe para evitar.
   */
  confirmPhrase?: string;
  /** Target que la llamada cambia (`local`, `ssh:<alias>`), cuando una regla de entorno lo fija. */
  target?: string;
  /** Hito 17 — entorno del target que la llamada cambia, para pintarlo en la confirmación. */
  environment?: { name: string; tier: 'production' | 'staging' | 'development' };
  /**
   * Hito 17 — la confirmación viene de un entorno `confirm-always`: el
   * allow-all no se ofrece (y si se devuelve, cuenta solo para esta llamada).
   */
  forced?: boolean;
  /**
   * M17 — se puede aprobar con una concesión temporal: lo decide el dispatcher
   * (ni forzada, ni con frase, ni más de un target, y la sesión las admite).
   */
  grantable?: boolean;
}

/** M17 — concesión vigente que cubre una llamada (`host/approval-grants.ts`). */
export interface GrantMatch {
  id: string;
  minutes: number;
  /** Reloj de pared del anfitrión: orientativo. */
  expiresAt: number;
}

/**
 * M17 — las concesiones temporales de la sesión, vistas desde el dispatcher.
 * Las crea y las guarda el anfitrión; el runtime solo pregunta.
 */
export interface ApprovalGrantLookup {
  /** `false`: la sesión no admite concesiones (la de una rutina). */
  readonly enabled: boolean;
  /** La concesión vigente para esa tool y target, o `null`. Nunca lanza. */
  match(tool: string, target: string | undefined): GrantMatch | null;
}

/**
 * Puente con el language server de la sesión (UX-2b). Devuelve los diagnósticos
 * **ya formateados** para el modelo, o `null` si no hay nada que decir. No
 * lanza: un fallo auxiliar no puede convertir una edición correcta en error.
 */
export interface DiagnosticsProvider {
  diagnose(absPath: string, text: string, signal?: AbortSignal): Promise<string | null>;
}

export interface ToolContext {
  signal: AbortSignal;
  cwd: string;
  /** Id de la llamada que se ejecuta (lo pone el dispatcher). */
  callId?: string;
  /**
   * Variables de entorno de la sesión, para las tools que lanzan procesos
   * locales. Ausente → las del proceso. Nunca se registra ni se devuelve.
   */
  env?: Readonly<NodeJS.ProcessEnv>;
  config: StratumConfig;
  /** Id de la sesión activa, cuando lo hay. Lo usa el log de auditoría SSH (§12.14). */
  sessionId?: string;
  allowDestructive?: boolean;
  destructivePolicy?: DestructivePolicy;
  confirmDestructive?: (req: ConfirmRequest) => Promise<DestructiveDecision>;
  /**
   * M17 — concesiones temporales de la sesión. Ausente = ninguna: la llamada
   * se pregunta como siempre.
   */
  approvalGrants?: ApprovalGrantLookup;
  /**
   * Hito 17 — sesión read-only (§12.18): toda llamada que cambie algo se veta en
   * el dispatcher antes de confirmar, y ninguna política la levanta.
   */
  readOnly?: boolean;
  /** Durante un incidente, nunca sustituir un servidor por el host local. */
  diagnosisTargets?: readonly string[];
  /** Verificación pasiva iniciada por la CLI. No se ofrece como argumento al modelo. */
  verifyObservation?: boolean;
  /**
   * Stratum Desktop D2 (16.2) — espacio de trabajo al que se confinan las tools
   * de fichero. Presente → toda ruta se resuelve contra `root` y la que quede
   * fuera por `realpath` se veta en `preflight` (ver `tools/fs/confine.ts`), y
   * `cwd` es `root`. Ausente (la CLI) → nada cambia.
   */
  workspace?: WorkspaceConfinement;
  /**
   * Versión de cada fichero que el agente vio por última vez. `read_file` la
   * registra y `write_file` se niega a sobrescribir un fichero que cambió desde
   * entonces (`tools/fs/file-state.ts`). Ausente → sin comprobación.
   */
  fileState?: FileStateTracker;
  /**
   * Traza de la sesión. Las tools no la usan: es del `ToolDispatcher`, que anota
   * en ella confirmaciones y vetos (no son `AgentEvent`, así que de otro modo
   * no quedarían registrados).
   */
  trace?: TraceScope;
  /**
   * Jobs en segundo plano de la sesión (`exec` con `background: true` y las
   * tools `*_job*`). Ausente → la sesión no los ofrece (Stratum Desktop).
   */
  jobs?: JobManager;
  /** Scope de quien llama dentro de la sesión: `main` o el id del subagente. */
  jobScope?: string;
  /**
   * Pausa cooperativa del run (`agent/pause.ts`). El dispatcher la consulta en
   * su punto seguro: entre la fase de confirmación y la ejecución. Una tool no
   * la usa: lo que ya empezó termina.
   */
  pause?: SafePointGate;
  /**
   * ¿Llegó un mensaje del usuario que deja sin efecto las llamadas aún no
   * ejecutadas? Devuelve el texto del rechazo, o `null`. El dispatcher lo
   * consulta al salir de una pausa: lo que una persona aprobó antes de ese
   * mensaje no se ejecuta por delante de él. Lo aporta el loop del agente
   * principal (el steering es suyo); ausente → nunca.
   */
  supersededBySteering?: () => string | null;
  /**
   * Skills de la sesión: el conjunto cerrado que sirve `read_skill`. Ausente →
   * la sesión no tiene skills.
   */
  skills?: SkillRegistry;
  /**
   * Diagnósticos del language server tras editar (UX-2b). `edit_file` y
   * `write_file` lo llaman después de escribir y anexan el texto que devuelva.
   * Ausente → las ediciones se comportan como siempre.
   */
  diagnostics?: DiagnosticsProvider;
  /**
   * PL1 — plugins de la sesión. El dispatcher les pide vetos (`tool.before`,
   * antes de las guardas y de toda confirmación) y anotaciones (`tool.after`).
   * Ausente → como sin plugins. Los subagentes heredan el del padre.
   */
  plugins?: PluginHost;
  /** Quién hace las llamadas, para los hooks de plugin. Ausente → el principal. */
  pluginAgent?: PluginAgentRef;
  /**
   * M15 — visión del modelo que hace las llamadas (`models.<id>.vision`).
   * Ausente → sin visión: las tools `screen_*` se niegan a ejecutar.
   */
  vision?: ModelVision;
  /**
   * Navegador de la sesión (`src/browser/`). Solo el agente principal de una
   * sesión `coding` o `assistant` lo tiene; ausente → las tools `browser_*` se
   * vetan en `preflight`.
   */
  browser?: BrowserManager;
}

/** Espacio de trabajo de una conversación del modo Chat (D2). */
export interface WorkspaceConfinement {
  /** Raíz absoluta. Ninguna tool de fichero lee ni escribe fuera de ella. */
  root: string;
  /** Subcarpetas de primer nivel de solo lectura (`inputs`: los originales subidos). */
  readOnly?: string[];
  /**
   * Si se da, las únicas subcarpetas de primer nivel donde se puede escribir;
   * la raíz y sus ficheros sueltos (`.workspace.json`) quedan fuera.
   */
  writable?: string[];
}

/**
 * M15 — una captura de pantalla que devuelve una tool `screen_*`. Viaja junto
 * al resultado hasta el loop, que decide si va al modelo (solo las últimas y
 * solo a un modelo con visión). Nunca entra en el historial, ni en la traza, ni
 * en los logs, ni en eventos: no se puede redactar.
 */
export interface ToolImage {
  mime: 'image/png';
  /** PNG en base64. */
  data: string;
  width: number;
  height: number;
  /** Tamaño del PNG en bytes. */
  bytes: number;
  /** sha256 del PNG, en hex. */
  sha256: string;
}

/**
 * M18 parte 6E — una imagen que `send_image` enseña en el chat. Ya copiada al
 * almacén de compartidas (`images/shared.ts`): aquí solo su id y metadatos. El
 * `caption` es texto del modelo y se redacta como la salida de la tool.
 */
export interface SharedImageRef {
  id: string;
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  bytes: number;
  caption?: string;
}

export type ToolResult =
  | { ok: true; output: string; image?: ToolImage; shared?: SharedImageRef; document?: string }
  | {
      ok: false;
      error: string;
      recoverable: boolean;
      /**
       * Hito 16 — `false` si el error no es un fallo de la tool sino un resultado
       * legítimo de lo que ejecutó (un `grep` sin coincidencias sale con 1). No
       * consume reintento (§12.3) ni rompe la racha de fallos. Default `true`.
       */
      countsAsFailure?: boolean;
      /** Hito 16 — la operación llegó a ejecutarse (el write-log la sigue contando). */
      executed?: boolean;
      /** El dispatcher la vetó antes de ejecutarla (y lo anotó en la traza). */
      blocked?: ToolBlockSource;
    };

export interface ToolDefinition {
  name: string;
  description: string;
  schema: ZodTypeAny;
  destructive?: boolean;
  serialized?: boolean;
  timeout?: number;
  rawParameters?: Record<string, unknown>;
  /**
   * Veto inapelable (Hito 11, capa 1 y 3-blocked de las guardas). El dispatcher
   * lo evalúa ANTES de la fase de confirmación: devolver un `ToolResult` de
   * error aborta la call sin preguntar al usuario y sin que `--allow-destructive`
   * ni el allow-all de sesión puedan levantarlo. `null` = la call sigue su curso.
   */
  preflight?(params: unknown, ctx: ToolContext): ToolResult | null;
  isDestructive?(params: unknown, ctx: ToolContext): boolean;
  /**
   * La llamada hay que confirmarla **siempre**, diga lo que diga la política
   * de la sesión: ni `--allow-destructive`, ni el allow-all, ni
   * `tools.confirmDestructive: false` la saltan, y sin nadie que conteste se
   * bloquea (como un entorno `confirm-always`). Si lanza, cuenta como `true`.
   */
  confirmAlways?(params: unknown, ctx: ToolContext): boolean;
  /**
   * M27 — el texto de su confirmación, en vez de `describeCall` (el resumen de
   * 120). Lo usa una tool forzada de un conector para enseñar sus argumentos
   * enteros. Recibe los argumentos ya redactados estructuralmente; el
   * dispatcher redacta además el texto.
   */
  describeConfirmation?(params: unknown): string;
  /**
   * Hito 16 — la tool resuelve por sí misma cuando se cancela (mata su proceso
   * y devuelve un resultado `cancelled`). El dispatcher no compite con el abort
   * y solo impone una red de seguridad de unos segundos.
   */
  structuredCancellation?: boolean;
  execute(params: unknown, ctx: ToolContext): Promise<ToolResult>;
}

export interface ToolCallReady {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface RunOptions {
  signal?: AbortSignal;
  /** Síntoma explícito. Abre un incidente local antes de la primera petición. */
  diagnose?: string;
  /** Límites impuestos por el turno humano, también en perfiles delegados. */
  diagnosisScope?: import('./diagnosis-scope.js').DiagnosisScope;
  /** Ámbito de un diagnóstico delegado. [] exige indicar el destino cuando hay inventario. */
  diagnosisTargets?: readonly string[];
  /**
   * M20 — lo que quien aloja la sesión prepara al empezar el turno, ya
   * anunciado (`turn_started`) y antes de la primera petición al modelo: el
   * `companion` monta ahí sus conectores. No debe lanzar.
   */
  beforeTurn?: () => Promise<void>;
  /**
   * Imágenes que el usuario adjuntó a la entrada de este turno, ya cargadas
   * (`images/store.ts`). Solo las lee `StratumAgent.run`: deja su marca en el
   * mensaje y las guarda en el buffer de la sesión.
   */
  images?: readonly UserImage[];
  /** Id de la sesión activa; se propaga al `ToolContext` para la auditoría SSH. */
  sessionId?: string;
  allowDestructive?: boolean;
  destructivePolicy?: DestructivePolicy;
  onConfirmDestructive?: (req: ConfirmRequest) => Promise<DestructiveDecision>;
  /** M17 — concesiones temporales de la sesión; se propagan a los subagentes. */
  approvalGrants?: ApprovalGrantLookup;
  /**
   * Hito 17 — modo read-only (`--read-only`, `/readonly`). Se propaga al
   * `ToolContext` y a los subagentes: un hijo nunca puede escribir por el padre.
   */
  readOnly?: boolean;
  /**
   * Hito 17 — el turno trabaja bajo un plan aprobado aunque el loop no esté en
   * modo `execute` (un subagente delegado desde la Fase 3). Satisface
   * `requirePlan` de los entornos.
   */
  planApproved?: boolean;
  compressionMode?: 'normal' | 'conservative';
  mode?: AgentMode;
  onApprovePlan?: (plan: Plan) => Promise<PlanDecision>;
  /**
   * Gate de la tool `question` (Hito 2.5, F7). El loop la intercepta, pausa y
   * espera aquí las respuestas del usuario. `null` = no hay usuario disponible
   * (CI/piped sin TTY) o el usuario omitió la tanda: el loop se lo dice al
   * agente para que continúe con supuestos razonables. Sin callback → `null`.
   */
  onAskQuestions?: (questions: QuestionItem[]) => Promise<QuestionAnswer[] | null>;
  plan?: Plan;
  onPlanPersist?: (plan: Plan, done: boolean) => void;
  /** Cuando true, el plan fue inyectado como preámbulo de reanudación; el loop no lo re-inyecta. */
  isResumePlan?: boolean;
  /**
   * Override del tope de iteraciones para este run (Hito 8). Lo usan los
   * subagentes para aplicar el `maxIterations` de su presupuesto en vez del
   * global de config. Si se omite, se usa `config.agent.maxIterations`.
   */
  maxIterations?: number;
  /**
   * Factory de router para los subagentes que lance este turno (Hito 8). Cuando
   * se omite, `runSubagent` construye su propio `ProviderRouter` desde la config.
   * Punto de inyección para tests; en producción no se pasa.
   */
  makeSubagentRouter?: (profile: AgentProfile) => SubagentRouter;
  /**
   * Tope de tokens acumulados para este run (Hito 8B, best-effort). Solo se aplica
   * si el backend devuelve `usage`; si no, se ignora y el control recae en
   * `maxIterations` + `timeoutMs` (§12.16). Lo usan los subagentes con su
   * `budget.maxTokens`. Al superarse, el loop cierra con `stopReason: 'budget_tokens'`.
   */
  maxTokens?: number;
  /**
   * Persistencia de subagentes (Hito 8B, §12.16). El loop padre la invoca al
   * lanzar un `delegate_task` (sin `result` → marca `running`) y de nuevo al
   * terminar (con `result` → estado terminal). Permite detectar en `resume`
   * subagentes cuya ejecución quedó a medias (`running` → `interrupted`).
   */
  onSubagentPersist?: (rec: SubagentPersist) => void;
  /**
   * Traza de la sesión (`src/trace/`). El loop anota en ella cada llamada al
   * modelo y quien consume sus eventos (`StratumAgent`, `runSubagent`), el
   * resto. Sin ella no se graba nada.
   */
  trace?: TraceScope;
  /**
   * Jobs en segundo plano de la sesión. Lo aporta `StratumAgent` y lo heredan
   * los subagentes (cada uno con su `jobScope`). El loop lo pasa al
   * `ToolContext` y, antes de cada iteración, recoge de él los jobs de su scope
   * que terminaron para contárselo al modelo.
   */
  jobs?: JobManager;
  /** Scope de este loop dentro de la sesión. Default `main`. */
  jobScope?: string;
  /**
   * Runtime Inbox de la sesión (`agent/inbox.ts`): lo que llega mientras el
   * agente trabaja —mensajes del usuario, finales de job—. El loop la drena en
   * sus puntos seguros con su `jobScope`. Lo aporta `StratumAgent` y lo heredan
   * los subagentes. Ausente → sin steering, y los jobs se avisan como antes.
   */
  inbox?: RuntimeInbox;
  /**
   * Pausa cooperativa del run (`agent/pause.ts`). Mientras haya una pausa pedida
   * se espera en los puntos seguros: antes de cada petición al modelo, antes
   * de ejecutar las tools de una respuesta, entre confirmar y ejecutar (en el
   * dispatcher, vía `ToolContext.pause`) y antes de delegar o lanzar un subagente. Lo aporta
   * `StratumAgent` y lo heredan los subagentes: una sola autoridad por run.
   * Ausente → el loop no se pausa.
   */
  pause?: PauseController;
}

/** Registro que el loop padre pasa a `onSubagentPersist` (Hito 8B). */
export interface SubagentPersist {
  id: string;
  profile: string;
  task: string;
  /** Ausente al arrancar (marca `running`); presente al terminar (estado terminal). */
  result?: SubagentResult;
  /** Sesión del padre (`RunOptions.sessionId`): al reanudar solo se miran los suyos. */
  sessionId?: string;
}
