/**
 * La frontera con el lado nativo (Rust). Es **todo** lo que el webview puede
 * pedir: una lista corta de funciones tipadas, cada una con su comando de
 * Tauri. No hay una función genérica para enviar un método cualquiera del
 * protocolo, y el webview nunca ve el token del canal, la ruta del pipe ni el
 * `endpoint.json`: conectar, autenticar y suscribirse es cosa de Rust
 * (`crates/dot-link`).
 *
 * Aprobar tampoco pasa credenciales por aquí: el webview pide **qué** resolver
 * (`approve`, `deny`, `answerQuestions`, `decidePlan`) y el broker nativo lo
 * hace con su propia conexión. Desbloquearlo abre otra ventana, donde se
 * teclea la clave; de ella aquí solo llega el estado (`ApproverStatus`).
 *
 * Y pedir no es resolver (M9): aprobar, «para la sesión», enviar respuestas y
 * aprobar un plan abren una **confirmación nativa** —otra ventana, que el
 * webview no controla— y solo se envían si la persona confirma allí. La frase
 * de una confirmación con nombre se teclea en esa ventana, no aquí.
 */
import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { ProtocolGrantMinutes } from '../protocol';

/** Estado de la conexión con el daemon (`ConnectionState` en `dot-link/src/state.rs`). */
export type ConnectionState =
  | { kind: 'starting' }
  | { kind: 'daemon-starting' }
  | { kind: 'connecting' }
  | {
      kind: 'connected';
      serverVersion: string;
      serverPlatform: string;
      /** Revisión del protocolo que anunció el daemon; `null` si es de antes de anunciarla. */
      serverRevision: number | null;
      protocol: number;
      capabilities: string[];
      features: string[];
    }
  | { kind: 'reconnecting'; attempt: number }
  | {
      kind: 'incompatible';
      clientProtocol: number;
      daemonProtocol: number | null;
      daemonVersion: string | null;
    }
  /**
   * `reason`, solo cuando hay un motivo con tipo: `cli-missing` = no había
   * daemon y no se encontró la CLI para arrancarlo (Dot la exige instalada).
   */
  | { kind: 'error'; message: string; reason?: 'cli-missing' };

/** M23 — una versión nueva de Dot (`UpdateInfo` en `src-tauri/src/updates.rs`). */
export interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes: string | null;
  date: string | null;
}

export type UpdateProgress =
  | { event: 'progress'; downloaded: number; total: number | null }
  | { event: 'installing' };

/** Por qué está bloqueada la autoridad de aprobar (`LockReason` en `dot-link/src/approver.rs`). */
export type ApproverLockReason = 'initial' | 'manual' | 'expired' | 'connection-lost' | 'daemon-changed';

/**
 * Estado del broker de aprobador (`ApproverStatus`). Es lo único que el
 * webview sabe de la autoridad de aprobar: ni la clave, ni nada derivado.
 */
export type ApproverStatus =
  | { kind: 'locked'; reason: ApproverLockReason }
  | { kind: 'unlocking' }
  /** `expiresAt`: ms Unix, del reloj local. Solo para enseñarlo. */
  | { kind: 'ready'; expiresAt: number }
  | { kind: 'unavailable'; reason: 'not-connected' | 'no-approver-key' }
  | { kind: 'error'; message: string };

/** Vistas que el lado nativo puede pedir que se abran (la bandeja, el aviso de un recordatorio). */
export type DotView = 'human-input' | 'reminders' | 'watches' | 'health';

/**
 * Lo que llega del lado nativo. `snapshot` y `events` traen DTOs del protocolo
 * sin validar (`unknown`): quien los recibe los pasa por `protocol/apply.ts`.
 */
export type DotEvent =
  | { type: 'connection'; state: ConnectionState }
  /** `unfollowed`: sesiones vivas que Dot no sigue (ya sigue 64): la lista es parcial. */
  | { type: 'sessions'; sessionIds: string[]; unfollowed?: number }
  | { type: 'snapshot'; sessionId: string; snapshot: unknown }
  | { type: 'events'; sessionId: string; events: unknown[] }
  | { type: 'approver'; status: ApproverStatus }
  | { type: 'open-view'; view: DotView }
  /**
   * M16 — la ventana recibió el foco poco después de la notificación de una
   * rutina: abrir la sesión de esa rutina (solo se selecciona). Nunca resuelve nada.
   */
  | { type: 'open-session'; sessionId: string }
  /**
   * Lo que la persona escribió en el Dot compacto (PRD §8.2). Lo entrega el lado
   * nativo tal cual; esta ventana es la que lo envía al asistente.
   */
  | { type: 'ask'; text: string }
  | { type: 'document'; nonce: string; names: string[] }
  | { type: 'document'; error: string };

export interface AppInfo {
  dotVersion: string;
  /** Versión del protocolo que habla este Dot. */
  protocol: number;
  /** Si hay bandeja, cerrar la ventana la oculta; si no, sale de Dot. */
  trayAvailable: boolean;
}

/**
 * `unknown`: algo que cambia estado salió y no hubo respuesta —no se sabe si se
 * aplicó, y no se reenvía—. `no-answer`: una consulta sin respuesta (repetirla
 * es seguro). `not-confirmed`: la persona no confirmó en la ventana nativa (la
 * canceló, caducó, o la solicitud o la autoridad cambiaron); no salió nada, y
 * `reason` dice por qué (`cancelled`, `expired`, `locked`, `resolved-elsewhere`…).
 */
export type CommandErrorKind = 'invalid' | 'not-sent' | 'unknown' | 'no-answer' | 'rejected' | 'not-confirmed';

const ERROR_KINDS: readonly CommandErrorKind[] = [
  'invalid',
  'not-sent',
  'unknown',
  'no-answer',
  'rejected',
  'not-confirmed',
];

/** Por qué no se pudo dar una orden (`CommandError` en `state.rs`). */
export interface CommandError {
  kind: CommandErrorKind;
  code: string | null;
  reason: string | null;
  message: string;
}

export function toCommandError(err: unknown): CommandError {
  if (typeof err === 'object' && err !== null && 'kind' in err && 'message' in err) {
    const e = err as Record<string, unknown>;
    return {
      kind: ERROR_KINDS.includes(e.kind as CommandErrorKind) ? (e.kind as CommandErrorKind) : 'unknown',
      code: typeof e.code === 'string' ? e.code : null,
      reason: typeof e.reason === 'string' ? e.reason : null,
      message: String(e.message),
    };
  }
  return { kind: 'unknown', code: null, reason: null, message: typeof err === 'string' ? err : 'Unexpected error.' };
}

/**
 * Lo que se puede pedir al abrir una sesión. Todo opcional: lo que falte lo
 * decide el daemon. No hay variables de entorno, ni se puede: el entorno de
 * una sesión del daemon es el del daemon.
 */
export interface OpenSessionRequest {
  cwd?: string;
  agent?: string;
  provider?: string;
  model?: string;
}

/** M16 — topes opcionales de una rutina (`ProtocolRoutineLimits`). */
export interface RoutineLimitsInput {
  maxIterations?: number;
  timeoutMinutes?: number;
}

/** M16 — los campos de `routines.add`, uno a uno. El lado nativo los valida y arma la petición. */
export interface NewRoutineInput {
  name: string;
  schedule: string;
  prompt: string;
  model?: string;
  enabled?: boolean;
  limits?: RoutineLimitsInput;
}

/**
 * M16 — qué cambia `routines.update`; lo que no se nombra no se toca. Quitar el
 * modelo o los topes es `clearModel` / `clearLimits` (el `null` del contrato).
 */
export interface RoutinePatchInput {
  name?: string;
  schedule?: string;
  prompt?: string;
  model?: string;
  clearModel?: boolean;
  enabled?: boolean;
  limits?: RoutineLimitsInput;
  clearLimits?: boolean;
}

/** M16 — el aviso del sistema al terminar una rutina. El lado nativo acota el texto. */
export interface RoutineNotification {
  title: string;
  body: string;
  /** La sesión que se abre si la ventana recibe el foco enseguida. */
  sessionId: string;
}

/** Una respuesta a una pregunta del agente (`ProtocolQuestionAnswer`). */
export interface QuestionAnswerInput {
  question: string;
  answer: string;
  optionId?: string;
}

/** Cuánto espera a una persona, para la bandeja. Solo un contador. */
export interface PendingCounts {
  approvals: number;
  questions: number;
  plans: number;
}

export interface NativeBridge {
  /**
   * La interfaz está lista. El estado de la conexión y una foto de cada sesión
   * llegan a continuación por `onEvent` (no en la respuesta: así no hay dos
   * fuentes que puedan llegar desordenadas).
   */
  attach(): Promise<AppInfo>;
  /** Volver a empezar: descubrir, arrancar el daemon si hace falta, conectar. */
  retry(): Promise<void>;
  /** Qué sesión se mira (la única que recibe el texto según se genera). */
  focusSession(sessionId: string | null): Promise<void>;
  /** Pedir una foto nueva de una sesión. */
  resyncSession(sessionId: string): Promise<void>;
  pauseRun(sessionId: string, runId?: string): Promise<string>;
  resumeRun(sessionId: string, runId?: string): Promise<string>;
  cancelRun(sessionId: string, runId?: string): Promise<string>;
  steerRun(sessionId: string, text: string): Promise<string>;
  /**
   * Abre una sesión alojada en el daemon. Devuelve el resultado **sin validar**
   * (`protocol/results.ts`); la sesión llega después por `onEvent`.
   */
  openSession(request: OpenSessionRequest): Promise<unknown>;
  /** Un mensaje: un run nuevo de esa sesión. Resultado sin validar. */
  startRun(sessionId: string, input: string): Promise<unknown>;
  listAgents(cwd?: string): Promise<unknown>;
  listModels(): Promise<unknown>;
  /** M14 — estado de la caja del asistente. Resultado sin validar. */
  boxStatus(): Promise<unknown>;
  /**
   * M14 — arrancar la caja: la crea, o la recrea si quedó desfasada. La primera
   * vez el daemon construye su imagen: puede tardar minutos. Sin validar.
   */
  boxStart(): Promise<unknown>;
  /** M14 — pararla. Su home se conserva. Borrarla no se puede desde Dot. */
  boxStop(): Promise<unknown>;
  /** M15 — la pantalla de la caja ahora, para verla en solo lectura. Sin validar. */
  boxScreen(): Promise<unknown>;
  /**
   * Un trozo (≤ 512 KB) de una imagen que el asistente compartió en la
   * conversación, desde `offset` (0 si falta). El lado nativo valida el id y el
   * desplazamiento. Sin validar: lo parsea `protocol/results.ts`.
   */
  imagesGet(imageId: string, offset?: number): Promise<unknown>;
  /** M16 — las rutinas del asistente. Resultado sin validar. */
  routinesList(): Promise<unknown>;
  /** M16 — crear una rutina. Sin respuesta, `unknown`: no se repite. */
  routinesAdd(input: NewRoutineInput): Promise<unknown>;
  /** M16 — cambiar una rutina (solo el parche). */
  routinesUpdate(routineId: string, patch: RoutinePatchInput): Promise<unknown>;
  /** M16 — borrar una rutina **y su sesión**. */
  routinesRemove(routineId: string): Promise<unknown>;
  /** M16 — dispararla ya, también deshabilitada. */
  routinesRun(routineId: string): Promise<unknown>;
  /**
   * M17 — revocar una concesión vigente. Solo resta autoridad: va por la
   * conexión principal, sin confirmación nativa. Sin respuesta, `unknown`: no se repite.
   */
  grantsRevoke(sessionId: string, grantId: string): Promise<unknown>;
  /**
   * M17 — lo que recuerda el asistente: las últimas decisiones, o la búsqueda si hay
   * consulta. El lado nativo fija de quién es la memoria (`companion`).
   */
  memoryDecisions(query?: string): Promise<unknown>;
  /** M17 — olvidar una decisión del asistente. Sin respuesta, `unknown`: no se repite. */
  memoryForget(decisionId: string): Promise<unknown>;
  /** M19 — mover un recuerdo a otra sección (`memory.reclassify`); el agente lo fija el nativo. */
  memoryMove(decisionId: string, section: string): Promise<unknown>;
  /** M19 fase 5 — las propuestas de dreaming pendientes (`memory.proposals`). */
  memoryProposals(): Promise<unknown>;
  /** M19 fase 5 — pedir una revisión (`memory.dream`): solo propone; gasta modelo. */
  memoryDream(force: boolean): Promise<unknown>;
  /** M19 fase 5 — aplicar una propuesta (`memory.applyProposal`): lo que cambia la memoria. */
  memoryApplyProposal(proposalId: string): Promise<unknown>;
  /** M19 fase 5 — rechazar una propuesta (`memory.rejectProposal`). */
  memoryRejectProposal(proposalId: string): Promise<unknown>;
  /** Los cambios que el agente hizo en su memoria (`memory.changes`). */
  memoryChanges(): Promise<unknown>;
  /** Deshacer uno de esos cambios (`memory.undoChange`); el agente lo fija el nativo. */
  memoryUndoChange(changeId: string): Promise<unknown>;
  /** M17 — la memoria de sesión de una conversación (solo lectura). */
  sessionMemory(sessionId: string): Promise<unknown>;
  /**
   * Cierre de M14 — conversación nueva del asistente: el daemon compacta y
   * archiva la actual. Agente y `fresh` los fija el nativo. Sin respuesta, `unknown`.
   */
  newCompanionConversation(): Promise<unknown>;
  /** M18 — el canal de Telegram: estado, emparejados y candidato (nunca el secreto del bot ni el código). */
  channelsStatus(): Promise<unknown>;
  /** M18 — un código de emparejamiento de un solo uso y su enlace. Sin respuesta, `unknown`. */
  channelsPairBegin(): Promise<unknown>;
  /**
   * M18 — emparejar al candidato con ese id. Da autoridad: abre la confirmación
   * nativa, que lee el candidato del daemon, y sale por la autoridad de aprobar.
   */
  channelsPairConfirm(userId: number): Promise<void>;
  /** M18 — desemparejar un chat. Solo resta: sin confirmación nativa. */
  channelsUnpair(userId: number): Promise<unknown>;
  /** M20 — el catálogo de conectores del asistente con su estado y el de la caja de conectores. */
  connectorsList(): Promise<unknown>;
  /**
   * M20 — activar un conector. Suma capacidad: abre la confirmación nativa, que
   * lee el conector del daemon, y sale por la autoridad de aprobar.
   */
  connectorsEnable(connectorId: string): Promise<void>;
  /** M20 — desactivar un conector. Solo resta: sin confirmación nativa. */
  connectorsDisable(connectorId: string): Promise<unknown>;
  /** M21 — los recordatorios del asistente (pendientes y terminados de 7 días). Sin validar. */
  remindersList(): Promise<unknown>;
  /** M23 — `doctor.run`: el informe de diagnóstico del daemon (solo lectura). */
  doctorRun(): Promise<unknown>;
  /** M21 — cancelar un recordatorio pendiente. Solo resta; sin respuesta, `unknown`: no se repite. */
  remindersCancel(reminderId: string): Promise<unknown>;
  /** M22 — los vigilantes del asistente (`watches.list`). Sin validar. */
  watchesList(): Promise<unknown>;
  /** M22 — pausar, reanudar o quitar un vigilante. Solo conducen; sin respuesta, `unknown`: no se repite. Crear no está en Dot. */
  watchesPause(watchId: string): Promise<unknown>;
  watchesResume(watchId: string): Promise<unknown>;
  watchesRemove(watchId: string): Promise<unknown>;
  /**
   * M23 — ¿hay una versión más nueva de Dot? `null` si no. La descarga y la
   * comprobación de la firma son de Rust (`updates.rs`): el webview no tiene
   * permisos del plugin.
   */
  checkForUpdate(): Promise<UpdateInfo | null>;
  /** M23 — descarga, instala y reinicia lo que encontró `checkForUpdate`. Si va bien, no vuelve. */
  installUpdate(onProgress: (progress: UpdateProgress) => void): Promise<void>;
  /** M16 — notificación del sistema (texto plano; sin acciones). */
  notifyRoutine(notification: RoutineNotification): Promise<void>;
  /** M21 — el aviso de un recordatorio: solo informa; pulsarlo abre la pestaña *Reminders*. */
  notifyReminder(title: string, body: string): Promise<void>;
  /** M22 — el aviso de un vigilante: solo informa; pulsarlo abre la pestaña *Watches*. */
  notifyWatch(title: string, body: string): Promise<void>;
  /** M23 — el aviso de degradación del asistente: solo informa; pulsarlo abre la pestaña *Health*. */
  notifyHealth(title: string, body: string): Promise<void>;
  /**
   * M25 fase 4 — empezar a grabar una nota. El micrófono lo abre Rust: el audio
   * **no** pasa por aquí. Solo se acepta con la ventana visible y con el foco, y
   * al perderlo se cancela. La sesión es la del campo: solo dice dónde se anota.
   */
  voiceStart(sessionId: string): Promise<void>;
  downloadDocument(documentId: string): Promise<string>;
  shareDocument(nonce: string, accept: boolean): Promise<string[] | null>;
  /**
   * M25 fase 4 — terminar la nota: el daemon la transcribe en local. Devuelve su
   * `result` sin validar (`protocol/results.ts`).
   */
  voiceStop(): Promise<unknown>;
  /**
   * El nivel del micro mientras se graba **desde esta ventana**, en dBFS
   * (−100..0); `null` sin nota o sin muestras aún. Del audio, solo este número.
   */
  voiceLevel(): Promise<number | null>;
  /** M25 fase 4 — tirar la nota: ni transcripción ni audio. */
  voiceCancel(): Promise<void>;
  /** Estado de la autoridad de aprobar. Los cambios llegan por `onEvent` (`approver`). */
  approverStatus(): Promise<ApproverStatus>;
  /** Abre la ventana nativa de desbloqueo. La clave se teclea allí: aquí no pasa. */
  unlockApprovals(): Promise<void>;
  /** Suelta la autoridad. Lo pendiente sigue pendiente. */
  lockApprovals(): Promise<void>;
  /**
   * Pide aprobar una solicitud de esa sesión. Abre la confirmación nativa y
   * solo se envía (una vez) si la persona confirma allí; si la solicitud pide
   * frase, se teclea allí. `forSession` = `allow-all` (solo esa sesión).
   * Resuelve cuando el daemon lo acepta: lo que cambie llega por eventos.
   */
  approve(
    sessionId: string,
    approvalId: string,
    opts: { forSession: boolean; grantMinutes?: ProtocolGrantMinutes },
  ): Promise<void>;
  /** Directo, sin confirmación: es lo que pasa cuando nadie contesta. */
  deny(sessionId: string, approvalId: string): Promise<void>;
  /** Con respuestas, confirmación nativa; `null` omite la tanda (directo): el agente sigue con supuestos. */
  answerQuestions(sessionId: string, requestId: string, answers: QuestionAnswerInput[] | null): Promise<void>;
  /** Aprobar el plan tal cual pide confirmación nativa; rechazarlo, no. */
  decidePlan(sessionId: string, requestId: string, decision: 'approve' | 'reject'): Promise<void>;
  /** Para la bandeja: cuánto se enseña pendiente. */
  setAttention(counts: PendingCounts): Promise<void>;
  hideWindow(): Promise<void>;
  /** Cierra Dot. El daemon y las sesiones siguen. */
  quit(): Promise<void>;
  onEvent(handler: (event: DotEvent) => void): Promise<() => void>;
}

/** Canal único nativo → interfaz: mantiene el orden entre fotos, eventos y estado. */
export const DOT_EVENT = 'dot://event';

export const tauriBridge: NativeBridge = {
  attach: () => invoke<AppInfo>('dot_attach'),
  retry: () => invoke('dot_retry'),
  focusSession: (sessionId) => invoke('dot_focus_session', { sessionId }),
  resyncSession: (sessionId) => invoke('dot_resync_session', { sessionId }),
  pauseRun: (sessionId, runId) => invoke<string>('dot_pause_run', { sessionId, runId: runId ?? null }),
  resumeRun: (sessionId, runId) => invoke<string>('dot_resume_run', { sessionId, runId: runId ?? null }),
  cancelRun: (sessionId, runId) => invoke<string>('dot_cancel_run', { sessionId, runId: runId ?? null }),
  steerRun: (sessionId, text) => invoke<string>('dot_steer_run', { sessionId, text }),
  openSession: (request) =>
    invoke<unknown>('dot_open_session', {
      cwd: request.cwd ?? null,
      agent: request.agent ?? null,
      provider: request.provider ?? null,
      model: request.model ?? null,
    }),
  startRun: (sessionId, input) => invoke<unknown>('dot_start_run', { sessionId, input }),
  listAgents: (cwd) => invoke<unknown>('dot_list_agents', { cwd: cwd ?? null }),
  listModels: () => invoke<unknown>('dot_list_models'),
  boxStatus: () => invoke<unknown>('dot_box_status'),
  boxStart: () => invoke<unknown>('dot_box_start'),
  boxStop: () => invoke<unknown>('dot_box_stop'),
  boxScreen: () => invoke<unknown>('dot_box_screen'),
  imagesGet: (imageId, offset) => invoke<unknown>('dot_images_get', { imageId, offset: offset ?? null }),
  routinesList: () => invoke<unknown>('dot_routines_list'),
  routinesAdd: (input) =>
    invoke<unknown>('dot_routines_add', {
      name: input.name,
      schedule: input.schedule,
      prompt: input.prompt,
      model: input.model ?? null,
      enabled: input.enabled ?? null,
      maxIterations: input.limits?.maxIterations ?? null,
      timeoutMinutes: input.limits?.timeoutMinutes ?? null,
    }),
  routinesUpdate: (routineId, patch) => invoke<unknown>('dot_routines_update', { routineId, patch }),
  routinesRemove: (routineId) => invoke<unknown>('dot_routines_remove', { routineId }),
  routinesRun: (routineId) => invoke<unknown>('dot_routines_run', { routineId }),
  grantsRevoke: (sessionId, grantId) => invoke<unknown>('dot_grants_revoke', { sessionId, grantId }),
  memoryDecisions: (query) => invoke<unknown>('dot_memory_decisions', { query: query ?? null }),
  memoryForget: (decisionId) => invoke<unknown>('dot_memory_forget', { decisionId }),
  memoryMove: (decisionId, section) =>
    invoke<unknown>('dot_memory_reclassify', { decisionId, section }),
  memoryProposals: () => invoke<unknown>('dot_memory_proposals'),
  memoryDream: (force) => invoke<unknown>('dot_memory_dream', { force }),
  memoryApplyProposal: (proposalId) =>
    invoke<unknown>('dot_memory_apply_proposal', { proposalId }),
  memoryRejectProposal: (proposalId) =>
    invoke<unknown>('dot_memory_reject_proposal', { proposalId }),
  memoryChanges: () => invoke<unknown>('dot_memory_changes'),
  memoryUndoChange: (changeId) => invoke<unknown>('dot_memory_undo_change', { changeId }),
  sessionMemory: (sessionId) => invoke<unknown>('dot_session_memory', { sessionId }),
  newCompanionConversation: () => invoke<unknown>('dot_new_companion_conversation'),
  channelsStatus: () => invoke<unknown>('dot_channels_status'),
  channelsPairBegin: () => invoke<unknown>('dot_channels_pair_begin'),
  channelsPairConfirm: (userId) => invoke('dot_channels_pair_confirm', { userId }),
  channelsUnpair: (userId) => invoke<unknown>('dot_channels_unpair', { userId }),
  connectorsList: () => invoke<unknown>('dot_connectors_list'),
  connectorsEnable: (connectorId) => invoke('dot_connectors_enable', { connectorId }),
  connectorsDisable: (connectorId) => invoke<unknown>('dot_connectors_disable', { connectorId }),
  notifyRoutine: (n) => invoke('dot_notify_routine', { title: n.title, body: n.body, sessionId: n.sessionId }),
  remindersList: () => invoke<unknown>('dot_reminders_list'),
  doctorRun: () => invoke<unknown>('dot_doctor_run'),
  remindersCancel: (reminderId) => invoke<unknown>('dot_reminders_cancel', { reminderId }),
  notifyReminder: (title, body) => invoke('dot_notify_reminder', { title, body }),
  watchesList: () => invoke<unknown>('dot_watches_list'),
  watchesPause: (watchId) => invoke<unknown>('dot_watches_pause', { watchId }),
  watchesResume: (watchId) => invoke<unknown>('dot_watches_resume', { watchId }),
  watchesRemove: (watchId) => invoke<unknown>('dot_watches_remove', { watchId }),
  notifyWatch: (title, body) => invoke('dot_notify_watch', { title, body }),
  notifyHealth: (title, body) => invoke('dot_notify_health', { title, body }),
  voiceStart: (sessionId) => invoke('dot_voice_start', { sessionId }),
  downloadDocument: (documentId) => invoke('dot_document_download', { documentId }),
  shareDocument: (nonce, accept) => invoke('dot_document_share', { nonce, accept }),
  voiceStop: () => invoke<unknown>('dot_voice_stop'),
  voiceLevel: () => invoke<number | null>('dot_voice_level'),
  voiceCancel: () => invoke('dot_voice_cancel'),
  checkForUpdate: () => invoke<UpdateInfo | null>('dot_update_check'),
  installUpdate: (onProgress) => {
    const channel = new Channel<UpdateProgress>();
    channel.onmessage = onProgress;
    return invoke('dot_update_install', { onProgress: channel });
  },
  approverStatus: () => invoke<ApproverStatus>('dot_approver_status'),
  unlockApprovals: () => invoke('dot_approver_unlock'),
  lockApprovals: () => invoke('dot_approver_lock'),
  approve: (sessionId, approvalId, opts) =>
    invoke('dot_approve', { sessionId, approvalId, forSession: opts.forSession, grantMinutes: opts.grantMinutes ?? null }),
  deny: (sessionId, approvalId) => invoke('dot_deny', { sessionId, approvalId }),
  answerQuestions: (sessionId, requestId, answers) =>
    invoke('dot_answer_questions', { sessionId, requestId, answers }),
  decidePlan: (sessionId, requestId, decision) => invoke('dot_decide_plan', { sessionId, requestId, decision }),
  setAttention: (counts) => invoke('dot_set_attention', { ...counts }),
  hideWindow: () => invoke('dot_hide'),
  quit: () => invoke('dot_quit'),
  onEvent: (handler) => listen<DotEvent>(DOT_EVENT, (e) => handler(e.payload)),
};
