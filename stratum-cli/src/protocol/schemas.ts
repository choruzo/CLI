/**
 * Validación del Stratum Protocol (Zod). Separada de los tipos puros: quien
 * solo necesita el contrato no la importa. Aun así no toca Node — solo `zod` —,
 * así que también vale en un cliente que no sea Node.
 *
 * Dos reglas, según el sentido del dato:
 *  - **Parámetros** (lo que alguien pide): `strict()`. Un campo desconocido
 *    invalida la petición en vez de viajar ignorado hacia el runtime.
 *  - **DTOs, resultados y eventos** (lo que alguien cuenta): se quedan con los
 *    campos conocidos y **descartan** el resto. Un servidor más nuevo puede
 *    añadir campos sin romper a un cliente anterior, y nada que no esté en el
 *    contrato —un `env`, un campo interno— sobrevive a la validación.
 */
import { z } from 'zod';
import { PROTOCOL_ERROR_CODES } from './errors.js';
import type { ClassifiedEvent } from './follow.js';
import {
  HANDOFF_FORMAT,
  HANDOFF_LIMITS,
  type ProtocolAgentMessage,
  type ProtocolHandoffContext,
} from './handoff.js';
import {
  EVENT_CLASS,
  type ProtocolEvent,
  type ProtocolOverviewSnapshot,
  type ProtocolSessionSnapshot,
  type StateEventData,
  type StateEventType,
  type VolatileEventData,
  type VolatileEventType,
} from './events.js';
import {
  METHODS,
  NOTIFICATIONS,
  REVERT_LIMITS,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type NotificationName,
  type NotificationParams,
} from './methods.js';
import type {
  ErrorResponseMessage,
  NotificationMessage,
  RequestMessage,
  SuccessResponseMessage,
} from './messages.js';
import type {
  ProtocolAgent,
  ProtocolSkill,
  ProtocolApproval,
  ProtocolApprovalGrant,
  ProtocolDecision,
  ProtocolDreamResult,
  ProtocolProposal,
  ProtocolMemoryChange,
  ProtocolJob,
  ProtocolMemoryEvent,
  ProtocolMemoryStatus,
  ProtocolChatMessage,
  ProtocolModel,
  ProtocolPlan,
  ProtocolPlanRequest,
  ProtocolQuestionAnswer,
  ProtocolQuestionRequest,
  ProtocolResolver,
  ProtocolRun,
  ProtocolServerStatus,
  ProtocolSession,
  ProtocolSharedImage,
  ProtocolSubagent,
  ProtocolTodo,
  ProtocolToolCall,
  ProtocolContextReport,
  ProtocolHistoryPage,
  ProtocolSessionMemory,
  ProtocolBoxStatus,
  ProtocolBoxScreen,
  ProtocolBrowserScreen,
  ProtocolBrowserStatus,
  ProtocolChangesSummary,
  ProtocolFileDiff,
  ProtocolSessionInspection,
  ProtocolUndoableTurn,
  ProtocolMemoryDocument,
  ProtocolReminder,
  ProtocolWatch,
  ProtocolWatchArgs,
  ProtocolWatchCheck,
  ProtocolWatchCondition,
  ProtocolWatchNotice,
  ProtocolHealthNotice,
  ProtocolRoutine,
  ProtocolRoutineFire,
  ProtocolRoutineLimits,
  ProtocolRoutineResult,
  ProtocolChannelsStatus,
  ProtocolTelegramPaired,
  ProtocolConnector,
  ProtocolConnectorsList,
  ProtocolTelegramUser,
  ProtocolDoctorCheck,
  ProtocolDoctorReport,
} from './model.js';
import {
  BOX_SCREEN_LIMITS,
  BROWSER_NAVIGATE_ACTIONS,
  BROWSER_NAVIGATE_LIMITS,
  BROWSER_SCREEN_LIMITS,
  GIT_CHANGES_LIMITS,
  GIT_DIFF_LIMITS,
  INSPECT_LIMITS,
  ASK_LIMITS,
  TURNS_LIMITS,
  INIT_LIMITS,
  MEMORY_DOCUMENT_LIMITS,
  GRANT_MINUTES,
  HISTORY_LIMITS,
  PROTOCOL_MEMORY_SECTIONS,
  SHARED_IMAGE_LIMITS,
  VOICE_UPLOAD_LIMITS,
  REMINDER_LIMITS,
  WATCH_LIMITS,
  HEALTH_LIMITS,
  DOCTOR_LIMITS,
} from './model.js';
import { CAPABILITIES, CLIENT_KINDS, ROLES } from './roles.js';
import { LIMITS } from './version.js';

// ---------------------------------------------------------------------------
// Piezas comunes
// ---------------------------------------------------------------------------

const id = z.string().min(1).max(LIMITS.idChars);
const name = z.string().min(1).max(LIMITS.nameChars);
const timestamp = z.number().finite().nonnegative();
const count = z.number().int().nonnegative();
const seq = z.number().int().nonnegative();
const operationId = id.optional();
const empty = z.object({}).strict();
/** Resultado vacío: tolera campos de más de un servidor más nuevo. */
const emptyResult = z.object({}) as unknown as z.ZodType<Record<string, never>>;

const clientKind = z.enum(CLIENT_KINDS);
const capability = z.enum(CAPABILITIES);
const role = z.enum(ROLES);
const planStepStatus = z.enum(['pending', 'in_progress', 'done', 'skipped']);
const approvalDecision = z.enum(['approve', 'deny', 'allow-all']);

// ---------------------------------------------------------------------------
// Sobre de los mensajes
// ---------------------------------------------------------------------------

const messageId = z.union([z.string().min(1).max(LIMITS.idChars), z.number().finite()]);
const method = z.string().min(1).max(LIMITS.methodChars);

export const requestMessageSchema: z.ZodType<RequestMessage> = z
  .object({ id: messageId, method, params: z.unknown().optional() })
  .strict();

export const notificationMessageSchema: z.ZodType<NotificationMessage> = z
  .object({ method, params: z.unknown().optional() })
  .strict();

export const errorPayloadSchema = z.object({
  code: z.enum(PROTOCOL_ERROR_CODES),
  message: z.string(),
  data: z
    .object({
      protocol: z.number().int().optional(),
      issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
      capability: z.string().optional(),
      resolution: z.string().optional(),
      reason: z.string().max(64).optional(),
      limit: z.number().int().optional(),
    })
    .optional(),
});

export const successResponseSchema: z.ZodType<SuccessResponseMessage> = z
  .object({ id: messageId, result: z.unknown() })
  .strict()
  // `result` es obligatorio aunque sea `null`: sin él no es una respuesta.
  .refine((v) => 'result' in v, 'falta result') as z.ZodType<SuccessResponseMessage>;

export const errorResponseSchema: z.ZodType<ErrorResponseMessage> = z
  .object({ id: messageId.nullable(), error: errorPayloadSchema })
  .strict();

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

const environmentRef = z.object({
  name: z.string(),
  tier: z.enum(['production', 'staging', 'development']),
});

const resolver: z.ZodType<ProtocolResolver> = z.object({
  kind: z.enum(['local', 'remote', 'channel', 'timeout', 'policy']),
  client: clientKind.optional(),
  channel: z.enum(['telegram']).optional(),
  connectionId: z.number().int().optional(),
  at: z.number().int().nonnegative(),
});
const interactionStatus = z.enum(['resolved', 'expired', 'cancelled']);

export const agentSchema: z.ZodType<ProtocolAgent> = z.object({
  name: z.string(),
  description: z.string(),
  mode: z.enum(['subagent', 'primary', 'all']),
  origin: z.enum(['builtin', 'plugin', 'global', 'project']),
  allowedTools: z.array(z.string()).nullable(),
  provider: z.string().optional(),
  model: z.string().optional(),
});

export const skillSchema: z.ZodType<ProtocolSkill> = z.object({
  name: z.string(),
  description: z.string(),
  scope: z.enum(['builtin', 'plugin', 'user', 'project']),
  presets: z.array(z.enum(['coding', 'assistant', 'companion'])),
});

export const modelSchema: z.ZodType<ProtocolModel> = z.object({
  provider: z.string(),
  id: z.string(),
  contextWindow: z.number().int().positive().nullable(),
  default: z.boolean().optional(),
  vision: z.object({ coordinates: z.enum(['pixels', 'norm1000']) }).optional(),
});

export const sessionSchema: z.ZodType<ProtocolSession> = z.object({
  id,
  title: z.string(),
  cwd: z.string(),
  host: z.object({ kind: z.enum(['daemon', 'peer']), client: clientKind, connected: z.boolean() }),
  origin: clientKind.optional(),
  routineId: id.optional(),
  state: z.enum(['idle', 'running', 'waiting', 'paused', 'detached', 'closed']),
  agent: z.string(),
  provider: z.string(),
  model: z.string(),
  sessionProfile: z.string(),
  readOnly: z.boolean(),
  activeTarget: z.string(),
  environment: environmentRef.optional(),
  context: z.object({
    used: count,
    max: count,
    pct: z.number().finite().nonnegative(),
    estimated: z.boolean(),
  }),
  tokens: z.object({
    total: count.nullable(),
    status: z.enum(['reported', 'unavailable', 'unsupported']),
  }),
  currentRunId: id.nullable(),
  seq,
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** M18 — por dónde llegó una entrada. Solo procedencia. */
const via = z.enum(['telegram']).optional();

export const runSchema: z.ZodType<ProtocolRun> = z.object({
  id,
  sessionId: id,
  kind: z.enum(['run', 'delegate']),
  input: z.string(),
  inputTruncated: z.boolean().optional(),
  via,
  mode: z.enum(['normal', 'plan', 'execute']),
  status: z.enum([
    'queued',
    'running',
    'waiting_approval',
    'waiting_input',
    'paused',
    'completed',
    'failed',
    'cancelled',
    'interrupted',
  ]),
  stopReason: z.enum(['stop', 'max_iterations', 'cancelled', 'error', 'budget_tokens']).optional(),
  startedAt: timestamp,
  endedAt: timestamp.optional(),
  counters: z.object({
    llmCalls: count,
    toolCalls: count,
    toolErrors: count,
    blocked: count,
    memoryReads: count,
    memoryWrites: count,
    subagents: count,
    jobs: count,
  }),
  error: z.string().optional(),
});

const toolState = z.enum(['pending', 'running', 'completed', 'error', 'blocked']);

const sharedDocumentId = z.string().regex(/^[a-f0-9]{32}\.(pdf|xlsx|docx|pptx|odt|ods|odp)$/);
export const toolCallSchema: z.ZodType<ProtocolToolCall> = z.object({
  id,
  runId: id,
  subagentId: id.optional(),
  name: z.string(),
  target: z.string().optional(),
  state: toolState,
  document: sharedDocumentId.optional(),
  description: z.string(),
  output: z.string().optional(),
  error: z.string().optional(),
  startedAt: timestamp,
  durationMs: z.number().finite().nonnegative().optional(),
});

const messageBase = { id, runId: z.string(), at: timestamp };
const messageText = { text: z.string(), truncated: z.boolean().optional() };

/** M18 parte 6E — el id que da el almacén de compartidas (`images/shared.ts`). */
export const sharedImageId = z.string().regex(/^\d{8}T\d{6}Z-[0-9a-f]{16}$/);

export const sharedImageSchema: z.ZodType<ProtocolSharedImage> = z.object({
  id: sharedImageId,
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  bytes: count,
  caption: z.string().max(1_000).optional(),
  callId: z.string().optional(),
});

export const messageSchema: z.ZodType<ProtocolChatMessage> = z.discriminatedUnion('kind', [
  z.object({ ...messageBase, kind: z.literal('user'), ...messageText, via }),
  z.object({ ...messageBase, kind: z.literal('assistant'), ...messageText }),
  z.object({
    ...messageBase,
    kind: z.literal('tool'),
    callId: z.string(),
    name: z.string(),
    description: z.string(),
    target: z.string().optional(),
    state: toolState,
    document: sharedDocumentId.optional(),
  }),
  z.object({
    ...messageBase,
    kind: z.literal('outcome'),
    status: z.enum(['failed', 'cancelled']),
    text: z.string(),
  }),
  z.object({ ...messageBase, kind: z.literal('image'), image: sharedImageSchema }),
]);

export const subagentSchema: z.ZodType<ProtocolSubagent> = z.object({
  id,
  runId: id,
  profile: z.string(),
  task: z.string(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'budget_exceeded', 'interrupted']),
  summary: z.string().optional(),
  filesChanged: z
    .array(z.object({ path: z.string(), action: z.enum(['created', 'modified', 'deleted']) }))
    .optional(),
  iterations: count.optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  error: z.string().optional(),
});

export const decisionSchema: z.ZodType<ProtocolDecision> = z.object({
  id: z.string(),
  title: z.string(),
  type: z.string(),
  tags: z.array(z.string()),
  importance: z.string(),
  timestamp: z.string(),
  content: z.string().optional(),
  source: z.enum(['agent', 'auto']).optional(),
  sessionId: z.string().optional(),
  summary: z.string().optional(),
  updatedAt: z.string().optional(),
});

const proposalText = z.string().max(2400);
export const memoryChangeSchema: z.ZodType<ProtocolMemoryChange> = z.object({
  id: z.string(),
  at: z.string(),
  action: z.enum(['corrected', 'retired']),
  by: z.enum(['agent', 'dreaming']),
  decisionId: z.string(),
  title: z.string(),
  content: proposalText,
  newTitle: z.string().optional(),
  newContent: proposalText.optional(),
  reason: z.string().max(1000),
  undone: z.boolean(),
  undoable: z.boolean(),
});
export const proposalSchema: z.ZodType<ProtocolProposal> = z.object({
  id: z.string(),
  kind: z.enum(['create', 'correct', 'merge', 'prune', 'reclassify', 'promote']),
  createdAt: z.string(),
  expiresAt: z.string(),
  rationale: proposalText,
  evidence: z.array(z.object({ sessionId: z.string(), messageId: z.string() })).max(5),
  targets: z.array(z.object({ id: z.string(), title: z.string() })).max(5),
  title: z.string().optional(),
  content: proposalText.optional(),
  summary: z.string().optional(),
  type: z.string().optional(),
  importance: z.string().optional(),
});

export const dreamResultSchema: z.ZodType<ProtocolDreamResult> = z.object({
  status: z.enum(['done', 'skipped', 'failed']),
  reason: z
    .enum(['budget', 'nothing-new', 'model-failed', 'unparsable', 'state', 'cancelled', 'no-model'])
    .optional(),
  message: z.string().max(1000),
  proposals: z.array(proposalSchema).max(40),
  discarded: z.number().int().min(0),
  tokens: z.number().min(0).nullable(),
});

export const memoryEventSchema: z.ZodType<ProtocolMemoryEvent> = z.object({
  kind: z.enum(['read', 'write', 'forget']),
  source: z.enum(['tool', 'auto-extract', 'user']),
  decisions: z.array(z.object({ id: z.string(), title: z.string() })),
  runId: id.optional(),
  at: timestamp,
});

export const jobSchema: z.ZodType<ProtocolJob> = z.object({
  id,
  sessionId: id,
  command: z.string(),
  cwd: z.string(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  exitCode: z.number().int().nullable().optional(),
  startedAt: timestamp,
  endedAt: timestamp.optional(),
  scope: z.string(),
});

const planStep = z.object({
  id: z.string().min(1).max(LIMITS.idChars),
  title: z.string().max(LIMITS.planStepChars),
  detail: z.string().max(LIMITS.planStepChars).optional(),
  status: planStepStatus,
});

export const planSchema: z.ZodType<ProtocolPlan> = z.object({
  summary: z.string().max(LIMITS.planStepChars),
  steps: z.array(planStep).max(LIMITS.planSteps),
});

export const todoSchema: z.ZodType<ProtocolTodo> = z.object({
  id: z.string(),
  title: z.string(),
  status: planStepStatus,
});

export const approvalSchema: z.ZodType<ProtocolApproval> = z.object({
  id,
  kind: z.enum(['tool', 'host-key']),
  sessionId: id,
  runId: id,
  subagentId: id.optional(),
  tool: z.string(),
  description: z.string(),
  reason: z.string().optional(),
  target: z.string().optional(),
  environment: environmentRef.optional(),
  forced: z.boolean(),
  confirmPhrase: z.string().optional(),
  grantable: z.boolean().optional(),
  resolvable: z.enum(['anywhere', 'origin']),
  requestedAt: timestamp,
  expiresAt: timestamp.nullable(),
  status: z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled']),
  decision: approvalDecision.optional(),
  resolvedBy: resolver.optional(),
});

const grantMinutes = z.union([
  z.literal(GRANT_MINUTES[0]),
  z.literal(GRANT_MINUTES[1]),
  z.literal(GRANT_MINUTES[2]),
]);
const grantRequest = z.object({ minutes: grantMinutes }).strict();

export const grantSchema: z.ZodType<ProtocolApprovalGrant> = z.object({
  id,
  sessionId: id,
  tool: z.string(),
  target: z.string().optional(),
  minutes: grantMinutes,
  grantedAt: timestamp,
  expiresAt: timestamp,
  grantedBy: resolver,
});

const questionAnswer: z.ZodType<ProtocolQuestionAnswer> = z.object({
  question: z.string().max(LIMITS.answerChars),
  answer: z.string().max(LIMITS.answerChars),
  optionId: id.optional(),
});
const answers = z.array(questionAnswer).max(LIMITS.answers).nullable();

export const questionRequestSchema: z.ZodType<ProtocolQuestionRequest> = z.object({
  id,
  sessionId: id,
  runId: id,
  questions: z.array(
    z.object({
      question: z.string(),
      options: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
      allowCustom: z.boolean().optional(),
    }),
  ),
  requestedAt: timestamp,
  expiresAt: timestamp.nullable(),
});

export const planRequestSchema: z.ZodType<ProtocolPlanRequest> = z.object({
  id,
  sessionId: id,
  runId: id,
  plan: planSchema,
  requestedAt: timestamp,
  expiresAt: timestamp.nullable(),
});

const serverInfo = z.object({
  version: z.string(),
  platform: z.string(),
  revision: z.number().int().min(0).optional(),
});

export const serverStatusSchema: z.ZodType<ProtocolServerStatus> = z.object({
  server: serverInfo,
  protocol: z.number().int(),
  startedAt: timestamp,
  clients: count,
  liveSessions: count,
  activeRuns: count,
  pendingApprovals: count,
});

export const memoryStatusSchema: z.ZodType<ProtocolMemoryStatus> = z.object({
  decisions: count,
  indexed: z.boolean(),
  backend: z.enum(['sqlite-vec', 'fallback', 'none']),
});

export const boxStatusSchema: z.ZodType<ProtocolBoxStatus> = z.object({
  name,
  state: z.enum(['unavailable', 'absent', 'stopped', 'running']),
  runtime: z.enum(['podman', 'docker']).nullable(),
  reason: z.string().max(LIMITS.answerChars).optional(),
  image: name,
  network: z.boolean(),
  outdated: z.boolean(),
  enabled: z.boolean(),
  exchangeDir: z.string().max(LIMITS.pathChars),
  desktop: z.boolean().optional(),
});
const boxResult = z.object({ box: boxStatusSchema });

/** M23 — `doctor.run`. */
export const doctorCheckSchema: z.ZodType<ProtocolDoctorCheck> = z.object({
  id: z.string().min(1).max(DOCTOR_LIMITS.idChars),
  area: z.enum(['daemon', 'box', 'connectors', 'telegram', 'model', 'voice', 'data']),
  status: z.enum(['ok', 'warn', 'fail', 'off']),
  title: z.string().min(1).max(DOCTOR_LIMITS.titleChars),
  detail: z.string().max(DOCTOR_LIMITS.textChars).nullable(),
  fix: z.string().max(DOCTOR_LIMITS.textChars).nullable(),
});
export const doctorReportSchema: z.ZodType<ProtocolDoctorReport> = z.object({
  checkedAt: timestamp,
  checks: z.array(doctorCheckSchema).max(DOCTOR_LIMITS.checks),
});

const screenDimension = z.number().int().positive().max(16_384);
export const boxScreenSchema: z.ZodType<ProtocolBoxScreen> = z.object({
  mime: z.literal('image/jpeg'),
  // base64 de como mucho `maxBytes`: 4 caracteres por cada 3 bytes.
  data: z
    .string()
    .max(Math.ceil(BOX_SCREEN_LIMITS.maxBytes / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  width: screenDimension,
  height: screenDimension,
  screenWidth: screenDimension,
  screenHeight: screenDimension,
  takenAt: z.number().int().nonnegative(),
});

/** Navegador del agente de una sesión — `browser.screen` / `browser.navigate`. */
export const browserStatusSchema: z.ZodType<ProtocolBrowserStatus> = z.object({
  state: z.enum(['unavailable', 'closed', 'open']),
  reason: z.string().max(LIMITS.nameChars).optional(),
  url: z
    .string()
    .max(BROWSER_NAVIGATE_LIMITS.urlChars * 2)
    .optional(),
  title: z.string().max(LIMITS.answerChars).optional(),
  loading: z.boolean().optional(),
  canGoBack: z.boolean().optional(),
  canGoForward: z.boolean().optional(),
});

export const browserScreenSchema: z.ZodType<ProtocolBrowserScreen> = z.object({
  mime: z.literal('image/jpeg'),
  data: z
    .string()
    .max(Math.ceil(BROWSER_SCREEN_LIMITS.maxBytes / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  width: screenDimension,
  height: screenDimension,
  takenAt: z.number().int().nonnegative(),
});

// ---------------------------------------------------------------------------
// M16 — rutinas del asistente (topes iguales a los de `routines/store.ts`)
// ---------------------------------------------------------------------------

const routineLimitsSchema: z.ZodType<ProtocolRoutineLimits> = z
  .object({
    maxIterations: z.number().int().min(1).max(200).optional(),
    timeoutMinutes: z.number().int().min(1).max(1440).optional(),
  })
  .strict();
const routineName = z.string().min(1).max(80);
const routinePrompt = z.string().min(1).max(8000);
const routineSchedule = z.string().min(1).max(200);

export const routineFireSchema: z.ZodType<ProtocolRoutineFire> = z.object({
  at: timestamp,
  outcome: z.enum(['started', 'skipped-busy', 'missed', 'failed-to-start']),
  manual: z.boolean(),
  sessionId: id.optional(),
  runId: id.optional(),
  error: z.string().max(LIMITS.answerChars).optional(),
});

export const routineResultSchema: z.ZodType<ProtocolRoutineResult> = z.object({
  runId: id,
  sessionId: id,
  status: z.enum([
    'queued',
    'running',
    'waiting_approval',
    'waiting_input',
    'paused',
    'completed',
    'failed',
    'cancelled',
    'interrupted',
  ]),
  endedAt: timestamp.optional(),
  summary: z.string().max(LIMITS.answerChars).nullable(),
});

export const routineSchema: z.ZodType<ProtocolRoutine> = z.object({
  id,
  name: routineName,
  schedule: routineSchedule,
  prompt: routinePrompt,
  model: z.string().max(LIMITS.nameChars).optional(),
  enabled: z.boolean(),
  limits: routineLimitsSchema.optional(),
  createdAt: timestamp,
  origin: z.enum(['person', 'agent']).optional(),
  nextFireAt: timestamp.nullable(),
  scheduleError: z.string().max(LIMITS.answerChars).nullable(),
  sessionId: id.nullable(),
  running: z.boolean(),
  lastFire: routineFireSchema.nullable(),
  lastResult: routineResultSchema.nullable(),
});
const routineResult = z.object({ routine: routineSchema });

// ---------------------------------------------------------------------------
// M21 — recordatorios del companion
// ---------------------------------------------------------------------------

export const reminderSchema: z.ZodType<ProtocolReminder> = z.object({
  id,
  text: z.string().min(1).max(REMINDER_LIMITS.textChars),
  dueAt: timestamp,
  createdAt: timestamp,
  origin: z.enum(['agent', 'person']),
  status: z.enum(['pending', 'delivered', 'cancelled']),
  endedAt: timestamp.optional(),
  late: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// M22 — vigilantes del companion
// ---------------------------------------------------------------------------

export const watchNoticeSchema: z.ZodType<ProtocolWatchNotice> = z.object({
  watchId: id,
  name: z.string().min(1).max(WATCH_LIMITS.nameChars),
  kind: z.enum(['fired', 'resolved', 'failing', 'suspended']),
  text: z.string().min(1).max(WATCH_LIMITS.noticeChars),
  at: timestamp,
});

// M23 — avisos de degradación
export const healthNoticeSchema: z.ZodType<ProtocolHealthNotice> = z.object({
  cause: z.string().min(1).max(HEALTH_LIMITS.causeChars),
  kind: z.enum(['degraded', 'recovered']),
  area: z.enum(['connectors', 'box']),
  connector: z.string().min(1).max(64).nullable(),
  text: z.string().min(1).max(HEALTH_LIMITS.noticeChars),
  at: timestamp,
});

const watchForMinutes = z.number().int().min(0).max(WATCH_LIMITS.maxForMinutes).optional();
const watchStateValues = z
  .array(z.string().trim().min(1).max(WATCH_LIMITS.stateChars))
  .min(1)
  .max(WATCH_LIMITS.stateValues);
const watchThreshold = z.number().finite();

/**
 * La condición de un vigilante. Es la única definición: `watches/condition.ts`
 * la reutiliza para validar lo que se guarda en `watches.json`.
 */
export const watchConditionSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('state-is'), values: watchStateValues, forMinutes: watchForMinutes })
    .strict(),
  z
    .object({
      kind: z.literal('state-is-not'),
      values: watchStateValues,
      forMinutes: watchForMinutes,
    })
    .strict(),
  z
    .object({ kind: z.literal('above'), threshold: watchThreshold, forMinutes: watchForMinutes })
    .strict(),
  z
    .object({ kind: z.literal('below'), threshold: watchThreshold, forMinutes: watchForMinutes })
    .strict(),
  z.object({ kind: z.literal('changes'), forMinutes: watchForMinutes }).strict(),
]) satisfies z.ZodType<ProtocolWatchCondition>;

const watchArgName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
export const watchArgsSchema: z.ZodType<ProtocolWatchArgs> = z
  .record(
    watchArgName,
    z.union([z.string().max(WATCH_LIMITS.argChars), z.number().finite(), z.boolean()]),
  )
  .refine((a) => Object.keys(a).length <= WATCH_LIMITS.args, {
    message: `at most ${WATCH_LIMITS.args} arguments`,
  });

const watchName = z.string().trim().min(1).max(WATCH_LIMITS.nameChars);
// Como `connectorId` (más abajo) y `CONNECTOR_ID_RE` del manifiesto.
const watchConnector = z.string().regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/);
const watchCheckTool = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
const watchInterval = z.number().int().min(60).max(WATCH_LIMITS.maxIntervalSec);
const watchCooldown = z.number().int().min(0).max(WATCH_LIMITS.maxCooldownMinutes);

export const watchSchema: z.ZodType<ProtocolWatch> = z.object({
  id,
  name: z.string().min(1).max(WATCH_LIMITS.nameChars),
  connector: watchConnector,
  check: watchCheckTool,
  args: watchArgsSchema,
  condition: watchConditionSchema,
  intervalSec: watchInterval,
  cooldownMinutes: watchCooldown,
  notifyResolved: z.boolean(),
  status: z.enum(['active', 'paused']),
  origin: z.enum(['agent', 'person']),
  createdAt: timestamp,
  firing: z.boolean(),
  lastFiredAt: timestamp.nullable(),
  health: z.enum(['ok', 'failing', 'suspended']),
  routineId: id.optional(),
});

export const watchCheckSchema: z.ZodType<ProtocolWatchCheck> = z.object({
  connector: watchConnector,
  connectorName: z.string().min(1).max(LIMITS.nameChars),
  connectorEnabled: z.boolean(),
  tool: watchCheckTool,
  summary: z.string().min(1).max(200),
  minIntervalSec: watchInterval,
  args: z
    .array(
      z.object({
        name: watchArgName,
        type: z.enum(['string', 'number', 'integer', 'boolean']),
        required: z.boolean(),
        description: z.string().min(1).max(200),
        enum: z.array(z.string().min(1).max(64)).max(20).optional(),
        minimum: z.number().finite().optional(),
        maximum: z.number().finite().optional(),
      }),
    )
    .max(WATCH_LIMITS.args),
});

// ---------------------------------------------------------------------------
// M18 — canales externos (Telegram)
// ---------------------------------------------------------------------------

const telegramUserId = z.number().int().safe();
const telegramUserSchema: z.ZodType<ProtocolTelegramUser> = z.object({
  userId: telegramUserId,
  name: z.string().max(200),
  username: z.string().max(64).optional(),
});
export const telegramPairedSchema: z.ZodType<ProtocolTelegramPaired> = z.object({
  userId: telegramUserId,
  name: z.string().max(200),
  username: z.string().max(64).optional(),
  pairedAt: timestamp,
});
export const channelsStatusSchema: z.ZodType<ProtocolChannelsStatus> = z.object({
  telegram: z.object({
    state: z.enum(['not-configured', 'disabled', 'invalid', 'newer', 'running', 'unauthorized']),
    bot: z.object({ id: telegramUserId, username: z.string().min(1).max(64) }).nullable(),
    paired: z.array(telegramPairedSchema).max(16),
    pairing: z
      .object({ expiresAt: timestamp, candidate: telegramUserSchema.nullable() })
      .nullable(),
    lastError: z
      .object({
        kind: z.string().max(LIMITS.nameChars),
        message: z.string().max(LIMITS.answerChars),
        at: timestamp,
      })
      .nullable(),
    lastPollAt: timestamp.nullable(),
  }),
});

// ---------------------------------------------------------------------------
// M20 — conectores del asistente
// ---------------------------------------------------------------------------

const connectorId = z.string().regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/);
export const connectorSchema: z.ZodType<ProtocolConnector> = z.object({
  id: connectorId,
  version: z.string().max(32),
  name: z.string().max(60),
  description: z.string().max(300),
  hosts: z.array(z.string().max(253)).max(32),
  needs: z
    .array(
      z.object({
        name: z.string().max(64),
        description: z.string().max(200),
        configured: z.boolean(),
      }),
    )
    .max(16),
  tools: z
    .array(
      z.object({ name: z.string().max(64), readOnly: z.boolean(), summary: z.string().max(200) }),
    )
    .max(64),
  enabled: z.boolean(),
  enabledAt: timestamp.nullable(),
});
export const connectorsListSchema: z.ZodType<ProtocolConnectorsList> = z.object({
  connectors: z.array(connectorSchema).max(64),
  box: z.object({
    state: z.enum(['unavailable', 'absent', 'stopped', 'running']),
    reason: z.string().max(LIMITS.answerChars).nullable(),
  }),
  readOnly: z.boolean(),
});
const connectorChange = z.object({ connector: connectorSchema, changed: z.boolean() });

// ---------------------------------------------------------------------------
// M11 — conversación guardada, contexto y memoria de sesión
// ---------------------------------------------------------------------------

const memoryItemKind = z.enum([
  'fact',
  'decision',
  'constraint',
  'preference',
  'task',
  'result',
  'entity',
]);

export const historyPageSchema: z.ZodType<ProtocolHistoryPage> = z.object({
  messages: z.array(messageSchema),
  hasMore: z.boolean(),
  total: count,
});

export const contextReportSchema: z.ZodType<ProtocolContextReport> = z.object({
  sessionId: id,
  context: z
    .object({
      window: count,
      reserveOutput: count,
      usableInput: count,
      input: count,
      system: count,
      tools: count,
      globalMemory: count,
      projectMemory: count,
      sessionMemory: count,
      recent: count,
      activeMessages: count,
      estimated: z.boolean(),
      budgets: z.object({
        recent: count,
        sessionMemory: count,
        projectMemory: count,
        globalMemory: count,
        compactAt: z.number().finite(),
        target: z.number().finite(),
      }),
    })
    .nullable(),
  conversation: z
    .object({
      storedMessages: count,
      storedAgentMessages: count,
      activeMessages: count,
      compactions: count,
      lastCompactionAt: timestamp.nullable(),
      lastCompactionError: z.string().nullable(),
      compacting: z.boolean(),
    })
    .nullable(),
  memory: z
    .object({
      enabled: z.boolean(),
      version: count,
      updatedAt: timestamp.nullable(),
      hasSummary: z.boolean(),
      items: z.record(memoryItemKind, count) as unknown as z.ZodType<
        Record<z.infer<typeof memoryItemKind>, number>
      >,
    })
    .nullable(),
});

export const sessionMemorySchema: z.ZodType<ProtocolSessionMemory> = z.object({
  version: count,
  updatedAt: timestamp.nullable(),
  summary: z
    .object({
      text: z.string(),
      sourceCount: count,
      firstSource: z.string().nullable(),
      lastSource: z.string().nullable(),
    })
    .nullable(),
  items: z.array(
    z.object({
      id,
      kind: memoryItemKind,
      key: z.string(),
      text: z.string(),
      status: z.enum(['active', 'superseded', 'done', 'conflict']),
      sources: z.array(z.string()),
      supersedes: z.string().optional(),
      supersededBy: z.string().optional(),
      updatedAt: timestamp,
    }),
  ),
  sourceCursor: z.string().nullable(),
  inherited: z
    .object({
      fromSessionId: z.string(),
      archivedAt: timestamp.nullable(),
      summary: z.string().nullable(),
      pending: z.boolean().optional(),
      items: z.array(
        z.object({
          kind: memoryItemKind,
          key: z.string(),
          text: z.string(),
          conflict: z.boolean().optional(),
          origin: z.object({ sessionId: z.string(), sourceCount: count }),
        }),
      ),
    })
    .nullable()
    .optional(),
});

/** Modo código de Desktop — `git.changes`. */
export const changesSummarySchema: z.ZodType<ProtocolChangesSummary> = z.object({
  isRepo: z.boolean(),
  files: count,
  added: count,
  deleted: count,
  changes: z
    .array(
      z.object({
        path: z.string().min(1).max(LIMITS.pathChars),
        added: count,
        deleted: count,
        status: z.enum(['modified', 'added', 'deleted', 'renamed', 'untracked']),
        binary: z.boolean().optional(),
      }),
    )
    .max(GIT_CHANGES_LIMITS.files),
  truncated: z.boolean(),
});

/** Modo código de Desktop — `git.diff`. */
export const fileDiffSchema: z.ZodType<ProtocolFileDiff> = z.object({
  diff: z.string().max(GIT_DIFF_LIMITS.bytes),
  truncated: z.boolean(),
  binary: z.boolean(),
});

export const undoableTurnSchema: z.ZodType<ProtocolUndoableTurn> = z.object({
  turn: count,
  startedAt: z.string().max(64),
  endedAt: z.string().max(64),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(LIMITS.pathChars),
        status: z.enum(['added', 'modified', 'deleted']),
        additions: count.optional(),
        deletions: count.optional(),
      }),
    )
    .max(TURNS_LIMITS.paths),
  totalFiles: count,
  skipped: count,
});

export const memoryDocumentSchema: z.ZodType<ProtocolMemoryDocument> = z.object({
  content: z.string().max(MEMORY_DOCUMENT_LIMITS.chars),
  truncated: z.boolean(),
});

const toolPattern = z.string().min(1).max(LIMITS.nameChars);
const inspectText = z.string().max(INSPECT_LIMITS.reasonChars);

export const sessionInspectionSchema: z.ZodType<ProtocolSessionInspection> = z.object({
  profile: z
    .object({
      requested: name,
      active: name,
      detection: z
        .object({ detected: z.boolean(), reasons: z.array(inspectText).max(32) })
        .optional(),
      available: z
        .array(
          z.object({
            name,
            description: inspectText,
            allowedTools: z.array(toolPattern).max(INSPECT_LIMITS.tools).nullable(),
            hiddenTools: z.array(toolPattern).max(INSPECT_LIMITS.tools),
            source: z.enum(['builtin', 'config']),
          }),
        )
        .max(INSPECT_LIMITS.profiles),
    })
    .nullable(),
  tools: z
    .array(z.object({ name: toolPattern, source: z.enum(['builtin', 'mcp']) }))
    .max(INSPECT_LIMITS.tools),
  mcp: z.array(z.object({ name, status: name, tools: count })).max(INSPECT_LIMITS.mcpServers),
  plugins: z.object({
    enabled: z.boolean(),
    loaded: z
      .array(z.object({ id: name, source: name, hooks: z.record(name, count) }))
      .max(INSPECT_LIMITS.plugins),
    skipped: z
      .array(z.object({ id: name.optional(), reason: inspectText }))
      .max(INSPECT_LIMITS.plugins),
  }),
  environments: z
    .array(
      z.object({
        name,
        tier: z.enum(['production', 'staging', 'development']),
        policy: z.enum(['allow', 'ask', 'confirm-always']),
        requirePlan: z.boolean(),
        readOnly: z.boolean(),
        confirmation: z.enum(['typed', 'simple']),
        match: z.array(toolPattern).max(INSPECT_LIMITS.patterns),
      }),
    )
    .max(INSPECT_LIMITS.environments),
  truncated: z.boolean(),
});

// ---------------------------------------------------------------------------
// Eventos y snapshots
// ---------------------------------------------------------------------------

const blockSource = z.enum([
  'preflight',
  'read-only',
  'environment',
  'toolset',
  'plan',
  'steering',
  'plugin',
]);

/** Datos de cada evento de estado. Exportado para poder recorrerlo en los tests. */
export const STATE_EVENT_DATA: { [T in StateEventType]: z.ZodType<StateEventData[T]> } = {
  'session.opened': z.object({ session: sessionSchema }),
  'session.updated': z.object({ session: sessionSchema }),
  'session.closed': z.object({ reason: z.enum(['closed', 'host-exit', 'server-shutdown']) }),
  'run.started': z.object({ run: runSchema }),
  'run.updated': z.object({ run: runSchema }),
  'run.completed': z.object({ run: runSchema }),
  'run.failed': z.object({ run: runSchema }),
  'run.cancelled': z.object({ run: runSchema }),
  'message.completed': z.object({ text: z.string() }),
  'tool.started': z.object({ call: toolCallSchema }),
  'tool.completed': z.object({ call: toolCallSchema }),
  'tool.failed': z.object({ call: toolCallSchema, recoverable: z.boolean() }),
  'tool.blocked': z.object({ call: toolCallSchema, source: blockSource }),
  'subagent.started': z.object({ subagent: subagentSchema }),
  'subagent.completed': z.object({ subagent: subagentSchema }),
  'memory.read': z.object({ memory: memoryEventSchema }),
  'memory.write': z.object({ memory: memoryEventSchema }),
  'image.shared': z.object({ image: sharedImageSchema }),
  'context.compressed': z.object({
    tokensBefore: count,
    tokensAfter: count,
    roundsCompressed: count,
  }),
  'todo.updated': z.object({ items: z.array(todoSchema), stale: count }),
  'plan.proposed': z.object({ request: planRequestSchema }),
  'plan.resolved': z.object({
    requestId: id,
    decision: z.enum(['approve', 'reject']),
    plan: planSchema.optional(),
    status: interactionStatus.optional(),
    resolvedBy: resolver.optional(),
  }),
  'plan.step_updated': z.object({ stepId: z.string(), status: planStepStatus }),
  'job.started': z.object({ job: jobSchema }),
  'job.ended': z.object({ job: jobSchema }),
  'steering.queued': z.object({ id, chars: count }),
  'steering.delivered': z.object({ ids: z.array(id), jobs: count }),
  'approval.requested': z.object({ approval: approvalSchema }),
  'approval.resolved': z.object({
    approvalId: id,
    status: z.enum(['approved', 'denied', 'expired', 'cancelled']),
    decision: approvalDecision.optional(),
    resolvedBy: resolver.optional(),
  }),
  'grant.created': z.object({ grant: grantSchema }),
  'grant.ended': z.object({ grantId: id, reason: z.enum(['expired', 'revoked', 'host-changed']) }),
  'question.requested': z.object({ request: questionRequestSchema }),
  'question.resolved': z.object({
    requestId: id,
    answers,
    status: interactionStatus.optional(),
    resolvedBy: resolver.optional(),
  }),
  'reminder.due': z.object({ reminder: reminderSchema }),
  'watch.notice': z.object({ notice: watchNoticeSchema }),
  'health.notice': z.object({ notice: healthNoticeSchema }),
  warning: z.object({ message: z.string() }),
  error: z.object({ message: z.string(), fatal: z.boolean() }),
};

export const VOLATILE_EVENT_DATA: { [T in VolatileEventType]: z.ZodType<VolatileEventData[T]> } = {
  'message.delta': z.object({ text: z.string() }),
  'reasoning.delta': z.object({ text: z.string() }),
};

const eventBase = z.object({
  sessionId: id,
  at: timestamp,
  runId: id.optional(),
  subagentId: id.optional(),
});

const eventHead = z.object({ type: z.string(), data: z.unknown() });

/**
 * Un evento. Se **reconstruye** con las piezas validadas: el resultado solo
 * tiene los campos del contrato, y un evento de estado con `after` o uno
 * volátil con `seq` no pasa.
 */
export const eventSchema: z.ZodType<ProtocolEvent, z.ZodTypeDef, unknown> = z
  .unknown()
  .transform((value, ctx) => {
    const head = eventHead.safeParse(value);
    const base = eventBase.safeParse(value);
    if (!head.success || !base.success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'evento mal formado' });
      return z.NEVER;
    }
    const type = head.data.type;
    const cls = Object.prototype.hasOwnProperty.call(EVENT_CLASS, type)
      ? EVENT_CLASS[type as keyof typeof EVENT_CLASS]
      : undefined;
    if (!cls) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `evento desconocido: ${type}` });
      return z.NEVER;
    }
    const raw = value as Record<string, unknown>;
    const dataSchema: z.ZodTypeAny =
      cls === 'state'
        ? STATE_EVENT_DATA[type as StateEventType]
        : VOLATILE_EVENT_DATA[type as VolatileEventType];
    const data = dataSchema.safeParse(head.data.data);
    if (!data.success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['data'], message: 'data no válido' });
      return z.NEVER;
    }
    const position = z
      .number()
      .int()
      .min(cls === 'state' ? 1 : 0)
      .safeParse(cls === 'state' ? raw.seq : raw.after);
    const foreign = cls === 'state' ? 'after' : 'seq';
    if (!position.success || foreign in raw) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          cls === 'state'
            ? 'un evento de estado lleva seq (≥ 1) y no after'
            : 'un evento volátil lleva after (≥ 0) y no seq',
      });
      return z.NEVER;
    }
    return {
      ...base.data,
      type,
      ...(cls === 'state' ? { seq: position.data } : { after: position.data }),
      data: data.data,
    } as ProtocolEvent;
  });

export const sessionSnapshotSchema: z.ZodType<ProtocolSessionSnapshot> = z.object({
  session: sessionSchema,
  seq,
  run: runSchema.nullable(),
  partial: z.object({ text: z.string(), reasoning: z.string() }),
  toolCalls: z.array(toolCallSchema),
  subagents: z.array(subagentSchema),
  todos: z.array(todoSchema),
  jobs: z.array(jobSchema),
  approvals: z.array(approvalSchema),
  questions: z.array(questionRequestSchema),
  plans: z.array(planRequestSchema),
  grants: z.array(grantSchema).optional(),
  messages: z.array(messageSchema),
  messagesTruncated: z.boolean(),
});

export const overviewSnapshotSchema: z.ZodType<ProtocolOverviewSnapshot> = z.object({
  sessions: z.array(sessionSchema),
  approvals: z.array(approvalSchema),
  questions: z.array(questionRequestSchema),
  plans: z.array(planRequestSchema),
});

// ---------------------------------------------------------------------------
// Parámetros (strict) y resultados (tolerantes) de cada método
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Traspaso (M10)
// ---------------------------------------------------------------------------

const agentMessage: z.ZodType<ProtocolAgentMessage> = z
  .object({
    role: z.enum(['system', 'user', 'assistant', 'tool']),
    content: z.string().nullable(),
    toolCalls: z
      .array(
        // Un nombre vacío (un modelo que lo inventó) es historial válido: no impide traspasar.
        z
          .object({
            id: z.string().max(LIMITS.idChars * 4),
            name: z.string().max(LIMITS.nameChars),
            arguments: z.string(),
          })
          .strict(),
      )
      .optional(),
    toolCallId: z
      .string()
      .max(LIMITS.idChars * 4)
      .optional(),
    name: z.string().max(LIMITS.nameChars).optional(),
  })
  .strict();

/**
 * El contexto que entrega un anfitrión par al traspasar su sesión. Es una
 * entrada (alguien la manda): `strict()`, y se valida **entera** al reunir los
 * trozos, antes de montar nada con ella.
 */
export const handoffContextSchema: z.ZodType<ProtocolHandoffContext> = z
  .object({
    format: z.literal(HANDOFF_FORMAT),
    sessionId: id,
    cwd: z.string().min(1).max(LIMITS.pathChars),
    provider: name,
    model: name,
    agent: name.nullable(),
    readOnly: z.boolean(),
    sessionProfile: name,
    planRef: z.string().min(1).max(LIMITS.pathChars).nullable(),
    usage: z
      .object({
        toolCalls: count,
        tokens: count.nullable(),
        tokenStatus: z.enum(['reported', 'unavailable', 'unsupported']),
      })
      .strict(),
    messages: z.array(agentMessage).min(1).max(HANDOFF_LIMITS.maxMessages),
  })
  .strict();

// PL5.5. Solo datos declarativos. Ningún código, credencial de aprobación ni ruta de carga.
const { extensionAction, extensionView } = (() => {
  const plugin = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
  const token = z.string().uuid();
  const panel = z.string().regex(/^(?:[a-z0-9-]{1,32}\.)?[a-z][a-z0-9-]{0,40}$/);
  const name = z.string().regex(/^\/[a-zA-Z][\w-]{0,62}$/);
  const step = z.number().int().positive();
  const label = z.string().max(150);
  const fraction = z.number().min(0).max(1);
  const extensionAction = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('catalog') }).strict(),
    z.object({ kind: z.literal('panel'), id: panel }).strict(),
    z.object({ kind: z.literal('start'), name, args: z.string().max(8000) }).strict(),
    z.object({ kind: z.literal('poll'), token }).strict(),
    z
      .object({
        kind: z.literal('answer'),
        token,
        step,
        values: z.array(z.string().max(4000)).max(1000),
      })
      .strict(),
    z.object({ kind: z.literal('cancel'), token }).strict(),
  ]);
  const cells = z.array(z.string().max(500)).max(12);
  const content = z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string().max(30000) }).strict(),
    z
      .object({
        type: z.literal('progress'),
        value: fraction,
        label: z.string().max(500).optional(),
      })
      .strict(),
    z
      .object({ type: z.literal('table'), columns: cells.min(1), rows: z.array(cells).max(500) })
      .strict(),
    z.object({ type: z.literal('log'), lines: z.array(z.string().max(2000)).max(1000) }).strict(),
    z.object({ type: z.literal('diff'), lines: z.array(z.string().max(2000)).max(1000) }).strict(),
  ]);
  const options = z.array(z.string().max(250)).min(1).max(1000);
  const field = z
    .object({
      label: z.string().max(100),
      required: z.boolean(),
      value: z.string().max(4000),
      error: z.string().max(160).optional(),
    })
    .strict();
  const dialog = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('select'), title: label, options }).strict(),
    z.object({ kind: z.literal('multiSelect'), title: label, options }).strict(),
    z.object({ kind: z.literal('confirm'), title: label }).strict(),
    z
      .object({ kind: z.literal('form'), title: label, fields: z.array(field).min(1).max(20) })
      .strict(),
    z.object({ kind: z.literal('show'), title: label, content }).strict(),
  ]);
  const extensionView = z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('catalog'),
        panels: z
          .array(
            z
              .object({
                id: panel,
                plugin,
                title: z.string().max(70),
                refreshInterval: z.number().min(1000).max(3600000),
              })
              .strict(),
          )
          .max(128),
        commands: z
          .array(z.object({ name, plugin, description: z.string().max(300) }).strict())
          .max(256),
      })
      .strict(),
    z.object({ kind: z.literal('panel'), id: panel, content }).strict(),
    z
      .object({
        kind: z.literal('running'),
        token,
        plugin,
        progress: z.object({ label, value: fraction }).strict().optional(),
      })
      .strict(),
    z.object({ kind: z.literal('dialog'), token, plugin, step, dialog }).strict(),
    z
      .object({
        kind: z.literal('done'),
        text: z.string().max(30000).optional(),
        prompt: z.string().max(30000).optional(),
      })
      .strict(),
  ]);
  return { extensionAction, extensionView };
})();

const sessionRef = z.object({ sessionId: id }).strict();
const sessionMutation = z.object({ sessionId: id, operationId }).strict();
const subscriptionRef = z.object({ subscriptionId: id }).strict();
const cwd = z.string().min(1).max(LIMITS.pathChars);
/** Rutas de imágenes de un mensaje; quien las lee las confina (`images/store.ts`). */
const imagePaths = z
  .array(z.string().min(1).max(LIMITS.pathChars))
  .min(1)
  .max(LIMITS.imagesPerMessage);
const limit = z.number().int().positive().max(LIMITS.listLimit);
const memoryAgent = z.enum(['assistant', 'companion']);
/** `memory.*`: la del proyecto de `cwd` o la de un agente embebido, nunca las dos. */
function memoryRef<T extends z.ZodRawShape>(shape: z.ZodObject<T>) {
  return shape
    .strict()
    .refine(
      (p) => [p['cwd'], p['agent'], p['sessionId']].filter((v) => v !== undefined).length <= 1,
      { message: 'cwd, agent y sessionId no se combinan: son memorias distintas' },
    );
}
const steerStatus = z.enum(['accepted', 'not-accepting', 'empty', 'too-large']);
const cancelResult = z.object({ status: z.enum(['cancelled', 'not-running']) });
const pauseResult = z.object({
  status: z.enum(['requested', 'already-requested', 'already-paused', 'not-running']),
});
const resumeResult = z.object({ status: z.enum(['resumed', 'not-paused', 'not-running']) });
const runMutation = z.object({ sessionId: id, runId: id.optional(), operationId }).strict();
const runRef = z.object({ sessionId: id, runId: id.optional() }).strict();
const sessionResult = z.object({ session: sessionSchema });
const revertPaths = z.array(z.string().max(LIMITS.pathChars)).max(REVERT_LIMITS.paths);
const revertPlanSchema = z.object({
  turns: z.array(z.number().int().positive()).max(REVERT_LIMITS.turns),
  restore: revertPaths,
  remove: revertPaths,
  conflicts: revertPaths,
  skipped: revertPaths,
  truncated: z.boolean(),
});
const runResult = z.object({ run: runSchema });

const scope = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('overview') }).strict(),
  z
    .object({
      kind: z.literal('session'),
      sessionId: id,
      sinceSeq: seq.optional(),
      volatile: z.boolean().optional(),
    })
    .strict(),
]);

export const PARAMS: { [M in MethodName]: z.ZodType<MethodParams<M>, z.ZodTypeDef, unknown> } = {
  'core.hello': z
    .object({
      protocol: z.number().int().positive(),
      token: z.string().min(1).max(LIMITS.tokenChars),
      client: z.object({ kind: clientKind, name, version: name }).strict(),
      roles: z.array(role).min(1).max(ROLES.length),
      features: z.array(name).max(64).optional(),
      approverKey: z.string().min(1).max(LIMITS.approverKeyChars).optional(),
    })
    .strict(),
  'core.status': empty,
  'core.shutdown': z.object({ force: z.boolean().optional(), operationId }).strict(),

  'agents.list': z.object({ cwd: cwd.optional() }).strict(),
  'skills.list': z.object({ cwd: cwd.optional(), agent: name.optional() }).strict(),
  'models.list': z.object({ provider: name.optional() }).strict(),

  'sessions.list': z.object({ live: z.boolean().optional(), limit: limit.optional() }).strict(),
  'sessions.get': sessionRef,
  'sessions.history': z
    .object({
      sessionId: id,
      before: id.optional(),
      limit: z.number().int().positive().max(HISTORY_LIMITS.pageMessages).optional(),
    })
    .strict(),
  'sessions.context': sessionRef,
  'sessions.memory': sessionRef,
  'sessions.open': z
    .object({
      cwd: cwd.optional(),
      // Reservado y de solo entrada: ver `SessionsOpenParams.env`.
      env: z
        .record(z.string().max(LIMITS.nameChars), z.string().max(LIMITS.envValueChars))
        .refine((v) => Object.keys(v).length <= LIMITS.envVars, 'demasiadas variables')
        .optional(),
      resume: id.optional(),
      agent: name.optional(),
      fresh: z.boolean().optional(),
      provider: name.optional(),
      model: name.optional(),
      readOnly: z.boolean().optional(),
      sessionProfile: name.optional(),
      operationId,
    })
    .strict(),
  'sessions.close': sessionMutation,
  'sessions.setModel': z
    .object({ sessionId: id, model: name, provider: name.optional(), operationId })
    .strict(),
  'sessions.setAgent': z.object({ sessionId: id, agent: name.nullable(), operationId }).strict(),
  'sessions.setReadOnly': z.object({ sessionId: id, readOnly: z.boolean(), operationId }).strict(),
  'sessions.setProfile': z.object({ sessionId: id, profile: name, operationId }).strict(),
  'sessions.inspect': sessionRef,
  'sessions.extensions': sessionRef.extend({ action: extensionAction }),
  'sessions.ask': z
    .object({
      sessionId: id,
      question: z.string().trim().min(1).max(ASK_LIMITS.questionChars),
      operationId,
    })
    .strict(),
  'sessions.turns': sessionRef,
  'sessions.init': z
    .object({
      sessionId: id,
      focus: z.string().trim().max(INIT_LIMITS.focusChars).optional(),
      operationId,
    })
    .strict(),
  'sessions.reloadMcp': sessionMutation,
  'sessions.detach': sessionMutation,
  'sessions.revert': z
    .object({
      sessionId: id,
      turns: z.number().int().positive().max(REVERT_LIMITS.turns).optional(),
      dryRun: z.boolean().optional(),
      force: z.boolean().optional(),
      operationId,
    })
    .strict(),

  'runs.list': z
    .object({ sessionId: id.optional(), active: z.boolean().optional(), limit: limit.optional() })
    .strict(),
  'runs.get': z.object({ runId: id }).strict(),
  'runs.start': z
    .object({
      sessionId: id,
      input: z.string().min(1).max(LIMITS.inputChars),
      mode: z.enum(['normal', 'plan']).optional(),
      images: imagePaths.optional(),
      operationId,
    })
    .strict(),
  'runs.steer': z
    .object({
      sessionId: id,
      text: z.string().max(LIMITS.inputChars),
      images: imagePaths.optional(),
      operationId,
    })
    .strict(),
  'runs.pause': runMutation,
  'runs.resume': runMutation,
  'runs.cancel': runMutation,

  'approvals.list': z.object({ sessionId: id.optional() }).strict(),
  'approvals.resolve': z
    .object({
      sessionId: id.optional(),
      approvalId: id,
      decision: approvalDecision,
      phrase: z.string().max(LIMITS.phraseChars).optional(),
      grant: grantRequest.optional(),
      operationId,
    })
    .strict(),
  'grants.revoke': z.object({ sessionId: id, grantId: id, operationId }).strict(),
  'questions.answer': z
    .object({ sessionId: id.optional(), requestId: id, answers, operationId })
    .strict(),
  'plans.decide': z
    .object({
      sessionId: id.optional(),
      requestId: id,
      decision: z.enum(['approve', 'reject']),
      plan: planSchema.optional(),
      operationId,
    })
    .strict(),

  'jobs.list': sessionRef,
  'jobs.cancel': z.object({ sessionId: id, jobId: id, operationId }).strict(),
  'jobs.background': z.object({ sessionId: id, operationId }).strict(),

  'git.changes': sessionRef,
  'git.diff': z.object({ sessionId: id, path: z.string().min(1).max(LIMITS.pathChars) }).strict(),

  'browser.screen': sessionRef,
  'browser.navigate': z
    .object({
      sessionId: id,
      action: z.enum(BROWSER_NAVIGATE_ACTIONS),
      url: z.string().min(1).max(BROWSER_NAVIGATE_LIMITS.urlChars).optional(),
      operationId,
    })
    .strict()
    .refine((p) => p.action !== 'goto' || p.url !== undefined, {
      message: 'goto needs a url',
      path: ['url'],
    }),

  'memory.status': memoryRef(
    z.object({ cwd: cwd.optional(), agent: memoryAgent.optional(), sessionId: id.optional() }),
  ),
  'memory.documents': sessionRef,
  'memory.decisions': memoryRef(
    z.object({
      cwd: cwd.optional(),
      agent: memoryAgent.optional(),
      sessionId: id.optional(),
      query: z.string().max(LIMITS.queryChars).optional(),
      limit: limit.optional(),
    }),
  ),
  'memory.forget': memoryRef(
    z.object({
      cwd: cwd.optional(),
      agent: memoryAgent.optional(),
      sessionId: id.optional(),
      decisionId: id,
      operationId,
    }),
  ),
  'memory.proposals': memoryRef(z.object({ cwd: cwd.optional(), agent: memoryAgent.optional() })),
  'memory.dream': memoryRef(
    z.object({
      cwd: cwd.optional(),
      agent: memoryAgent.optional(),
      force: z.boolean().optional(),
      operationId,
    }),
  ),
  'memory.applyProposal': memoryRef(
    z.object({ cwd: cwd.optional(), agent: memoryAgent.optional(), proposalId: id, operationId }),
  ),
  'memory.rejectProposal': memoryRef(
    z.object({ cwd: cwd.optional(), agent: memoryAgent.optional(), proposalId: id, operationId }),
  ),
  'memory.changes': memoryRef(
    z.object({
      cwd: cwd.optional(),
      agent: memoryAgent.optional(),
      sessionId: id.optional(),
      limit: limit.optional(),
    }),
  ),
  'memory.undoChange': memoryRef(
    z.object({
      cwd: cwd.optional(),
      agent: memoryAgent.optional(),
      sessionId: id.optional(),
      changeId: id,
      operationId,
    }),
  ),
  'memory.reclassify': z
    .object({
      agent: memoryAgent,
      decisionId: id,
      type: z.enum(PROTOCOL_MEMORY_SECTIONS),
      operationId,
    })
    .strict(),

  'box.status': empty,
  'box.screen': empty,
  'images.get': z
    .object({
      imageId: sharedImageId,
      offset: z.number().int().nonnegative().max(SHARED_IMAGE_LIMITS.maxBytes).optional(),
    })
    .strict(),
  'box.start': z.object({ operationId }).strict(),
  'box.stop': z.object({ operationId }).strict(),
  'box.reset': z.object({ operationId }).strict(),

  'routines.list': empty,
  'routines.add': z
    .object({
      name: routineName,
      schedule: routineSchedule,
      prompt: routinePrompt,
      model: z.string().max(LIMITS.nameChars).optional(),
      enabled: z.boolean().optional(),
      limits: routineLimitsSchema.optional(),
      operationId,
    })
    .strict(),
  'routines.update': z
    .object({
      routineId: id,
      patch: z
        .object({
          name: routineName.optional(),
          schedule: routineSchedule.optional(),
          prompt: routinePrompt.optional(),
          model: z.string().max(LIMITS.nameChars).nullable().optional(),
          enabled: z.boolean().optional(),
          limits: routineLimitsSchema.nullable().optional(),
        })
        .strict(),
      operationId,
    })
    .strict(),
  'routines.remove': z.object({ routineId: id, operationId }).strict(),
  'routines.run': z.object({ routineId: id, operationId }).strict(),

  'reminders.list': empty,
  'reminders.cancel': z.object({ reminderId: id, operationId }).strict(),

  'watches.list': empty,

  'doctor.run': empty,
  'voice.begin': z.object({ sessionId: id, operationId }).strict(),
  'voice.append': z
    .object({
      uploadId: id,
      seq: count.max(1_000_000),
      // PCM16: un número par de bytes, como mucho `chunkBytes`.
      pcm: z
        .string()
        .min(4)
        .max(Math.ceil(VOICE_UPLOAD_LIMITS.chunkBytes / 3) * 4)
        .regex(/^[A-Za-z0-9+/]*={0,2}$/),
      operationId,
    })
    .strict(),
  'voice.end': z.object({ uploadId: id, operationId }).strict(),
  'voice.cancel': z.object({ uploadId: id, operationId }).strict(),
  'watches.add': z
    .object({
      name: watchName,
      connector: watchConnector,
      check: watchCheckTool,
      args: watchArgsSchema.optional(),
      condition: watchConditionSchema,
      intervalSec: watchInterval.optional(),
      cooldownMinutes: watchCooldown.optional(),
      notifyResolved: z.boolean().optional(),
      routineId: id.optional(),
      operationId,
    })
    .strict(),
  'watches.pause': z.object({ watchId: id, operationId }).strict(),
  'watches.resume': z.object({ watchId: id, operationId }).strict(),
  'watches.remove': z.object({ watchId: id, operationId }).strict(),

  'channels.status': empty,
  'channels.reload': z.object({ operationId }).strict(),
  'channels.pairBegin': z.object({ operationId }).strict(),
  'channels.pairConfirm': z.object({ userId: telegramUserId, operationId }).strict(),
  'channels.unpair': z.object({ userId: telegramUserId, operationId }).strict(),

  'connectors.list': empty,
  'connectors.enable': z.object({ connectorId, operationId }).strict(),
  'connectors.disable': z.object({ connectorId, operationId }).strict(),

  'events.subscribe': z.object({ scope }).strict(),
  'events.unsubscribe': subscriptionRef,
  'trace.subscribe': sessionRef,
  'trace.unsubscribe': subscriptionRef,

  'host.register': z
    .object({
      snapshot: sessionSnapshotSchema,
      pid: z.number().int().positive().optional(),
      claim: z.string().min(16).max(128).optional(),
      operationId,
    })
    .strict(),
  'host.publish': z
    .object({
      sessionId: id,
      epoch: z.number().int().positive(),
      snapshot: sessionSnapshotSchema.optional(),
      events: z.array(eventSchema).max(LIMITS.publishBatch),
    })
    .strict()
    .refine((p) => p.snapshot !== undefined || p.events.length > 0, {
      message: 'events or snapshot required',
      path: ['events'],
    }),
  'host.unregister': sessionMutation,
  'host.handoffBegin': z
    .object({
      sessionId: id,
      epoch: z.number().int().positive(),
      seq,
      format: z.literal(HANDOFF_FORMAT),
      chunks: z.number().int().positive().max(HANDOFF_LIMITS.maxChunks),
      chars: z.number().int().positive().max(HANDOFF_LIMITS.maxChars),
      operationId,
    })
    .strict(),
  'host.handoffChunk': z
    .object({
      sessionId: id,
      handoffId: id,
      index: z
        .number()
        .int()
        .nonnegative()
        .max(HANDOFF_LIMITS.maxChunks - 1),
      data: z.string().min(1).max(HANDOFF_LIMITS.chunkChars),
    })
    .strict(),
  'host.handoffCommit': z.object({ sessionId: id, handoffId: id }).strict(),
  'host.handoffAbort': z.object({ sessionId: id, handoffId: id }).strict(),

  'host.cancel': runRef,
  'host.pause': runRef,
  'host.resume': runRef,
  'host.steer': z
    .object({
      sessionId: id,
      text: z.string().max(LIMITS.inputChars),
      images: imagePaths.optional(),
    })
    .strict(),
  'host.resolveApproval': z
    .object({
      sessionId: id,
      approvalId: id,
      decision: approvalDecision,
      phrase: z.string().max(LIMITS.phraseChars).optional(),
      grant: grantRequest.optional(),
      by: resolver,
    })
    .strict(),
  'host.revokeGrant': z.object({ sessionId: id, grantId: id }).strict(),
  'host.answerQuestions': z
    .object({ sessionId: id, requestId: id, answers, by: resolver })
    .strict(),
  'host.decidePlan': z
    .object({
      sessionId: id,
      requestId: id,
      decision: z.enum(['approve', 'reject']),
      plan: planSchema.optional(),
      by: resolver,
    })
    .strict(),
  'host.detach': sessionRef,
};

export const RESULTS: { [M in MethodName]: z.ZodType<MethodResult<M>, z.ZodTypeDef, unknown> } = {
  'core.hello': z.object({
    protocol: z.number().int().positive(),
    server: serverInfo,
    connectionId: z.number().int(),
    capabilities: z.array(capability),
    features: z.array(z.string()),
  }),
  'core.status': serverStatusSchema,
  'core.shutdown': emptyResult,

  'agents.list': z.object({ agents: z.array(agentSchema) }),
  'skills.list': z.object({ skills: z.array(skillSchema) }),
  'models.list': z.object({ models: z.array(modelSchema), error: z.string().optional() }),

  'sessions.list': z.object({ sessions: z.array(sessionSchema) }),
  'sessions.get': z.object({ snapshot: sessionSnapshotSchema }),
  'sessions.history': historyPageSchema,
  'sessions.context': z.object({ report: contextReportSchema }),
  'sessions.memory': z.object({ memory: sessionMemorySchema }),
  'sessions.open': sessionResult.extend({
    archived: z.object({ sessionId: id, memoryCarried: z.boolean() }).optional(),
  }),
  'sessions.close': emptyResult,
  'sessions.setModel': sessionResult,
  'sessions.setAgent': sessionResult,
  'sessions.setReadOnly': sessionResult,
  'sessions.setProfile': sessionResult,
  'sessions.extensions': extensionView,
  'sessions.inspect': z.object({ inspection: sessionInspectionSchema }),
  'sessions.ask': z.object({
    answer: z.string().max(ASK_LIMITS.answerChars),
    truncated: z.boolean(),
  }),
  'sessions.turns': z.object({ turns: z.array(undoableTurnSchema).max(TURNS_LIMITS.turns) }),
  'sessions.init': runResult,
  'sessions.reloadMcp': z.object({
    connected: count,
    total: count,
    warnings: z.array(z.string().max(INSPECT_LIMITS.reasonChars)).max(INSPECT_LIMITS.mcpServers),
  }),
  'sessions.detach': z.object({
    status: z.enum(['detached', 'already-daemon']),
    session: sessionSchema,
  }),
  'sessions.revert': z.object({
    status: z.enum(['planned', 'reverted', 'conflicts', 'nothing', 'failed']),
    plan: revertPlanSchema.nullable(),
  }),

  'runs.list': z.object({ runs: z.array(runSchema) }),
  'runs.get': runResult,
  'runs.start': runResult,
  'runs.steer': z.object({ status: steerStatus }),
  'runs.pause': pauseResult,
  'runs.resume': resumeResult,
  'runs.cancel': cancelResult,

  'approvals.list': z.object({
    approvals: z.array(approvalSchema),
    questions: z.array(questionRequestSchema),
    plans: z.array(planRequestSchema),
  }),
  'approvals.resolve': emptyResult,
  'grants.revoke': z.object({ grant: grantSchema }),
  'questions.answer': emptyResult,
  'plans.decide': emptyResult,

  'jobs.list': z.object({ jobs: z.array(jobSchema) }),
  'jobs.cancel': emptyResult,
  'jobs.background': z.object({
    moved: count,
    errors: z.array(z.string().max(INSPECT_LIMITS.reasonChars)).max(64),
  }),

  'git.changes': z.object({ changes: changesSummarySchema }),
  'git.diff': fileDiffSchema,
  'browser.screen': z.object({
    browser: browserStatusSchema,
    screen: browserScreenSchema.nullable(),
  }),
  'browser.navigate': z.object({ browser: browserStatusSchema }),

  'memory.status': memoryStatusSchema,
  'memory.decisions': z.object({ decisions: z.array(decisionSchema) }),
  'memory.documents': z.object({
    project: memoryDocumentSchema.nullable(),
    global: memoryDocumentSchema.nullable(),
  }),
  'memory.forget': z.object({ removed: z.boolean() }),
  'memory.reclassify': z.object({ updated: z.boolean() }),
  'memory.changes': z.object({ changes: z.array(memoryChangeSchema).max(LIMITS.listLimit) }),
  'memory.undoChange': z.object({ undone: z.boolean(), message: z.string().max(1000) }),
  'memory.proposals': z.object({ proposals: z.array(proposalSchema) }),
  'memory.dream': dreamResultSchema,
  'memory.applyProposal': z.object({ applied: z.boolean(), message: z.string().max(1000) }),
  'memory.rejectProposal': z.object({ rejected: z.boolean(), message: z.string().max(1000) }),

  'box.status': boxResult,
  'box.screen': z.object({ screen: boxScreenSchema }),
  'images.get': z.object({
    image: z.object({
      id: sharedImageId,
      mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
      bytes: count.max(SHARED_IMAGE_LIMITS.maxBytes),
    }),
    offset: count,
    data: z
      .string()
      .max(Math.ceil(SHARED_IMAGE_LIMITS.chunkBytes / 3) * 4)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
    next: count.nullable(),
  }),
  'box.start': boxResult,
  'box.stop': boxResult,
  'box.reset': boxResult,

  'routines.list': z.object({ routines: z.array(routineSchema), readOnly: z.boolean() }),
  'routines.add': routineResult,
  'routines.update': routineResult,
  'routines.remove': routineResult,
  'routines.run': z.object({ fire: routineFireSchema, routine: routineSchema }),

  'reminders.list': z.object({ reminders: z.array(reminderSchema), readOnly: z.boolean() }),
  'reminders.cancel': z.object({ reminder: reminderSchema }),

  'watches.list': z.object({
    watches: z.array(watchSchema).max(WATCH_LIMITS.watches),
    checks: z.array(watchCheckSchema).max(500),
    readOnly: z.boolean(),
  }),
  'watches.add': z.object({ watch: watchSchema }),
  'watches.pause': z.object({ watch: watchSchema }),
  'watches.resume': z.object({ watch: watchSchema }),
  'watches.remove': z.object({ watch: watchSchema }),

  'doctor.run': z.object({ report: doctorReportSchema }),
  'voice.begin': z.object({
    uploadId: id,
    sampleRate: z.literal(VOICE_UPLOAD_LIMITS.sampleRate),
    maxSeconds: z.number().positive().max(VOICE_UPLOAD_LIMITS.maxSeconds),
    chunkBytes: count.max(VOICE_UPLOAD_LIMITS.chunkBytes),
  }),
  'voice.append': z.object({ seconds: z.number().nonnegative() }),
  'voice.end': z.object({
    transcript: z.object({
      text: z.string().max(20_000),
      durationSec: z
        .number()
        .nonnegative()
        .max(VOICE_UPLOAD_LIMITS.maxSeconds + 1),
      capped: z.boolean(),
      device: z.enum(['gpu', 'cpu', 'unconfirmed']),
    }),
  }),
  'voice.cancel': emptyResult,

  'channels.status': channelsStatusSchema,
  'channels.reload': channelsStatusSchema,
  'channels.pairBegin': z.object({
    code: z.string().min(1).max(64),
    link: z.string().url().max(256),
    expiresAt: timestamp,
  }),
  'channels.pairConfirm': z.object({ paired: telegramPairedSchema }),
  'channels.unpair': z.object({ removed: z.boolean() }),

  'connectors.list': connectorsListSchema,
  'connectors.enable': connectorChange,
  'connectors.disable': connectorChange,

  'events.subscribe': z.object({ subscriptionId: id, mode: z.enum(['replay', 'snapshot']) }),
  'events.unsubscribe': emptyResult,
  'trace.subscribe': z.object({ subscriptionId: id }),
  'trace.unsubscribe': emptyResult,

  'host.register': z.object({
    claim: z.string().min(16).max(128),
    epoch: z.number().int().positive(),
  }),
  'host.publish': emptyResult,
  'host.unregister': emptyResult,
  'host.handoffBegin': z.object({ handoffId: id }),
  'host.handoffChunk': emptyResult,
  'host.handoffCommit': z.object({ session: sessionSchema, epoch: z.number().int().positive() }),
  'host.handoffAbort': emptyResult,

  'host.cancel': cancelResult,
  'host.pause': pauseResult,
  'host.resume': resumeResult,
  'host.steer': z.object({ status: steerStatus }),
  'host.resolveApproval': emptyResult,
  'host.revokeGrant': z.object({ grant: grantSchema }),
  'host.answerQuestions': emptyResult,
  'host.decidePlan': emptyResult,
  'host.detach': z.object({ status: z.literal('detached') }),
};

export const NOTIFICATION_PARAMS: {
  [N in NotificationName]: z.ZodType<NotificationParams<N>, z.ZodTypeDef, unknown>;
} = {
  events: z.object({ subscriptionId: id, events: z.array(eventSchema) }),
  snapshot: z.object({ subscriptionId: id, snapshot: sessionSnapshotSchema }),
  overview: z.object({ subscriptionId: id, overview: overviewSnapshotSchema }),
  'trace.records': z.object({
    subscriptionId: id,
    sessionId: id,
    reset: z.boolean(),
    format: z.number().int(),
    records: z.array(z.record(z.unknown())),
  }),
  goodbye: z.object({ reason: z.enum(['shutdown', 'replaced', 'protocol-error', 'idle']) }),
};

/** Las tablas cubren exactamente los métodos y notificaciones del contrato. */
export const SCHEMA_COVERAGE = {
  methods: Object.keys(METHODS) as MethodName[],
  notifications: [...NOTIFICATIONS],
};

// --- clientes: de JSON sin tipar a lo que entienden `follow.ts`/`overview.ts` (M12)

/** Una foto de sesión validada, o `null` si no cumple el contrato. */
export function parseSessionSnapshot(raw: unknown): ProtocolSessionSnapshot | null {
  const parsed = sessionSnapshotSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Una foto de conjunto validada, o `null` si no cumple el contrato. */
export function parseOverviewSnapshot(raw: unknown): ProtocolOverviewSnapshot | null {
  const parsed = overviewSnapshotSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Clasifica un evento recibido sin tipar (`followSession` decide qué hacer con
 * cada clase). Un tipo de estado desconocido con `seq` no es inválido: un
 * daemon más nuevo puede añadir eventos dentro de la v1.
 */
export function classifyEvent(raw: unknown): ClassifiedEvent {
  const parsed = eventSchema.safeParse(raw);
  if (parsed.success) return { kind: 'event', event: parsed.data };
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') return { kind: 'invalid' };
  if (Object.prototype.hasOwnProperty.call(EVENT_CLASS, raw.type)) return { kind: 'invalid' };
  const { seq, at, sessionId } = raw;
  if (typeof sessionId !== 'string') return { kind: 'invalid' };
  if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 1 && !('after' in raw)) {
    return { kind: 'unknown-state', sessionId, seq, at: typeof at === 'number' ? at : 0 };
  }
  return 'after' in raw ? { kind: 'skip' } : { kind: 'invalid' };
}
