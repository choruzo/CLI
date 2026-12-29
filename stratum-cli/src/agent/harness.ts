import { randomUUID } from 'node:crypto';
import type { ModelVision, StratumConfig } from '../config/schema.js';
import type { ScreenshotBuffer } from './screenshots.js';
import type { BrowserManager } from '../browser/manager.js';
import type { UserImageBuffer } from './user-images.js';
import type { SkillRegistry } from '../skills/registry.js';
import type { IProvider, CompletionRequest } from '../providers/base.js';
import type { ToolSchema } from '../providers/base.js';
import { StreamBuffer, ThinkTagSplitter } from '../providers/openai-compatible.js';
import { streamWithRetry } from '../providers/retry.js';
import { ProviderError } from '../providers/errors.js';
import { normalizeUsage } from '../providers/cache.js';
import type { RawTimings, RawUsage } from '../providers/cache.js';
import {
  addCostTotal,
  computeCostUsd,
  emptyCostTotal,
  hasBillableTokens,
} from '../providers/pricing.js';
import type { CostTotal, Pricing } from '../providers/pricing.js';
import { addCallUsage, emptyTurnUsage, type TurnUsage } from './usage.js';
import type {
  AgentEvent,
  AgentMode,
  Message,
  Plan,
  PlanDecision,
  PlanStepStatus,
  QuestionAnswer,
  TokenAccounting,
  ToolBlockSource,
  ToolCallReady,
  ToolContext,
  RunOptions,
  WorkspaceConfinement,
} from './types.js';
import type { ToolRegistry, DispatchResult, ToolsetFilter } from '../tools/registry.js';
import {
  ToolDispatcher,
  composeToolsetFilters,
  isToolVisibleForProfile,
} from '../tools/registry.js';
import { READ_ONLY_TOOLSET, requirePlanViolation } from '../tools/call-policy.js';
import { diagnosisSchemas, diagnosisScope, diagnosisVeto, scopeGuide } from './diagnosis-scope.js';
import { callEffects, isDeclaredReadOnlyMcp } from '../tools/environments.js';
import {
  PLAN_ALLOWLIST,
  PLAN_READ_ONLY_CALL_TOOLS,
  PRESENT_PLAN_TOOL,
  UPDATE_PLAN_TOOL,
  makePlanFromProposal,
  buildExecutionInjection,
  isPlanComplete,
} from './plan.js';
import { DELEGATE_TASK_TOOL } from '../tools/agent/delegate.js';
import { planTriage, triageProgress, type TriageBranch } from './incident-triage.js';
import {
  QUESTION_TOOL,
  parseQuestionInput,
  formatQuestionAnswers,
  resolveQuestionAnswers,
} from '../tools/question.js';
import { TODO_TOOL } from '../tools/todo.js';
import { untilAborted } from './concurrency.js';
import type { PauseUnit } from './pause.js';
import type { PluginHost } from '../plugins/host.js';
import type { PluginAgentRef } from '../plugins/api.js';
import { CANCELLED_BY_USER, appendRuntimeNotice } from './cancel.js';
import {
  FINAL_ANSWER_NOTICE,
  MAX_STUCK_ROUNDS,
  OBSERVING_TOOLS,
  REPEAT_CUT_ERROR,
  REPEAT_CUT_SUGGESTION,
  REPEAT_STOP_WARNING,
  RepeatTracker,
  formatRepeatNotice,
} from './repeat.js';
import { MAIN_JOB_SCOPE } from '../jobs/types.js';
import { formatJobNotificationLine, formatJobNotifications } from '../tools/jobs.js';
import { SUPERSEDED_BY_STEERING, formatRuntimeUpdates, isRuntimeUpdatesMessage } from './inbox.js';
import type { JobNotification } from '../jobs/types.js';
import { TEST_EVIDENCE_TOOL } from '../tools/tdd.js';
import { DIAGNOSIS_TOOL, isObservation } from '../tools/infra/names.js';
import { IncidentProgress } from './incident-progress.js';
import {
  applyIncidentPrompt,
  DIAGNOSIS_GUIDE,
  DIAGNOSIS_HINT,
  IncidentLedger,
  presentEvidence,
  incidentPromptMessage,
  type EvidenceSink,
} from './incident.js';
import {
  TddError,
  TddLedger,
  applyTddToSystemMessage,
  formatTddSnapshot,
  type TddRecordInput,
} from './tdd.js';
import {
  TodoError,
  TodoList,
  applyTodoToSystemMessage,
  formatTodoSnapshot,
  type TodoInput,
} from './todo.js';
import { truncateToolOutput } from '../tools/truncate.js';
import { redactText } from '../security/redact-output.js';
import type { ProfileLoader } from './profiles.js';
import { ChangeTracker, changeFromToolCall } from './risk.js';
import { serializeSubagentResult, generateSubagentId } from './subagent.js';
import { executeDelegations, resolveDelegationProfile, type DelegationJob } from './delegation.js';
import { getDecisionMemory } from '../memory/decision-memory.js';
import { getLogger } from '../logging/index.js';
import type { FileStateTracker } from '../tools/fs/file-state.js';
import type { DiagnosticsProvider } from './types.js';
import { tracedCompletion } from '../trace/llm-call.js';
import type { TraceScope } from '../trace/recorder.js';
import { processSessionEnv, type SessionEnv } from '../runtime/session-env.js';
import type { CompactionOutcome } from '../conversation/session-conversation.js';
import { sessionMemoryChars, type ContextBudget } from './context-builder.js';

const log = getLogger('agent');

// Fix #4: respeta toolErrorFormat de config (spec 12.3)
function formatToolError(
  toolName: string,
  error: string,
  format: 'xml' | 'json' = 'xml',
  suggestion?: string,
): string {
  const hint =
    suggestion ?? 'Review the error above and adjust the tool call parameters accordingly.';
  if (format === 'json') {
    return JSON.stringify({ tool: toolName, error, suggestion: hint });
  }
  return `<tool_error>\n  <tool>${toolName}</tool>\n  <error>${error}</error>\n  <suggestion>${hint}</suggestion>\n</tool_error>`;
}

// ---------------------------------------------------------------------------
// Resultado de compresión (para emitir eventos desde el loop)
// ---------------------------------------------------------------------------
export type CompressionResult =
  | { kind: 'skipped' }
  | { kind: 'compressed'; tokensBefore: number; tokensAfter: number; roundsCompressed: number }
  | {
      kind: 'truncated';
      tokensBefore: number;
      tokensAfter: number;
      roundsRemoved: number;
      /** Por qué no sirvió el resumen LLM (ausente si no había compresor). */
      compressorError?: string;
    }
  /** `/compact` forzado: el resumen falló y no hacía falta truncar nada. */
  | { kind: 'failed'; error: string }
  | { kind: 'pressure'; compressorError?: string } // zona protegida sola ya supera umbral
  /**
   * M11 — la compactación a la memoria de sesión falló y aún cabe: no se quitó
   * nada (nunca se trunca a ciegas una sesión con memoria) y se reintenta en
   * la siguiente ocasión.
   */
  | { kind: 'deferred'; error: string }
  /**
   * M11 — no cabe y no se pudo compactar: el turno se para con un error
   * explícito en vez de borrar contenido arbitrario.
   */
  | { kind: 'full'; error: string };

/**
 * M11 — lo que el `ContextManager` necesita de una sesión con memoria de
 * sesión para compactar en vez de resumir en línea o truncar. Lo implementa
 * `StratumAgent` sobre su `SessionConversation`.
 */
export interface SessionCompactor {
  /** Presupuesto vigente (sigue al modelo activo). */
  budget(): ContextBudget;
  /** Tokens estimados de las definiciones de tools: también ocupan la entrada. */
  overheadTokens(): number;
  /** Registra en el store lo nuevo del historial (antes de quitar nada). */
  record(messages: Message[]): void;
  /** Extrae y resume el trozo y guarda la memoria. Solo con `ok` se puede quitar. */
  compact(
    chunk: Message[],
    tokens: { before: number; after: number },
    signal?: AbortSignal,
    trace?: TraceScope,
  ): Promise<CompactionOutcome>;
  /** Pone la memoria vigente en el system prompt. */
  applyMemory(messages: Message[]): void;
  /** El trozo ya salió del contexto: guarda qué queda activo. */
  committed(messages: Message[]): void;
}

/**
 * Lo que necesita el resumen para reutilizar el prefijo que el backend acaba
 * de cachear (`agent.compressionReusePrefix`): las tools de la petición del
 * loop, su sesión y quién la atiende.
 */
export interface CompressionPrefix {
  tools: ToolSchema[];
  sessionId?: string;
  /** Provider que atiende ahora el loop: tras un fallback no es el del compresor. */
  provider?: IProvider;
}

/** Timeout por defecto del resumen LLM: un modelo local con razonamiento tarda ~40 s. */
export const DEFAULT_COMPRESSION_TIMEOUT_MS = 120_000;

/** Tope por mensaje en la entrada del compresor: el resumen necesita el hilo, no los volcados. */
const COMPRESSOR_TOOL_CHARS = 1_500;
const COMPRESSOR_TEXT_CHARS = 4_000;

/** Exportado para el modelo de guion de `stratum eval`, que reconoce por él la petición. */
export const COMPRESSOR_PROMPT =
  'Summarize the conversation below so an agent can continue the work without it. ' +
  'At most 500 words. Preserve: the user requests and goals, technical decisions and ' +
  'their reasons, files read or changed, commands run and their outcome, errors found, ' +
  'and what is still pending. Write in the language the user writes in. ' +
  'Output only the summary.';

/**
 * Marcas de la instrucción del resumen con prefijo. Va al final de la petición
 * (un `user` propio, o pegada al `user` final si el historial acaba en uno):
 * todo lo anterior es el prompt que el loop acaba de mandar. Exportadas para
 * el modelo de guion de `stratum eval`.
 */
export const COMPRESSOR_PREFIX_OPEN = '<context_compression_request>';
export const COMPRESSOR_PREFIX_CLOSE = '</context_compression_request>';

const COMPRESSOR_PREFIX_PROMPT =
  'This is not a message from the user: the conversation above is about to be shortened. ' +
  'Summarize it so an agent can continue the work without it. ' +
  'At most 500 words. Preserve: the user requests and goals, technical decisions and ' +
  'their reasons, files read or changed, commands run and their outcome, errors found, ' +
  'and what is still pending. Write in the language the user writes in. ' +
  'Do not call any tool. Output only the summary.';

/** Hueco para el propio resumen (≤500 palabras) en la petición con prefijo. */
const COMPRESSOR_OUTPUT_RESERVE = 2_048;

/**
 * Instrucción del resumen con prefijo. El modelo ve el historial entero, así
 * que se le dice dónde empieza lo que se queda literal (la cola y, si la hay,
 * la tarea anclada): solo hace falta resumir lo anterior.
 */
function compressorPrefixInstruction(tailStart: Message | undefined, anchored: boolean): string {
  let keep = '';
  if (tailStart) {
    const text = (tailStart.content ?? '').replace(/\s+/g, ' ').trim();
    const where = text
      ? `the ${tailStart.role} message that starts with "${text.slice(0, 120)}"`
      : tailStart.tool_calls?.length
        ? `the assistant message that calls ${tailStart.tool_calls.map((tc) => tc.function.name).join(', ')}`
        : `the last ${tailStart.role} message`;
    keep =
      ` The most recent messages, from ${where} onward,` +
      `${anchored ? " and the user's current request" : ''} stay in the conversation verbatim:` +
      ' summarize what comes before them.';
  }
  return `${COMPRESSOR_PREFIX_OPEN}\n${COMPRESSOR_PREFIX_PROMPT}${keep}\n${COMPRESSOR_PREFIX_CLOSE}`;
}

/**
 * Error del compresor. `cancelled` distingue la cancelación del usuario de un
 * fallo: cancelar no debe tocar el historial. `timedOut`: el backend no
 * contestó a tiempo. `rejected`: el backend rechazó esta petición concreta
 * (un error no reintentable, p. ej. un 400 por `tool_choice`) o devolvió un
 * resumen vacío; solo eso justifica probar con la petición del digest.
 */
class CompressorError extends Error {
  constructor(
    message: string,
    readonly cancelled = false,
    readonly timedOut = false,
    readonly rejected = false,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// ContextManager — §12.4
// ---------------------------------------------------------------------------
export class ContextManager {
  /** Dato real de `usage.prompt_tokens` del último LLM call (null = no disponible aún). */
  private lastPromptTokens: number | null = null;

  /**
   * Tokens por "char-token" del proxy, calibrado con el último `usage` real
   * (null = sin dato todavía → se usa el proxy chars/3.5 sin corregir).
   */
  private tokenRatio: number | null = null;
  /** Coste fijo del catálogo ofrecido. No crece al incorporar resultados. */
  private toolTokens = 0;
  private calibrationSample: { promptTokens: number; proxyTokens: number } | null = null;

  /** Modo de compresión activo (F6). 'conservative' sube el umbral y conserva más rondas. */
  private mode: 'normal' | 'conservative' = 'normal';

  /** M11 — con memoria de sesión, lo antiguo se compacta ahí en vez de resumirse en línea. */
  private session: SessionCompactor | null = null;

  /**
   * Última petición del loop: cuántos mensajes llevaba, el system y el último
   * de ellos, sus tools (serializadas) y el modelo. Es lo que el backend tiene
   * en caché; el resumen con prefijo lo necesita para saber qué parte de su
   * petición no lo estaría.
   */
  private lastSent: {
    count: number;
    system: Message | undefined;
    last: Message | undefined;
    tools: string;
    model: string;
  } | null = null;

  constructor(
    private readonly contextWindow: number,
    private readonly baseKeepRounds: number,
    private readonly provider?: IProvider,
    private readonly model?: string,
    private readonly baseCompressionThreshold = 0.8,
    private readonly compressorModel?: string,
    private readonly compressionTimeoutMs = DEFAULT_COMPRESSION_TIMEOUT_MS,
    /** Nombre del provider en la config: solo para la traza de la llamada del compresor. */
    private readonly providerName?: string,
    /** `agent.compressionReusePrefix`: el resumen manda el historial tal cual. */
    private readonly reusePrefix = false,
    private readonly plugins?: PluginHost,
  ) {}

  setCompressionMode(mode: 'normal' | 'conservative'): void {
    this.mode = mode;
  }

  /** M11 — engancha (o suelta) la compactación a la memoria de sesión. */
  attachSession(session: SessionCompactor | null): void {
    this.session = session;
  }

  /**
   * Factor que corrige el proxy chars/3.5 con el último `usage` real (1 sin
   * dato): tokens reales por token del proxy, el mismo que `estimateCalibrated`.
   * Se multiplica por el proxy de mensajes más el catálogo ofrecido.
   * `lastCalibration` mantiene el desglose de solo mensajes para M11.
   */
  get calibration(): number {
    return this.tokenRatio ?? 1;
  }

  /**
   * El último `prompt_tokens` con el que se calibró y el proxy (chars/3.5) de
   * los mensajes de esa request, para quien reparte la entrada por capas
   * (`StratumAgent.getContextReport`); `null` sin dato.
   */
  get lastCalibration(): { promptTokens: number; proxyTokens: number } | null {
    return this.calibrationSample;
  }

  /** Umbral efectivo según el modo (F6: en conservative se sube a ≥0.92). */
  private get compressionThreshold(): number {
    return this.mode === 'conservative'
      ? Math.max(this.baseCompressionThreshold, 0.92)
      : this.baseCompressionThreshold;
  }

  /** Rondas protegidas efectivas según el modo (F6: en conservative se duplican). */
  private get keepRounds(): number {
    return this.mode === 'conservative' ? this.baseKeepRounds * 2 : this.baseKeepRounds;
  }

  // -------------------------------------------------------------------------
  // Estimación de tokens — cascada §12.4
  // -------------------------------------------------------------------------

  /**
   * Registra el `usage.prompt_tokens` reportado por el provider.
   *
   * Si se pasan los mensajes con los que se hizo ese request, se calibra el
   * proxy chars/3.5 contra el tokenizador real del modelo: la constante fija
   * se desvía con facilidad un 40% (código y texto repetitivo tokenizan mucho
   * mejor que prosa), lo que hace comprimir de más o de menos.
   */
  /**
   * El historial se sustituyó por completo (`/clear`, reanudar otra sesión): el
   * último `prompt_tokens` ya no describe nada. La calibración del tokenizador
   * se conserva, es del modelo y no del historial.
   */
  forgetLastUsage(): void {
    this.lastPromptTokens = null;
    this.toolTokens = 0;
    this.lastSent = null;
  }

  /** El loop manda `messages` al modelo (antes de añadir la respuesta). */
  recordSent(messages: Message[], tools: ToolSchema[] = [], model = this.model ?? ''): void {
    const definitions = JSON.stringify(tools);
    this.toolTokens = tools.length ? Math.ceil(definitions.length / 3.5) : 0;
    this.lastSent = {
      count: messages.length,
      system: messages[0],
      last: messages[messages.length - 1],
      tools: definitions,
      model,
    };
  }

  /**
   * Cuántos mensajes del principio de `messages` son los de la última petición
   * del loop; `null` si no lo sabemos o si el prefijo ya no es aquel. El
   * historial solo crece por el final entre peticiones: si el último mensaje
   * mandado ya no está en su sitio, algo lo rehízo (compresión, `/clear`,
   * reanudar); si cambió el system (`rebuildSystemPrompt`), las tools (modo
   * plan, MCP) o el modelo, la caché se pierde desde el principio.
   */
  private sentPrefixLength(messages: Message[], tools: ToolSchema[]): number | null {
    const sent = this.lastSent;
    if (!sent || sent.count === 0 || sent.count > messages.length) return null;
    if (messages[0] !== sent.system || messages[sent.count - 1] !== sent.last) return null;
    if (sent.model !== this.model || sent.tools !== JSON.stringify(tools)) return null;
    return sent.count;
  }

  recordUsage(promptTokens: number, messages?: Message[]): void {
    this.lastPromptTokens = promptTokens;
    if (messages) {
      const chars = this.estimateFromChars(messages);
      if (chars > 0 && promptTokens > 0) {
        // El provider cuenta las definiciones una vez. Absorberlas en la
        // pendiente volvería a cobrarlas por cada nueva línea del historial.
        this.tokenRatio = promptTokens / (chars + this.toolTokens);
        this.calibrationSample = { promptTokens, proxyTokens: chars };
      }
      log.debug('context calibration', { promptTokens, proxy: chars, ratio: this.tokenRatio });
    }
  }

  /** Estima tokens a partir de chars cuando no hay dato del provider. */
  private estimateFromChars(messages: Message[]): number {
    let chars = 0;
    for (const msg of messages) {
      if (msg.content) chars += incidentPromptMessage(msg).content!.length;
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          chars += tc.function.name.length + tc.function.arguments.length;
        }
      }
    }
    return Math.ceil(chars / 3.5);
  }

  /**
   * Devuelve uso actual del contexto. `estimated=true` cuando se usa proxy chars/3.5.
   *
   * `lastPromptTokens` es el `prompt_tokens` del LLM call **anterior**: no incluye
   * la respuesta del assistant ni los tool results inyectados después (que llegan a
   * ~30k chars ≈ 8.5k tokens tras el truncado del dispatcher). Tomar el máximo de
   * ambas fuentes evita que la compresión se dispare tarde — o nunca — cuando una
   * sola tool ha metido un cuarto de la ventana de contexto desde el último usage.
   */
  usage(messages: Message[]): { used: number; max: number; pct: number; estimated: boolean } {
    const fromChars = this.estimateCalibrated(messages);
    const real = this.lastPromptTokens;

    const used = real !== null ? Math.max(real, fromChars) : fromChars;
    // Solo es dato "real" mientras el proxy por chars no lo supere.
    const estimated = real === null || fromChars > real;

    const max = this.contextWindow;
    const pct = max > 0 ? Math.round((used / max) * 100) : 0;
    return { used, max, pct, estimated };
  }

  /** Proxy por chars corregido con la calibración del tokenizador real. */
  private estimateCalibrated(messages: Message[]): number {
    const raw = this.estimateFromChars(messages) + this.toolTokens;
    return this.tokenRatio !== null ? Math.ceil(raw * this.tokenRatio) : raw;
  }

  // Mantener firma compatible con los tests existentes
  estimateTokens(messages: Message[]): number {
    return this.estimateFromChars(messages);
  }

  // -------------------------------------------------------------------------
  // Compresión — §12.4
  // -------------------------------------------------------------------------

  /**
   * Comprime el historial si supera el umbral configurado (default 80%).
   * Modifica `messages` en el lugar. Devuelve el resultado para emitir eventos.
   * `signal` es la cancelación del turno: cancelar durante el resumen deja el
   * historial intacto. Con `trace`, la llamada del compresor queda registrada
   * como `context-compression`. Con `prefix` (y `agent.compressionReusePrefix`),
   * el resumen reutiliza el prompt de la última petición del loop.
   */
  async maybeCompress(
    messages: Message[],
    signal?: AbortSignal,
    trace?: TraceScope,
    prefix?: CompressionPrefix,
  ): Promise<CompressionResult> {
    if (prefix)
      this.toolTokens = prefix.tools.length
        ? Math.ceil(JSON.stringify(prefix.tools).length / 3.5)
        : 0;
    if (this.session) return this.compactSession(this.session, messages, signal, false, trace);
    // Sin redondear: `pct` viene de Math.round y un 80.4% real se leería como 0.80.
    const { used, max } = this.usage(messages);
    if (max > 0 && used / max <= this.compressionThreshold) return { kind: 'skipped' };
    return this.compress(messages, signal, false, trace, prefix);
  }

  /**
   * Comprime el historial **sin comprobar el umbral** (Hito 10): es la vía que
   * usa `/compact`, donde el usuario pide la compresión explícitamente y el
   * contexto está, por definición, por debajo del umbral automático.
   */
  async compress(
    messages: Message[],
    signal?: AbortSignal,
    forced = true,
    trace?: TraceScope,
    prefix?: CompressionPrefix,
  ): Promise<CompressionResult> {
    if (this.session) return this.compactSession(this.session, messages, signal, forced, trace);
    const tokensBefore = this.usage(messages).used;
    const zone = this.buildProtectedZone(messages);
    const oldMessages = zone.compressible.map((i) => messages[i]!);

    if (oldMessages.length === 0) {
      // Toda la conversación está en zona protegida — presión irresolvible
      return { kind: 'pressure' };
    }

    // -----------------------------------------------------------------------
    // Intento 1: compresión vía LLM call
    // -----------------------------------------------------------------------
    let compressorError: string | undefined;
    if (this.provider) {
      try {
        const summary = await this.summarize(messages, zone, oldMessages, signal, trace, prefix);
        this.applySummary(messages, zone, summary);
        this.sanitizeToolPairing(messages);
        // Invalidar cache de tokens reales (el historial cambió)
        this.lastPromptTokens = null;

        const tokensAfter = this.estimateCalibrated(messages);
        const newPct = this.contextWindow > 0 ? tokensAfter / this.contextWindow : 0;
        if (forced || newPct <= this.compressionThreshold) {
          return {
            kind: 'compressed',
            tokensBefore,
            tokensAfter,
            roundsCompressed: oldMessages.length,
          };
        }
        compressorError = 'the summary did not bring the context below the threshold';
      } catch (err) {
        if (err instanceof CompressorError && err.cancelled) return { kind: 'skipped' };
        // Caso A: falla → no reintentar → ir a truncado duro
        compressorError = err instanceof Error ? err.message : String(err);
        log.warn('context compressor failed', { error: compressorError });
      }
    }

    // -----------------------------------------------------------------------
    // Caso B: truncado duro
    // -----------------------------------------------------------------------
    return this.hardTruncate(messages, tokensBefore, compressorError);
  }

  /**
   * M11 — compactación a la memoria de sesión. A partir de `compactAt` del
   * presupuesto de entrada, se toman las unidades **más antiguas** fuera de la
   * zona protegida (un `user`, o un assistant con sus resultados) hasta que lo
   * que queda baje del objetivo; se extraen y resumen a la memoria, y solo si
   * eso se guardó salen del contexto. Siguen en el `ConversationStore`.
   *
   * Nunca trunca: si la compactación falla, el historial queda como estaba
   * (`deferred`) y, si ya no cabe, el turno se para (`full`).
   */
  private async compactSession(
    session: SessionCompactor,
    messages: Message[],
    signal: AbortSignal | undefined,
    forced: boolean,
    trace: TraceScope | undefined,
  ): Promise<CompressionResult> {
    const budget = session.budget();
    const usable = budget.usableInput;
    const overhead = session.overheadTokens();
    const { used: before, ratio } = this.sessionInput(messages, overhead);
    if (!forced && before / usable <= budget.compactAt) return { kind: 'skipped' };

    const zone = this.buildProtectedZone(messages);
    const fullError =
      'the conversation no longer fits in the model context window and nothing old enough can be compacted';
    if (zone.compressible.length === 0) {
      return before >= usable ? { kind: 'full', error: fullError } : { kind: 'pressure' };
    }

    // Unidades en orden: un assistant arrastra sus resultados de tool.
    const units: number[][] = [];
    for (let k = 0; k < zone.compressible.length; k++) {
      const i = zone.compressible[k]!;
      const unit = [i];
      if (messages[i]?.role === 'assistant') {
        while (
          k + 1 < zone.compressible.length &&
          zone.compressible[k + 1] === unit[unit.length - 1]! + 1 &&
          messages[zone.compressible[k + 1]!]?.role === 'tool'
        ) {
          unit.push(zone.compressible[++k]!);
        }
      }
      units.push(unit);
    }

    // Hueco para que la memoria crezca hasta su tope, en las unidades de `before`.
    const memoryNow = Math.ceil((sessionMemoryChars(messages) / 3.5) * ratio);
    const growth = Math.max(0, budget.sessionMemory - memoryNow);
    const target = budget.target * usable;
    let remaining = before;
    const chosen: number[] = [];
    for (const unit of units) {
      if (!forced && remaining + growth <= target) break;
      chosen.push(...unit);
      remaining -= Math.ceil(this.estimateFromChars(unit.map((i) => messages[i]!)) * ratio);
    }
    const chunk = chosen.map((i) => messages[i]!);

    // Un fallo del store o de la memoria (disco) antes de quitar nada es un
    // aplazamiento como cualquier otro, nunca una excepción en mitad del turno.
    let outcome: CompactionOutcome;
    try {
      session.record(messages);
      outcome = await session.compact(
        chunk,
        { before, after: Math.max(0, remaining) },
        signal,
        trace,
      );
    } catch (err) {
      const error = `conversation store failed: ${err instanceof Error ? err.message : String(err)}`;
      log.warn('session compaction failed before removing anything');
      return before >= usable
        ? { kind: 'full', error: `${fullError} (${error})` }
        : { kind: 'deferred', error };
    }
    if (!outcome.ok) {
      if (outcome.cancelled || outcome.reason === 'busy') return { kind: 'skipped' };
      return before >= usable
        ? { kind: 'full', error: `${fullError} (${outcome.error})` }
        : { kind: 'deferred', error: outcome.error };
    }

    const drop = new Set(chunk);
    const kept = messages.filter((m) => !drop.has(m));
    messages.splice(0, messages.length, ...kept);
    // Muchas plantillas exigen que tras el system venga un `user`.
    if (messages[1] && messages[1].role !== 'user') {
      messages.splice(1, 0, {
        role: 'user',
        content:
          '<context_compacted>Earlier messages of this conversation were moved to the session memory.</context_compacted>',
      });
    }
    this.sanitizeToolPairing(messages);
    session.applyMemory(messages);
    // La memoria ya está guardada: si no se puede anotar qué queda activo, se
    // registra y el turno sigue (el siguiente cierre de turno lo vuelve a intentar).
    try {
      session.committed(messages);
    } catch (err) {
      log.warn('context state not saved after compaction', {
        error: err instanceof Error ? err.name : 'unknown',
      });
    }
    this.lastPromptTokens = null;
    return {
      kind: 'compressed',
      tokensBefore: before,
      tokensAfter: this.sessionInput(messages, overhead).used,
      roundsCompressed: chunk.length,
    };
  }

  /**
   * M11 — entrada en tokens con las tools (`overhead`: proxy chars/3.5 de sus
   * definiciones) y el factor con que se mide. `prompt_tokens` ya incluye las
   * tools, así que el factor sale de dividir entre los dos proxies (mensajes +
   * tools), como en `StratumAgent.getContextReport`: sumar `overhead` encima de
   * `usage().used` las contaba dos veces y compactaba antes de tiempo.
   */
  private sessionInput(messages: Message[], overhead: number): { used: number; ratio: number } {
    const sample = this.calibrationSample;
    const proxy = sample ? sample.proxyTokens + overhead : 0;
    const ratio = sample && proxy > 0 ? sample.promptTokens / proxy : 1;
    const fromChars = Math.ceil((this.estimateFromChars(messages) + overhead) * ratio);
    const real = this.lastPromptTokens;
    return { used: real !== null ? Math.max(real, fromChars) : fromChars, ratio };
  }

  // -------------------------------------------------------------------------
  // Helpers privados
  // -------------------------------------------------------------------------

  /**
   * Zona protegida (§12.4):
   *  - el system prompt (índice 0);
   *  - la **cola**: las últimas `keepRounds` respuestas del assistant con sus
   *    tool results, más el `user` que abre la primera si va justo delante. En
   *    un chat sin tools cada assistant es una ronda; en un turno agéntico, una
   *    iteración;
   *  - el **ancla**: si la cola no contiene ningún `user` (un turno agéntico
   *    largo), el último `user` anterior a ella, que es la tarea en curso. Sin
   *    él, tras comprimir el agente seguiría trabajando sin saber para qué.
   *
   * Lo comprimible es todo lo que hay entre el system y la cola salvo el ancla.
   */
  private buildProtectedZone(messages: Message[]): {
    tailStart: number;
    anchor: number | null;
    compressible: number[];
  } {
    let tailStart = messages.length;
    let assistants = 0;
    for (let i = messages.length - 1; i > 0 && assistants < this.keepRounds; i--) {
      if (messages[i]?.role === 'assistant') {
        assistants++;
        tailStart = i;
      }
    }
    if (assistants < this.keepRounds) tailStart = 1;
    if (tailStart > 1 && messages[tailStart - 1]?.role === 'user') tailStart--;

    // Un `user` que solo lleva avisos del runtime (steering entregado tras una
    // respuesta sin tools) no es la tarea: ni cuenta como que la cola ya la
    // contiene, ni puede ser el ancla. La tarea sigue siendo la petición real.
    const isTask = (m: Message | undefined): boolean =>
      m?.role === 'user' && !isRuntimeUpdatesMessage(m.content);
    let anchor: number | null = null;
    const tailHasUser = messages.slice(tailStart).some(isTask);
    if (!tailHasUser) {
      for (let i = tailStart - 1; i > 0; i--) {
        if (isTask(messages[i])) {
          anchor = i;
          break;
        }
      }
    }

    const compressible: number[] = [];
    for (let i = 1; i < tailStart; i++) if (i !== anchor) compressible.push(i);
    return { tailStart, anchor, compressible };
  }

  /**
   * Sustituye lo comprimible por el resumen sin romper la alternancia de roles
   * (varias plantillas de chat rechazan dos `assistant` seguidos o que el
   * primer mensaje tras el system no sea `user`):
   *  - con ancla, la cola empieza por un assistant: el resumen va en su texto,
   *    justo después de la tarea, que queda literal;
   *  - si la cola empieza por un `user`, el resumen lo precede en su texto;
   *  - si no, el resumen es un `user` propio tras el system.
   */
  private applySummary(
    messages: Message[],
    zone: { tailStart: number; anchor: number | null },
    summary: string,
  ): void {
    const block = `<summary>\n${summary}\n</summary>`;
    const prepend = (msg: Message): Message => ({
      ...msg,
      content: msg.content ? `${block}\n\n${msg.content}` : block,
    });

    const head: Message[] = [messages[0]!];
    const tail = messages.slice(zone.tailStart);
    if (zone.anchor !== null) head.push(messages[zone.anchor]!);

    if (tail[0] && (zone.anchor !== null || tail[0].role === 'user')) {
      tail[0] = prepend(tail[0]);
    } else {
      head.push({ role: 'user', content: block });
    }
    messages.splice(0, messages.length, ...head, ...tail);
  }

  /**
   * Repara el emparejamiento assistant↔tool tras una compresión (red de seguridad).
   *
   * La API OpenAI-compatible rechaza con 400 tanto un `tool` sin el assistant que lo
   * pidió como un assistant con `tool_calls` sin todas sus respuestas. Como el
   * historial se muta en el lugar, un 400 aquí no es recuperable: la sesión queda
   * rota para siempre. Por eso se sanea siempre, aunque las rutas de compresión ya
   * intenten mantener el invariante por su cuenta.
   */
  private sanitizeToolPairing(messages: Message[]): void {
    // 1) Eliminar tool results huérfanos.
    let openIds = new Set<string>();
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg) continue;
      if (msg.role === 'assistant') {
        openIds = new Set((msg.tool_calls ?? []).map((tc) => tc.id));
        continue;
      }
      if (msg.role === 'tool') {
        if (!msg.tool_call_id || !openIds.has(msg.tool_call_id)) {
          messages.splice(i, 1);
          i--;
        }
        continue;
      }
      openIds = new Set(); // user/system cierran el bloque de tool calls
    }

    // 2) Rellenar tool_calls sin respuesta con un placeholder mínimo.
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || msg.role !== 'assistant' || !msg.tool_calls?.length) continue;

      let j = i + 1;
      const answered = new Set<string>();
      while (j < messages.length && messages[j]?.role === 'tool') {
        const id = messages[j]?.tool_call_id;
        if (id) answered.add(id);
        j++;
      }

      const missing = msg.tool_calls.filter((tc) => !answered.has(tc.id));
      if (missing.length === 0) continue;

      messages.splice(
        j,
        0,
        ...missing.map(
          (tc): Message => ({
            role: 'tool',
            tool_call_id: tc.id,
            content: '<elided reason="context_compression"/>',
          }),
        ),
      );
    }
  }

  /**
   * Truncado duro: elimina lo comprimible de más antiguo a más reciente, por
   * unidades (un `user`, o un assistant con sus tool results), hasta bajar del
   * umbral. La zona protegida —ancla incluida— nunca se toca.
   */
  private hardTruncate(
    messages: Message[],
    tokensBefore: number,
    compressorError?: string,
  ): CompressionResult {
    let { tailStart, anchor } = this.buildProtectedZone(messages);
    let roundsRemoved = 0;
    let removedAny = false;

    const belowThreshold = () => {
      const tokens = this.estimateCalibrated(messages);
      return this.contextWindow > 0 && tokens / this.contextWindow <= this.compressionThreshold;
    };

    while (!belowThreshold()) {
      const start = anchor === 1 ? 2 : 1;
      if (start >= tailStart) break; // No queda nada que eliminar

      // Un assistant arrastra los `tool` que le responden: quedarían huérfanos y
      // el provider rechazaría el historial con un 400 irrecuperable.
      let end = start + 1;
      if (messages[start]?.role === 'assistant') {
        while (end < tailStart && messages[end]?.role === 'tool') end++;
      }
      const count = end - start;
      if (messages[start]?.role === 'user' || messages[start]?.role === 'assistant') {
        roundsRemoved++;
      }
      messages.splice(start, count);
      tailStart -= count;
      if (anchor !== null && anchor > start) anchor -= count;
      removedAny = true;
    }

    // Lo que queda tras el system puede empezar por un assistant (se cortó una
    // ronda por la mitad, o solo queda la cola): muchas plantillas exigen que
    // la conversación empiece por `user`.
    if (removedAny && messages[1] && messages[1].role !== 'user') {
      messages.splice(1, 0, {
        role: 'user',
        content:
          '<context_truncated>Older messages were removed to fit the context window.</context_truncated>',
      });
    }

    this.sanitizeToolPairing(messages);

    const tokensAfter = this.estimateCalibrated(messages);
    this.lastPromptTokens = null;

    const newPct = this.contextWindow > 0 ? tokensAfter / this.contextWindow : 0;
    if (newPct > this.compressionThreshold) {
      return compressorError ? { kind: 'pressure', compressorError } : { kind: 'pressure' };
    }
    // `/compact` por debajo del umbral con el compresor caído: no hacía falta
    // truncar, así que no hay nada que decir salvo que el resumen falló.
    if (!removedAny && compressorError) return { kind: 'failed', error: compressorError };

    return compressorError
      ? { kind: 'truncated', tokensBefore, tokensAfter, roundsRemoved, compressorError }
      : { kind: 'truncated', tokensBefore, tokensAfter, roundsRemoved };
  }

  /**
   * Texto que ve el compresor. Incluye las tool calls (sin ellas cada
   * iteración llegaba como un «assistant:» vacío y el resumen no podía decir
   * qué se leyó ni qué se ejecutó) y recorta cada mensaje: un volcado de 30k
   * caracteres no aporta al resumen y podría desbordar la propia petición.
   */
  private compressorInput(oldMessages: Message[], anchor?: Message, extra = ''): string {
    const names = new Map<string, string>();
    const lines: string[] = [];
    for (const msg of oldMessages) {
      if (msg.role === 'assistant') {
        const parts = [`[assistant]`];
        if (msg.content) parts.push(truncateToolOutput(msg.content, COMPRESSOR_TEXT_CHARS));
        for (const tc of msg.tool_calls ?? []) {
          names.set(tc.id, tc.function.name);
          parts.push(
            `-> ${tc.function.name}(${truncateToolOutput(tc.function.arguments, COMPRESSOR_TEXT_CHARS / 4)})`,
          );
        }
        lines.push(parts.join('\n'));
      } else if (msg.role === 'tool') {
        const name = (msg.tool_call_id && names.get(msg.tool_call_id)) || 'tool';
        lines.push(
          `[${name} result]\n${truncateToolOutput(incidentPromptMessage(msg).content ?? '', COMPRESSOR_TOOL_CHARS)}`,
        );
      } else {
        lines.push(
          `[${msg.role}]\n${truncateToolOutput(msg.content ?? '', COMPRESSOR_TEXT_CHARS)}`,
        );
      }
    }

    // La propia petición tiene que caber en la ventana con sitio para el resumen.
    const ratio = this.tokenRatio ?? 1;
    const budgetChars = Math.max(8_000, Math.floor(((this.contextWindow * 0.6) / ratio) * 3.5));
    const conversation = truncateToolOutput(lines.join('\n\n'), budgetChars - extra.length);

    const context = anchor?.content
      ? `The user's current request stays in the conversation verbatim; use it as context:\n${truncateToolOutput(anchor.content, COMPRESSOR_TEXT_CHARS)}\n\n`
      : '';
    return `${COMPRESSOR_PROMPT}\n\n${context}<conversation>\n${conversation}\n</conversation>${extra}`;
  }

  /**
   * Resume lo antiguo. Con `agent.compressionReusePrefix` y si sale a cuenta
   * (ver `prefixRequest`), primero con el historial tal cual; si el backend
   * rechaza esa petición (error no reintentable, p. ej. un 400 por
   * `tool_choice: 'none'`, o un resumen vacío), con el digest: es otra
   * petición, no un reintento de la misma. Un fallo de red, un 5xx/429 o el
   * timeout van directos al Caso A de §12.4, como el fallo del digest.
   */
  private async summarize(
    messages: Message[],
    zone: { tailStart: number; anchor: number | null },
    oldMessages: Message[],
    signal: AbortSignal | undefined,
    trace: TraceScope | undefined,
    prefix: CompressionPrefix | undefined,
  ): Promise<string> {
    const anchor = zone.anchor !== null ? messages[zone.anchor] : undefined;
    const hints = this.plugins?.hasHook('compaction.context')
      ? await this.plugins.compactionContext(signal)
      : '';
    const extra = hints ? '\n\n# Plugin context' + hints : '';
    const digest = this.compressorInput(oldMessages, anchor, extra);
    const withPrefix = this.prefixRequest(messages, zone, prefix, digest, extra);
    if (withPrefix) {
      try {
        return await this.callCompressor(withPrefix, signal, trace);
      } catch (err) {
        if (!(err instanceof CompressorError) || !err.rejected) throw err;
        log.warn('context compressor with the cached prefix failed; using the digest', {
          error: err.message,
        });
      }
    }
    return this.callCompressor(
      {
        messages: [{ role: 'user', content: digest }],
        model: this.compressorModel ?? this.model ?? '',
      },
      signal,
      trace,
    );
  }

  /**
   * Petición del resumen que reutiliza el prefijo de la última del loop: los
   * mismos mensajes, tools y sesión, y la instrucción al final, con las tools
   * en `tool_choice: 'none'`. `null` si no aplica: opción apagada, sin datos
   * del loop, otro modelo de compresión, otro provider (fallback), una
   * petición que no cabría en la ventana con el resumen (el digest sí recorta)
   * o que no sale a cuenta.
   *
   * Sale a cuenta si lo que quedaría **fuera** de caché (lo añadido desde la
   * última petición del loop, más la instrucción) es menor que el digest
   * entero. No suele: la compresión salta justo después de que un resultado
   * grande de tool entre en el historial, y eso es lo que no está en caché
   * (el digest lo recorta a 1 500 caracteres). Sin saber qué se mandó (no hay
   * petición registrada, o el historial cambió debajo), no se arriesga.
   * Son estimaciones del proxy por caracteres para decidir, no métricas.
   */
  private prefixRequest(
    messages: Message[],
    zone: { tailStart: number; anchor: number | null },
    prefix: CompressionPrefix | undefined,
    digest: string,
    extra: string,
  ): Omit<CompletionRequest, 'stream' | 'signal'> | null {
    if (!this.reusePrefix || !prefix || !this.model) return null;
    if (this.compressorModel && this.compressorModel !== this.model) return null;
    if (prefix.provider && prefix.provider !== this.provider) return null;

    const ratio = this.tokenRatio ?? 1;
    const instruction =
      compressorPrefixInstruction(messages[zone.tailStart], zone.anchor !== null) + extra;
    const instructionTokens = Math.ceil((instruction.length / 3.5) * ratio);
    const fits =
      this.contextWindow <= 0 ||
      this.usage(messages).used + instructionTokens + COMPRESSOR_OUTPUT_RESERVE <=
        this.contextWindow;
    if (!fits) return null;

    const sent = this.sentPrefixLength(messages, prefix.tools);
    if (sent === null) return null;
    const uncached =
      Math.ceil(this.estimateFromChars(messages.slice(sent)) * ratio) + instructionTokens;
    const digestTokens = Math.ceil((digest.length / 3.5) * ratio);
    log.debug('context compressor request', {
      uncachedWithPrefix: uncached,
      digest: digestTokens,
    });
    if (uncached >= digestTokens) return null;

    // Nunca dos `user` seguidos: si el historial acaba en uno, la instrucción
    // va pegada detrás de su texto (el prefijo cacheado llega hasta ahí).
    const last = messages[messages.length - 1];
    const requestMessages: Message[] =
      last?.role === 'user'
        ? [
            ...messages.slice(0, -1),
            { ...last, content: last.content ? `${last.content}\n\n${instruction}` : instruction },
          ]
        : [...messages, { role: 'user', content: instruction }];
    const tools = prefix.tools.length > 0 ? prefix.tools : undefined;
    return {
      messages: requestMessages.map(incidentPromptMessage),
      ...(tools ? { tools, toolChoice: 'none' as const } : {}),
      model: this.model,
      sessionId: prefix.sessionId,
    };
  }

  /** Llama al LLM para comprimir el historial antiguo. */
  private async callCompressor(
    base: Omit<CompletionRequest, 'stream' | 'signal'>,
    signal?: AbortSignal,
    trace?: TraceScope,
  ): Promise<string> {
    if (signal?.aborted) throw new CompressorError('cancelled', true);
    if (!this.provider || !this.model) throw new CompressorError('no provider for compression');

    const timeout = AbortSignal.timeout(this.compressionTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    // Un `<think>` al principio es razonamiento (backends que no lo separan a
    // `reasoning_content`): no es parte del resumen.
    const think = new ThinkTagSplitter();
    let result = '';

    try {
      for await (const chunk of tracedCompletion({
        origin: 'context-compression',
        provider: this.provider,
        providerName: this.providerName,
        request: { ...base, stream: true, signal: combined },
        trace,
        cancelSignal: signal,
      })) {
        const content = chunk.choices?.[0]?.delta?.content;
        if (content) result += think.feed(content).text;
      }
    } catch (err) {
      if (signal?.aborted) throw new CompressorError('cancelled', true);
      if (timeout.aborted) {
        throw new CompressorError(
          `timed out after ${Math.round(this.compressionTimeoutMs / 1000)} s`,
          false,
          true,
        );
      }
      // Lo no reintentable (un 4xx) es un rechazo de esta petición, no un fallo
      // del backend: otra petición distinta puede servir.
      const rejected = err instanceof ProviderError && !err.retryable;
      throw new CompressorError(
        err instanceof Error ? err.message : String(err),
        false,
        false,
        rejected,
      );
    }
    if (signal?.aborted) throw new CompressorError('cancelled', true);
    result += think.flush().text;

    const summary = result.trim();
    // Un resumen vacío no sustituye a nada: sería borrar el historial.
    if (!summary) {
      throw new CompressorError('the compressor returned an empty summary', false, false, true);
    }
    return summary;
  }
}

// ---------------------------------------------------------------------------
// ReactLoop
// ---------------------------------------------------------------------------
export class ReactLoop {
  private readonly dispatcher: ToolDispatcher;
  /** Entorno de la sesión: de aquí salen el `cwd` y las variables del `ToolContext`. */
  private readonly env: SessionEnv;
  private readonly contextManager: ContextManager;
  /** Lista de tareas del turno (Hito 11). De sesión cuando `extras.todos` la aporta. */
  private readonly todos: TodoList;
  /** Write-log acumulado (Hito 12). De sesión cuando `extras.changes` lo aporta. */
  private readonly changes: ChangeTracker;
  /** Evidencia del ciclo TDD (Hito 13). De sesión cuando `extras.tdd` la aporta. */
  private readonly tdd: TddLedger;
  private readonly incidents: IncidentLedger;
  /** Iteraciones del loop realmente ejecutadas en el último run (Hito 8: usage). */
  private _iterations = 0;
  /**
   * Tokens acumulados (best-effort) del último run (Hito 8B). Solo se incrementa
   * cuando el backend devuelve `usage`; 0 si no. Fuente del `usage.tokens` de los
   * subagentes y del presupuesto duro-si-hay-métrica `maxTokens`.
   */
  private _tokensUsed = 0;
  /**
   * Contabilidad con estado (Hito 13). `_usageReports` cuenta chunks que
   * trajeron `usage`; `_completedRequests`, streams que terminaron sin
   * cancelarse. Con los dos se distingue «aún no hay dato» de «este backend
   * nunca lo manda», que es justo lo que antes se degradaba en silencio.
   */
  private _usageReports = 0;
  private _completedRequests = 0;
  /** El aviso de presupuesto sin métrica se emite una sola vez por loop. */
  private _warnedUnmeteredBudget = false;
  /**
   * Desglose del turno en curso (UX-3): tokens por concepto, caché, tiempos y
   * coste. Se reinicia en cada `run` y crece con una entrada por request.
   */
  private _turnUsage: TurnUsage = emptyTurnUsage();
  /** Coste acumulado del turno; `incomplete` cuando algún tramo quedó sin precio. */
  private _turnCost: CostTotal = emptyCostTotal();

  constructor(
    private readonly provider: IProvider,
    private readonly registry: ToolRegistry,
    private readonly messages: Message[],
    private readonly config: StratumConfig,
    private readonly model: string,
    contextWindow: number,
    /**
     * Router opcional (Hito 6). Cuando se pasa, el loop usa el provider activo
     * del router en cada intento y, si el activo falla antes de emitir tokens,
     * conmuta automáticamente al siguiente provider (`advanceProvider`).
     */
    private readonly router?: {
      getActive(): IProvider;
      readonly model: string;
      readonly hasFallback: boolean;
      readonly providerName: string;
      /**
       * Precio del provider/modelo activos (UX-3). Se lee al empezar cada
       * request: con fallback, cada llamada se factura con quien la atendió.
       */
      readonly pricing?: Pricing;
      /** M15 — visión declarada del modelo activo; ausente = sin visión. */
      readonly vision?: ModelVision;
      advanceProvider(): { name: string; model: string; primaryRetry?: boolean } | null;
    },
    /**
     * Extras Hito 8: `profiles` permite al loop padre resolver perfiles al
     * interceptar delegate_task; `toolsetFilter` restringe el toolset cuando este
     * loop ES un subagente (perfil + profundidad = 1).
     */
    private readonly extras?: {
      profiles?: ProfileLoader;
      toolsetFilter?: ToolsetFilter;
      /**
       * `ContextManager` de sesión (lo aporta `StratumAgent`). El loop vive un
       * solo turno, pero la calibración del estimador de tokens y el último
       * `usage` real deben sobrevivir entre turnos: sin esto, la barra de estado
       * y `/compact` vuelven al proxy chars/3.5 sin corregir.
       */
      contextManager?: ContextManager;
      /**
       * Lista de tareas de la sesión (Hito 11). Como el `ContextManager`, vive
       * fuera del loop: la lista tiene que sobrevivir entre turnos para que la
       * detección de staleness cuente turnos de verdad. Sin ella, `todo` sigue
       * existiendo pero arranca vacía en cada turno.
       */
      todos?: TodoList;
      /**
       * Acumulador del cambio de la sesión (Hito 12). Como los todos, vive
       * fuera del loop: el aviso de «reviewer protection» mide el diff de toda
       * la sesión, no el de un turno.
       */
      changes?: ChangeTracker;
      /**
       * Registro de evidencia TDD (Hito 13). Como los todos y el write-log,
       * vive fuera del loop: un ciclo RED → GREEN abarca varios turnos.
       */
      tdd?: TddLedger;
      incidents?: IncidentLedger;
      /** Solo los hijos reciben el canal de lecturas originales del padre. */
      evidenceSink?: EvidenceSink;
      failedReadSink?: import('./incident.js').FailedReadSink;
      /**
       * Skills de la sesión, descubiertas por `StratumAgent` (Hito 12). El loop
       * las pone en el `ToolContext` (`read_skill`) y las pasa a los subagentes.
       */
      skills?: SkillRegistry;
      /**
       * Versión de cada fichero vista por este agente (`read_file`), que
       * `write_file` consulta antes de sobrescribir. De sesión: una lectura de
       * un turno vale para escribir en el siguiente.
       */
      fileState?: FileStateTracker;
      /**
       * Stratum Desktop D2 — workspace al que se confinan las tools de fichero.
       * Se pasa en el `ToolContext` y hace de `cwd`.
       */
      workspace?: WorkspaceConfinement;
      /**
       * Entorno de la sesión (`cwd` y variables). Lo aporta `StratumAgent` y lo
       * heredan los subagentes. Sin él —un loop suelto— se usa el del proceso.
       */
      env?: SessionEnv;
      /**
       * Diagnósticos del language server (UX-2b). Lo aporta `StratumAgent` cuando
       * la config lo activa; los subagentes heredan el mismo manager.
       */
      diagnostics?: DiagnosticsProvider;
      /**
       * M15 — capturas de pantalla que el modelo puede ver (las últimas). De
       * sesión, como los todos: el loop vive un turno. Sin él, una captura se
       * queda en sus metadatos y el modelo no la ve.
       */
      screenshots?: ScreenshotBuffer;
      /**
       * Imágenes que adjuntó el usuario (las últimas). De sesión, como las
       * capturas; sin él, un mensaje con imagen se queda en su marca de texto.
       */
      userImages?: UserImageBuffer;
      /**
       * Navegador de la sesión (`src/browser/`). Solo el agente principal: los
       * subagentes no lo reciben (y su filtro oculta las `browser_*`).
       */
      browser?: BrowserManager;
      /**
       * PL1 — plugins de la sesión (los aporta `StratumAgent`). Llegan al
       * `ToolContext` y los heredan los subagentes: una guarda no se salta
       * delegando.
       */
      plugins?: PluginHost;
      /** Quién es este loop para los hooks de plugin. Ausente → el principal. */
      pluginAgent?: PluginAgentRef;
    },
  ) {
    this.env = extras?.env ?? processSessionEnv();
    // Fix #3: pasa maxToolRetries al dispatcher para aplicarlo en sesión
    this.dispatcher = new ToolDispatcher(registry, config.agent.maxToolRetries);
    // Sin lista de sesión (tests, subagentes) el loop usa una propia: `todo`
    // sigue funcionando dentro del turno, solo que no persiste entre turnos.
    this.todos = extras?.todos ?? new TodoList();
    this.changes = extras?.changes ?? new ChangeTracker();
    this.tdd = extras?.tdd ?? new TddLedger();
    this.incidents = extras?.incidents ?? new IncidentLedger(this.env.cwd, config, messages);
    this.contextManager =
      extras?.contextManager ??
      new ContextManager(
        contextWindow,
        config.agent.compressionKeepRounds,
        provider,
        model,
        config.agent.compressionThreshold,
        config.agent.compressorModel,
        config.agent.compressionTimeoutMs,
        router?.providerName,
        config.agent.compressionReusePrefix,
        extras?.plugins,
      );
  }

  /**
   * Un turno del loop. Mientras corre, el loop consta en el controlador de
   * pausa del run (si lo hay): `paused` solo es cierto cuando todos los loops
   * que podrían empezar algo esperan en un punto seguro.
   */
  async *run(opts?: RunOptions): AsyncGenerator<AgentEvent> {
    const unit = opts?.pause?.enter();
    try {
      yield* this.runLoop(opts, unit);
    } finally {
      unit?.leave();
    }
  }

  private async *runLoop(opts?: RunOptions, pauseUnit?: PauseUnit): AsyncGenerator<AgentEvent> {
    const signal = opts?.signal ?? new AbortController().signal;
    const pause = opts?.pause;
    const fmt = this.config.agent.toolErrorFormat;
    const compressionMode = opts?.compressionMode ?? 'normal';
    this.contextManager.setCompressionMode(compressionMode);

    // Hito 7 — Plan & Execute. El modo puede transitar 'plan' → 'execute' en el
    // mismo turno tras la aprobación del usuario; por eso es estado mutable y el
    // toolset se recalcula por iteración.
    let mode: AgentMode = opts?.mode ?? 'normal';
    let plan: Plan | null = opts?.plan ?? null;
    const persistPlan = (done: boolean): void => {
      if (plan) {
        try {
          opts?.onPlanPersist?.(plan, done);
        } catch {
          /* la persistencia del plan es auxiliar: nunca aborta el loop */
        }
      }
    };

    // Reanudación / ejecución directa: si ya hay un plan aprobado y entramos en
    // modo execute, inyectarlo como checklist de trabajo (§12.6).
    // isResumePlan=true indica que el preámbulo de reanudación ya fue inyectado
    // en core.ts (incluye los estados de cada paso); no re-inyectar.
    if (mode === 'execute' && plan && !opts?.isResumePlan) {
      this.messages.push({ role: 'user', content: buildExecutionInjection(plan) });
      persistPlan(isPlanComplete(plan));
    }

    // Hito 17 — el modo read-only se compone con el filtro del perfil (sesión,
    // agente o subagente): el modelo no ve lo que no podría ejecutar.
    // El alcance se congela antes de procesar el primer lote diagnóstico.
    // El texto de una delegación o una salida posterior nunca lo amplía.
    let request = opts?.diagnose;
    const incidentRequest = () =>
      (request ??= [...this.messages].reverse().find((m) => m.role === 'user')?.content ?? '');
    let bounds = opts?.diagnosisScope;
    const triage = this.extras?.evidenceSink ? triageProgress(bounds) : undefined;
    const scope = () =>
      (bounds ??= diagnosisScope(
        incidentRequest(),
        this.config,
        this.incidents.limits,
        this.incidents.active ? this.incidents.targets : [],
      ));
    const explicitDiagnosis =
      opts?.diagnose !== undefined ||
      (opts?.diagnosisTargets !== undefined && !opts.diagnosisScope && scope().postMortem === true);
    let reminded = false;
    let reportClosed = false;
    let rejectedWithoutAccess = 0;
    let diagnosing =
      explicitDiagnosis || this.incidents.active || opts?.diagnosisTargets !== undefined;
    const activeTargets = () =>
      opts?.diagnosisTargets?.length
        ? opts.diagnosisTargets
        : this.incidents.active || reportClosed
          ? this.incidents.targets
          : [];
    let readOnly = opts?.readOnly === true || diagnosing;
    let toolsetFilter = composeToolsetFilters(
      this.extras?.toolsetFilter,
      readOnly ? READ_ONLY_TOOLSET : undefined,
    );
    // `requirePlan` escala a modo plan una sola vez por turno.
    let planEscalated = false;
    const jobScope = opts?.jobScope ?? MAIN_JOB_SCOPE;
    const inbox = opts?.inbox;

    // Hito 2.5 (F7): la tanda de preguntas es ÚNICA por run. Una segunda llamada
    // a `question` se rechaza con tool_error recuperable para que un modelo
    // pequeño no convierta el turno en un interrogatorio.
    let questionsAsked = false;

    // Hito 11 — lista de tareas. `beginTurn` avanza el contador de staleness y
    // limpia una lista ya terminada; el evento repinta la UI al reanudar una
    // sesión con tareas abiertas, antes de que el modelo diga nada.
    this.todos.beginTurn();
    if (this.todos.snapshot.length > 0) {
      yield {
        type: 'todo_updated',
        items: this.todos.snapshot,
        stale: this.todos.staleTurns,
      };
    }

    // Hito 8: los subagentes aplican el maxIterations de su presupuesto en vez
    // del global de config (límite duro, §12.16).
    const maxIterations = opts?.maxIterations ?? this.config.agent.maxIterations;

    const loopLog = log.child('loop', { model: this.model });
    // UX-3: el desglose de uso es del turno, no del loop: un `run` = un turno.
    this._turnUsage = emptyTurnUsage();
    this._turnCost = emptyCostTotal();
    // Ventana de llamadas repetidas: la de este agente en este run.
    const repeats = new RepeatTracker();
    const progress = new IncidentProgress();
    // Rondas seguidas en las que todo lo pedido se cortó por repetido.
    let stuckRounds = 0;
    const isRead = (name: string): boolean =>
      OBSERVING_TOOLS.has(name) || isDeclaredReadOnlyMcp(name, this.config);
    loopLog.debug('run start', {
      mode,
      messages: this.messages.length,
      maxIterations,
      compressionMode,
    });

    for (let iter = 0; iter < maxIterations; iter++) {
      if (signal.aborted) {
        loopLog.info('cancelled', { iter });
        yield { type: 'done', stopReason: 'cancelled' };
        return;
      }
      // Pausa cooperativa — punto seguro (1): antes de empezar una petición al
      // modelo (y antes de la compresión, que es otra). Con una pausa pedida no
      // se inicia nada: el loop espera aquí hasta `resume`. Lo que llegue
      // entretanto —steering, finales de job— se queda en la inbox y se entrega
      // al continuar, en esta misma iteración. Cancelar suelta la espera.
      if (pause?.pauseRequested) {
        loopLog.info('paused before model request', { iter });
        await pause.waitAtSafePoint(signal);
        if (signal.aborted) {
          loopLog.info('cancelled while paused', { iter });
          yield { type: 'done', stopReason: 'cancelled' };
          return;
        }
      }
      // Presupuesto de tokens (Hito 8B, best-effort): solo aplica si el backend
      // devolvió usage en iteraciones previas. Se comprueba entre iteraciones —
      // nunca a mitad de stream— para cerrar limpio con el resultado parcial.
      if (opts?.maxTokens) {
        const accounting = this.tokenAccounting;
        if (accounting.status === 'reported' && this._tokensUsed >= opts.maxTokens) {
          loopLog.info('budget tokens exceeded', {
            iter,
            tokensUsed: this._tokensUsed,
            maxTokens: opts.maxTokens,
          });
          yield { type: 'done', stopReason: 'budget_tokens' };
          return;
        }
      }
      // Contar la iteración solo cuando realmente procede (no si se canceló antes).
      this._iterations = iter + 1;

      const ctxUsage = this.contextManager.usage(this.messages);
      loopLog.debug('iteration', {
        iter,
        messages: this.messages.length,
        ctxPct: ctxUsage.pct,
        ctxEstimated: ctxUsage.estimated,
      });

      // Toolset según el modo activo (Hito 7): en 'plan' se restringe a la
      // allowlist read-only + present_plan; en 'execute' aparece update_plan.
      // Hito 8: el filtro de subagente restringe además por perfil + profundidad=1.
      // Se calcula antes de comprimir: el resumen que reutiliza el prefijo
      // cacheado manda las mismas tools que esta petición.
      const offered = this.registry.toToolSchemas(mode, toolsetFilter);
      const tools = diagnosisSchemas(offered, diagnosing ? scope() : undefined, {
        active: this.incidents.active || !!explicitDiagnosis,
        canObserve: this.incidents.canObserve,
        recall:
          diagnosing &&
          (this.incidents.hasContextualMemory() ? 'context' : this.incidents.hasCaseMemory()),
      });
      const canDiagnose =
        !this.extras?.workspace && tools.some((t) => t.function.name === DIAGNOSIS_TOOL);
      if (iter === 0 && explicitDiagnosis) {
        if (!canDiagnose) {
          yield {
            type: 'error',
            fatal: true,
            message: 'The active profile does not allow diagnosis.',
          };
          yield { type: 'done', stopReason: 'error' };
          return;
        }
        if (!this.incidents.active) {
          const opened = yield* this.recordRuntimeDiagnosis(
            'symptom',
            incidentRequest(),
            signal,
            fmt,
          );
          if (!opened) {
            if (!signal.aborted)
              yield {
                type: 'error',
                fatal: true,
                message: 'Could not create the local incident report.',
              };
            yield { type: 'done', stopReason: signal.aborted ? 'cancelled' : 'error' };
            return;
          }
          if (
            mode === 'normal' &&
            !signal.aborted &&
            !inbox?.hasPendingUserMessages() &&
            !pause?.pauseRequested
          ) {
            const branches = planTriage(
              incidentRequest(),
              scope(),
              activeTargets(),
              new Set(tools.map((t) => t.function.name)),
              this.extras?.profiles,
              this.config,
              this.router?.providerName,
              this.router?.model ?? this.model,
            );
            if (branches.length) {
              const unpark = pauseUnit?.park();
              try {
                yield* this.runTriage(
                  branches,
                  {
                    ...opts,
                    readOnly: true,
                    diagnosisTargets: activeTargets(),
                    diagnosisScope: scope(),
                  },
                  signal,
                  fmt,
                );
              } finally {
                unpark?.();
              }
              if (signal.aborted) {
                yield { type: 'done', stopReason: 'cancelled' };
                return;
              }
            }
          }
        }
      }

      // Comparar las intervenciones medidas (o las soluciones solicitadas)
      // solo después de observar la carga. El detalle se entrega como dato
      // de herramienta. El recordatorio solo usa ids y condiciones tipadas.
      if (
        canDiagnose &&
        diagnosing &&
        this.incidents.needsCaseHistory() &&
        !signal.aborted &&
        !pause?.pauseRequested &&
        !inbox?.hasPendingUserMessages()
      ) {
        yield* this.recordRuntimeDiagnosis('history', '', signal, fmt);
        if (signal.aborted) {
          yield { type: 'done', stopReason: 'cancelled' };
          return;
        }
      }

      // Comprimir contexto antes de cada iteración (§12.4)
      const comprResult = await this.contextManager.maybeCompress(
        this.messages,
        signal,
        opts?.trace,
        { tools, sessionId: opts?.sessionId, provider: this.router?.getActive() ?? this.provider },
      );
      if (comprResult.kind === 'compressed' || comprResult.kind === 'truncated') {
        this.incidents.preserveAfterCompaction(this.messages);
        loopLog.info(`context ${comprResult.kind}`, {
          tokensBefore: comprResult.tokensBefore,
          tokensAfter: comprResult.tokensAfter,
        });
      } else if (comprResult.kind === 'pressure') {
        // El truncado puede haber quitado history aunque la cola protegida
        // siga por encima del umbral. No perder la comparación ya entregada.
        if (comprResult.compressorError) this.incidents.preserveAfterCompaction(this.messages);
        loopLog.warn('context window pressure', { ctxPct: ctxUsage.pct });
      } else if (comprResult.kind === 'deferred') {
        // Sin el contenido de la conversación: solo el motivo.
        loopLog.warn('session memory compaction deferred', { ctxPct: ctxUsage.pct });
        yield {
          type: 'warning',
          message: `session_memory_deferred: ${redactText(comprResult.error, this.config)}; nothing was removed from the context`,
        };
      } else if (comprResult.kind === 'full') {
        loopLog.error('context full and not compactable', { ctxPct: ctxUsage.pct });
        yield {
          type: 'error',
          message:
            `context_full: ${redactText(comprResult.error, this.config)}. Nothing was deleted: the conversation is intact. ` +
            'Check the session memory model (memory.session) or use a model with a larger context window.',
          fatal: true,
        };
        yield { type: 'done', stopReason: 'error' };
        return;
      }
      // Lo compactado ya no está delante del modelo: volver a leerlo es legítimo.
      if (comprResult.kind === 'compressed' || comprResult.kind === 'truncated') {
        repeats.reset();
        progress.reset();
        stuckRounds = 0;
      }
      // Un resumen que no llega cae al truncado duro: sin este aviso el usuario
      // solo vería que el agente ha olvidado cosas.
      if (
        (comprResult.kind === 'truncated' || comprResult.kind === 'pressure') &&
        comprResult.compressorError
      ) {
        yield {
          type: 'warning',
          message: `context_summary_failed: ${comprResult.compressorError}; older messages were truncated instead`,
        };
      }
      // F6: en modo conservative (p. ej. /init) la compresión destruye el
      // contexto investigado — avisar de forma visible si llegó a activarse.
      if (
        compressionMode === 'conservative' &&
        (comprResult.kind === 'compressed' || comprResult.kind === 'truncated')
      ) {
        yield {
          type: 'warning',
          message:
            'context_compressed_during_init: el historial superó el umbral incluso en modo conservador; ' +
            'considera configurar un contextWindow mayor en .stratumrc.json',
        };
      }
      if (comprResult.kind === 'compressed') {
        yield {
          type: 'context_compressed',
          tokensBefore: comprResult.tokensBefore,
          tokensAfter: comprResult.tokensAfter,
          roundsCompressed: comprResult.roundsCompressed,
        };
      } else if (comprResult.kind === 'truncated') {
        yield {
          type: 'context_compressed',
          tokensBefore: comprResult.tokensBefore,
          tokensAfter: comprResult.tokensAfter,
          roundsCompressed: comprResult.roundsRemoved,
        };
      } else if (comprResult.kind === 'pressure') {
        yield { type: 'warning', message: 'context_window_pressure' };
      }

      // Hito 11 — re-inyectar las tareas abiertas en el system prompt antes de
      // cada iteración. Una descripción estática de tool no basta para que un
      // modelo pequeño mantenga la lista al día; recordárselo cada vez sí. Va
      // dentro del mensaje system (entre marcadores, idempotente) y no como
      // mensaje nuevo: así no acumula basura por iteración y la compresión de
      // contexto, que protege el system prompt, no se lo lleva por delante.
      applyTodoToSystemMessage(this.messages, this.todos.injection());
      // Hito 13 — mismo mecanismo para el ciclo TDD abierto: un modelo pequeño
      // declara la tarea terminada en cuanto los tests pasan una vez, así que
      // el recordatorio de lo que le falta tiene que estar delante cada turno.
      applyTddToSystemMessage(this.messages, this.tdd.injection());
      applyIncidentPrompt(
        this.messages,
        canDiagnose
          ? [
              diagnosing ? DIAGNOSIS_GUIDE : DIAGNOSIS_HINT,
              this.incidents.injection(),
              diagnosing ? scopeGuide(scope()) : '',
            ]
              .filter(Boolean)
              .join('\n\n')
          : '',
      );

      // Jobs en segundo plano — punto seguro de entrega. Los jobs de este
      // scope que terminaron desde la última vez se cuentan aquí, justo antes
      // de componer la petición: entre turnos (el aviso acompaña a lo que
      // escribió el usuario) o a mitad de uno (acompaña al último resultado de
      // tool). Nunca se lanza una llamada al modelo solo para avisar: un job
      // que termina con el agente parado espera al siguiente turno.
      //
      // Runtime Inbox — este es EL punto de entrega: lo que llegó desde la
      // petición anterior (steering del usuario y finales de job, en orden de
      // llegada) entra aquí, junto, en un solo bloque. Los demás puntos seguros
      // del loop (tras un lote de tools, tras los subagentes, antes de cerrar)
      // no entregan nada por su cuenta: desembocan en este, que es el único
      // sitio desde el que algo puede llegar al modelo, y así todo lo que
      // llegó antes de la misma petición viaja junto.
      let jobNotices: JobNotification[];
      if (inbox) {
        const batch = inbox.drain(jobScope, opts?.trace);
        jobNotices = batch?.jobs ?? [];
        if (batch) {
          // El usuario dijo algo o terminó un job: lo leído antes puede haber cambiado.
          repeats.reset();
          progress.reset();
          stuckRounds = 0;
          appendRuntimeNotice(
            this.messages,
            formatRuntimeUpdates(batch, (n) =>
              redactText(formatJobNotificationLine(n), this.config),
            ),
          );
          loopLog.info('runtime updates delivered', {
            iter,
            user: batch.userMessages.length,
            jobs: batch.jobs.length,
          });
          yield {
            type: 'runtime_updates',
            userMessages: batch.userMessages.map((m) => ({ id: m.id, chars: m.text.length })),
            jobs: batch.jobs.length,
          };
        }
      } else {
        // Sin inbox (un loop suelto, tests): el aviso de jobs de siempre.
        jobNotices = opts?.jobs?.takeNotifications(jobScope) ?? [];
        if (jobNotices.length > 0) {
          appendRuntimeNotice(
            this.messages,
            redactText(formatJobNotifications(jobNotices), this.config),
          );
        }
      }
      if (jobNotices.length > 0) {
        yield {
          type: 'job_notice',
          jobs: jobNotices.map((n) => ({
            id: n.id,
            command: n.command,
            status: n.status,
            exitCode: n.exitCode,
            durationMs: n.durationMs,
          })),
        };
      }

      // El modelo no sale del bucle: esta petición solo admite una respuesta. Las
      // tools siguen viajando para no romper el prefijo cacheado.
      const finalAnswer = stuckRounds >= MAX_STUCK_ROUNDS;
      const request: CompletionRequest = {
        messages: this.messages.map(incidentPromptMessage),
        tools: tools.length > 0 ? tools : undefined,
        ...(finalAnswer && tools.length > 0 ? { toolChoice: 'none' as const } : {}),
        stream: true,
        model: this.model,
        signal,
        sessionId: opts?.sessionId,
        onStreamWarning: (message) => streamWarnings.push(message),
      };
      this.contextManager.recordSent(this.messages, tools, this.router?.model ?? this.model);
      // Incidencias del stream (chunks descartados): se emiten como `warning`
      // en cuanto el loop recupera el control, sin cortar la respuesta.
      const streamWarnings: string[] = [];
      const drainStreamWarnings = function* (): Generator<AgentEvent> {
        while (streamWarnings.length > 0) {
          yield { type: 'warning', message: streamWarnings.shift()! };
        }
      };

      const buffer = new StreamBuffer();
      let assistantText = '';
      // Solo para la traza: el razonamiento nunca entra en el historial.
      let reasoningText = '';
      const readyCalls: ToolCallReady[] = [];
      // Fix #2: rastrear parse errors del buffer para inject & recover (spec 12.3)
      type ParseError = {
        type: 'tool_error';
        id: string;
        name: string;
        error: string;
        recoverable: boolean;
      };
      const parseErrors: ParseError[] = [];
      const toolArgBuffers = new Map<string, string>(); // id → args raw acumulados
      let fatalError: string | null = null;

      // Bucle de fallback automático por orden (§Hito 6): si el provider activo
      // falla ANTES de emitir tokens, se conmuta al siguiente del router y se
      // reintenta este mismo turno. No se hace fallback a mitad de stream.
      const router = this.router;
      streamLoop: while (true) {
        const activeProvider = router?.getActive() ?? this.provider;
        request.model = router?.model ?? this.model;
        // M15: las capturas, solo a un modelo con visión declarada. Se decide en
        // cada intento: un fallback a un modelo sin visión deja de recibirlas.
        const images = router?.vision
          ? (this.extras?.screenshots?.forRequest(this.messages) ?? [])
          : [];
        if (images.length > 0) request.images = images;
        else delete request.images;
        const userImages = router?.vision
          ? (this.extras?.userImages?.forRequest(this.messages) ?? [])
          : [];
        if (userImages.length > 0) request.userImages = userImages;
        else delete request.userImages;

        // ¿Se emitió algún evento visible? Si no, es seguro reintentar con otro provider.
        let emittedVisible = false;
        let streamErr: unknown = null;
        // UX-3: tiempos de esta request. Cada intento (incluido uno que cae y
        // provoca fallback) es una request de verdad y se mide como tal.
        let requestStart = performance.now();
        // Precio del provider que va a atender ESTA request (UX-3): se lee antes
        // de la llamada, así que un fallback posterior no re-factura el intento.
        const requestPricing = router?.pricing;
        let firstChunkAt: number | undefined;
        let lastRawUsage: RawUsage | undefined;
        let lastRawTimings: RawTimings | undefined;
        const modelSpan = opts?.trace?.modelStart({
          iteration: iter,
          provider: router?.providerName,
          model: request.model,
          messages: request.messages,
          tools: tools.length,
          toolSchemas: tools,
          ...(images.length + userImages.length > 0
            ? { images: images.length + userImages.length }
            : {}),
        });

        // Acumula cada evento del buffer en el estado del turno y devuelve el
        // que hay que emitir (el mismo, o su versión redactada).
        const absorb = (ev: AgentEvent): AgentEvent => {
          emittedVisible = true;
          if (ev.type === 'text_delta') {
            assistantText += ev.delta;
          } else if (ev.type === 'thinking') {
            reasoningText += ev.text;
          } else if (ev.type === 'tool_call_start') {
            toolArgBuffers.set(ev.id, ev.input_so_far);
          } else if (ev.type === 'tool_call_ready') {
            toolArgBuffers.delete(ev.id);
            readyCalls.push(ev);
          } else if (ev.type === 'tool_error') {
            // Hito 16: el error de parseo cita los argumentos crudos del
            // modelo; se redacta aquí para que el evento (UI, subagent_event)
            // y el mensaje del historial lleven el mismo texto seguro.
            const safe = { ...ev, error: redactText(ev.error, this.config) };
            parseErrors.push(safe as ParseError);
            return safe;
          }
          return ev;
        };

        try {
          const onRetry = (attempt: number, err: unknown): void => {
            // UX-3: `llmMs` mide tiempo *hablando con el modelo*, no esperando
            // backoffs. Al reintentar se reinicia el cronómetro (y el TTFT): lo
            // que cuenta es el intento que valió, no la suma con los fallidos.
            requestStart = performance.now();
            firstChunkAt = undefined;
            lastRawUsage = undefined;
            lastRawTimings = undefined;
            opts?.trace?.runtime({
              event: 'retry',
              attempt,
              error: err instanceof Error ? err.message : String(err),
            });
          };
          for await (const chunk of streamWithRetry(activeProvider, request, { onRetry })) {
            if (signal.aborted) break;
            if (firstChunkAt === undefined) firstChunkAt = performance.now();
            modelSpan?.firstChunk();
            if (chunk.usage || chunk.timings) {
              modelSpan?.usage(chunk.usage, chunk.timings);
              // El `usage` llega en el chunk final: se guarda el último visto y
              // se normaliza al cerrar la request.
              if (chunk.usage) lastRawUsage = chunk.usage;
              if (chunk.timings) lastRawTimings = chunk.timings;
            }

            // Registrar usage real si viene en el chunk (§12.4)
            if (chunk.usage?.prompt_tokens) {
              // `this.messages` es exactamente el prompt de este request (la
              // respuesta aún no se ha añadido): sirve para calibrar el proxy.
              this.contextManager.recordUsage(chunk.usage.prompt_tokens, this.messages);
            }
            // Tokens acumulados best-effort (Hito 8B): total del request si viene,
            // si no la suma prompt+completion. Alimenta el presupuesto `maxTokens`.
            if (chunk.usage) {
              const u = chunk.usage;
              this._usageReports++;
              this._tokensUsed +=
                u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);
            }

            for (const ev of buffer.feed(chunk)) yield absorb(ev);
            yield* drainStreamWarnings();
          }
          // Fin normal del cuerpo: cierra las tool calls que ningún
          // `finish_reason` cerró (backend que no lo manda o corte limpio).
          if (!signal.aborted) {
            for (const ev of buffer.finish()) yield absorb(ev);
          }
        } catch (err) {
          streamErr = err;
        }
        modelSpan?.end({
          text: assistantText,
          reasoning: reasoningText,
          toolCalls: [
            ...readyCalls.map((rc) => ({
              id: rc.id,
              name: rc.name,
              arguments: JSON.stringify(rc.input),
            })),
            ...parseErrors.map((pe) => ({
              id: pe.id,
              name: pe.name,
              arguments: toolArgBuffers.get(pe.id) ?? '',
            })),
          ],
          cancelled: signal.aborted,
          error:
            streamErr === null || signal.aborted
              ? undefined
              : streamErr instanceof Error
                ? streamErr.message
                : String(streamErr),
        });
        // UX-3: una request = una entrada en el desglose del turno. Se cuenta
        // siempre (también la que falló: consumió tiempo de pared); los tokens
        // solo si el backend los reportó.
        const callUsage = normalizeUsage(lastRawUsage, lastRawTimings);
        const billable = hasBillableTokens(callUsage);
        // Una request que no cerró normalmente (error, cancelación) o que cerró
        // sin métricas habiendo tarifa deja consumo sin contabilizar: el turno
        // se marca incompleto y no publica coste. Un backend sin `pricing` y sin
        // `usage` no envenena nada — no hay tarifa que echar de menos.
        const closedNormally = streamErr === null && !signal.aborted;
        const unmeteredWithPricing = !billable && requestPricing !== undefined;
        this._turnCost = addCostTotal(
          this._turnCost,
          computeCostUsd(callUsage, requestPricing),
          billable,
        );
        if (!closedNormally || unmeteredWithPricing) {
          this._turnCost = { ...this._turnCost, incomplete: true };
        }
        this._turnUsage = addCallUsage(this._turnUsage, {
          usage: callUsage,
          durationMs: performance.now() - requestStart,
          firstChunkMs: firstChunkAt === undefined ? undefined : firstChunkAt - requestStart,
        });
        // Incompleto ⇒ sin coste: nunca un importe parcial presentado como total.
        this._turnUsage.costUsd = this._turnCost.incomplete ? undefined : this._turnCost.costUsd;
        if (this._turnCost.incomplete) this._turnUsage.incomplete = true;
        else delete this._turnUsage.incomplete;
        yield* drainStreamWarnings();

        // Request completa (ni error ni cancelación): si no trajo `usage` pese a
        // haberlo pedido con `stream_options.include_usage`, este backend no lo
        // manda. Es lo que separa `unsupported` de «todavía no hay dato».
        if (streamErr === null && !signal.aborted) this._completedRequests++;

        // Hito 13: un presupuesto que no se puede medir se ignoraba en silencio.
        // El aviso va AQUÍ y no al inicio de la iteración siguiente: un turno que
        // se resuelve en una sola iteración —el caso más común— nunca llegaría a
        // una segunda, y el usuario se quedaría sin enterarse. Una vez por loop.
        if (
          opts?.maxTokens &&
          !this._warnedUnmeteredBudget &&
          this.tokenAccounting.status === 'unsupported'
        ) {
          this._warnedUnmeteredBudget = true;
          loopLog.warn('token budget unmetered', { iter, maxTokens: opts.maxTokens });
          yield {
            type: 'warning',
            message:
              `token_budget_unmetered: el presupuesto de ${opts.maxTokens} tokens no se puede ` +
              'aplicar porque este backend no devuelve `usage`. El límite efectivo pasa a ser ' +
              'maxIterations + timeout.',
          };
        }

        if (streamErr !== null) {
          const isAbort = streamErr instanceof Error && streamErr.name === 'AbortError';
          // Fallback solo si: no es cancelación, no se emitió nada todavía y el
          // router tiene alternativas que aún no han fallado en este run.
          if (!isAbort && !emittedVisible && router?.hasFallback) {
            const from = router.providerName;
            const next = router.advanceProvider();
            if (next) {
              // Descartar lo acumulado del intento fallido antes de reintentar.
              buffer.reset();
              assistantText = '';
              reasoningText = '';
              readyCalls.length = 0;
              parseErrors.length = 0;
              toolArgBuffers.clear();
              loopLog.warn('provider fallback', { from, to: next.name, model: next.model });
              yield {
                type: 'warning',
                message: next.primaryRetry
                  ? `provider_fallback: ningún alternativo respondió; ` +
                    `reintentando "${next.name}" (modelo ${next.model}).`
                  : `provider_fallback: "${from}" no respondió; ` +
                    `conmutando a "${next.name}" (modelo ${next.model}).`,
              };
              continue streamLoop;
            }
          }
          fatalError = streamErr instanceof Error ? streamErr.message : String(streamErr);
        }
        break;
      }

      if (signal.aborted) {
        yield { type: 'done', stopReason: 'cancelled' };
        return;
      }

      if (fatalError !== null) {
        loopLog.error('fatal stream error', { iter, message: fatalError });
        yield { type: 'error', message: fatalError, fatal: true };
        yield { type: 'done', stopReason: 'error' };
        return;
      }

      // Construir mensaje del asistente incluyendo tanto calls válidas como las que fallaron parse
      const assistantMsg: Message = {
        role: 'assistant',
        content: assistantText || null,
      };

      const allToolCalls = [
        ...readyCalls.map((rc) => ({
          id: rc.id,
          type: 'function' as const,
          function: { name: rc.name, arguments: JSON.stringify(rc.input) },
        })),
        ...parseErrors.map((pe) => ({
          id: pe.id,
          type: 'function' as const,
          function: { name: pe.name, arguments: toolArgBuffers.get(pe.id) ?? '' },
        })),
      ];

      if (allToolCalls.length > 0) {
        assistantMsg.tool_calls = allToolCalls;
      }
      if (reportClosed && !allToolCalls.length && !inbox?.hasPendingUserMessages()) {
        const receipt = this.incidents.receipt(assistantText);
        if (receipt) {
          assistantMsg.content = assistantText + receipt;
          yield { type: 'text_delta', delta: receipt };
        }
      }
      // Solo guardar si tiene contenido real — un mensaje {content:null, sin tool_calls}
      // es inválido en la spec OpenAI y causa error 400 en la siguiente llamada.
      if (assistantMsg.content !== null || assistantMsg.tool_calls) {
        this.messages.push(assistantMsg);
      }

      // Parar solo cuando no hay ningún tool call (ni válido ni con parse error)
      if (readyCalls.length === 0 && parseErrors.length === 0) {
        // Otra oportunidad acotada si el modelo contesta antes de registrar
        // sus comprobaciones. Una cancelación conserva el caso abierto.
        if (
          explicitDiagnosis &&
          this.incidents.active &&
          !reminded &&
          !questionsAsked &&
          !finalAnswer &&
          iter + 1 < maxIterations &&
          !inbox?.hasPendingUserMessages()
        ) {
          reminded = true;
          appendRuntimeNotice(
            this.messages,
            'The incident is still open. Record the evidence and verdict with diagnosis before finishing. If the facts are insufficient, use inconclusive and state what is missing.',
          );
          continue;
        }
        // Punto seguro antes de cerrar: si el usuario escribió mientras el
        // modelo generaba esta respuesta, el turno NO termina — la siguiente
        // iteración le entrega el mensaje. Comprobar y dejar de aceptar es una
        // sola operación síncrona: después de ella ningún mensaje se encola
        // contra un turno que ya ha dicho `done`.
        if (inbox && !inbox.sealIfIdle(jobScope)) {
          loopLog.info('steering pending at end of turn: continuing', { iter });
          continue;
        }
        if (explicitDiagnosis && this.incidents.active) {
          yield* this.closeIncompleteDiagnosis(signal, fmt);
          return;
        }
        loopLog.debug('done', { iter, stopReason: 'stop', textChars: assistantText.length });
        yield { type: 'done', stopReason: 'stop' };
        return;
      }

      if (readyCalls.length > 0 || parseErrors.length > 0) {
        loopLog.debug('dispatching tool calls', {
          iter,
          ready: readyCalls.length,
          parseErrors: parseErrors.length,
          tools: readyCalls.map((c) => c.name),
        });
      }

      // Inyectar parse errors al historial para que el LLM pueda recuperarse
      for (const pe of parseErrors) {
        this.messages.push(
          this.toolMessage(
            pe.id,
            pe.name,
            formatToolError(
              pe.name,
              pe.error,
              fmt,
              'Ensure the tool call arguments are valid JSON.',
            ),
          ),
        );
      }

      // -----------------------------------------------------------------------
      // Pausa cooperativa — punto seguro (2): la respuesta del modelo ya llegó,
      // pero ninguna de las tools que propone ha empezado. Si se pidió pausa
      // mientras el modelo generaba, no se ejecuta nada hasta `resume`. Va
      // ANTES de la comprobación de steering de abajo, para que «pausar →
      // redirigir → reanudar» invalide este lote igual que cualquier otro
      // mensaje llegado a tiempo. Cancelado aquí, cada llamada ya anunciada
      // (`tool_call_ready`) recibe su `tool_error`: la pausa puede durar
      // indefinidamente, y quien sigue el turno no puede quedarse con una tool
      // «en curso» en un run cancelado.
      // -----------------------------------------------------------------------
      if (pause?.pauseRequested) {
        loopLog.info('paused before tool dispatch', { iter, calls: readyCalls.length });
        await pause.waitAtSafePoint(signal);
        if (signal.aborted) {
          loopLog.info('cancelled while paused', { iter });
          for (const call of readyCalls) {
            const o = this.toolErrorOutcome(call.id, call.name, CANCELLED_BY_USER, true, fmt);
            yield o.event;
            this.messages.push(o.message);
          }
          yield { type: 'done', stopReason: 'cancelled' };
          return;
        }
      }

      // -----------------------------------------------------------------------
      // Punto seguro antes del dispatch. Estas tool calls se generaron sin
      // conocer lo que el usuario escribió mientras el modelo respondía: puede
      // que el mensaje las invalide («no toques ese fichero»). Regla única y
      // conservadora: con steering pendiente NO se ejecuta nada del lote —ni
      // tools de control, ni delegaciones, ni lecturas—; cada llamada recibe un
      // resultado que lo dice y el modelo decide de nuevo con el mensaje
      // delante. Cuesta una llamada más; a cambio, ninguna mutación sale
      // adelante por delante de una corrección del usuario. No toca guardas,
      // confirmaciones ni políticas de entorno: va antes de todas ellas.
      // -----------------------------------------------------------------------
      if (inbox && jobScope === MAIN_JOB_SCOPE && inbox.hasPendingUserMessages()) {
        loopLog.info('tool batch superseded by steering', { iter, calls: readyCalls.length });
        for (const call of readyCalls) {
          const o = this.vetoOutcome(opts?.trace, call, 'steering', SUPERSEDED_BY_STEERING, fmt, {
            reason: 'a user message arrived before this call was dispatched',
          });
          yield o.event;
          this.messages.push(o.message);
        }
        continue;
      }

      // Un backend que ignora `toolChoice: 'none'`: nada se ejecuta y el turno acaba.
      if (finalAnswer) {
        loopLog.warn('turn stopped: repeated tool calls', { iter });
        for (const call of readyCalls) {
          const o = this.repeatCutOutcome(opts?.trace, call, fmt);
          yield o.event;
          this.messages.push(o.message);
        }
        yield { type: 'warning', message: REPEAT_STOP_WARNING };
        yield { type: 'done', stopReason: 'max_iterations' };
        return;
      }

      // -----------------------------------------------------------------------
      // Hito 7 — Plan & Execute: separar las tools de control de plan y aplicar
      // el allowlist read-only del modo plan ANTES de despachar nada normal.
      // -----------------------------------------------------------------------
      let regularCalls: ToolCallReady[] = [];
      const updatePlanCalls: ToolCallReady[] = [];
      const delegateCalls: ToolCallReady[] = [];
      const afterReads: ToolCallReady[] = [];
      let diagnosisBatch =
        !parseErrors.length && readyCalls.every((c) => c.name === DIAGNOSIS_TOOL);
      let closingBatch = false;
      let diagnosisErrors = 0;
      const watchIncident =
        explicitDiagnosis &&
        mode === 'normal' &&
        this.incidents.active &&
        this.incidents.limits?.postMortem &&
        this.incidents.limits.workload?.engine === 'docker' &&
        !this.incidents.limits.workload.additional;
      let advanced = false;
      let presentPlanCall: ToolCallReady | null = null;
      let questionCall: ToolCallReady | null = null;

      // Antes de clasificar el lote entero. Una escritura que precede a
      // symptom, o que llega después de close, tampoco puede colarse.
      if (canDiagnose && readyCalls.some((c) => c.name === DIAGNOSIS_TOOL)) {
        diagnosing = true;
        if (!readOnly) {
          readOnly = true;
          toolsetFilter = composeToolsetFilters(toolsetFilter, READ_ONLY_TOOLSET);
        }
      }
      for (const call of readyCalls) {
        // Hito 15 — el filtro de toolset también se impone al ejecutar. Ocultar
        // una tool del schema no impide que el modelo la invente, y sin esto un
        // perfil restringido podría llamar a `exec` o delegar en `general`.
        const filter = toolsetFilter;
        if (filter && !isToolVisibleForProfile(call.name, filter)) {
          const err =
            readOnly && !isToolVisibleForProfile(call.name, READ_ONLY_TOOLSET)
              ? `tool '${call.name}' is not available in a read-only session`
              : `tool '${call.name}' is not available to this agent profile`;
          const o = this.vetoOutcome(opts?.trace, call, 'toolset', err, fmt, {
            suggestion: 'Use only the tools offered to you in this conversation.',
          });
          yield o.event;
          this.messages.push(o.message);
          continue;
        }

        const scopeError = diagnosing ? diagnosisVeto(call, scope()) : undefined;
        if (scopeError) {
          const outcome = this.vetoOutcome(opts?.trace, call, 'read-only', scopeError, fmt);
          this.messages.push(outcome.message);
          yield outcome.event;
          continue;
        }
        const duplicate = watchIncident && progress.redundant(call);
        if (duplicate) {
          const outcome = this.repeatCutOutcome(opts?.trace, call, fmt, duplicate);
          this.messages.push(outcome.message);
          yield outcome.event;
          continue;
        }
        if (call.name === DIAGNOSIS_TOOL) {
          // Un modelo puede pedir la comparación junto con las mediciones.
          // Solo diferir consultas puras, nunca reordenar una transición.
          if (
            canDiagnose &&
            ['history', 'review'].includes(String(call.input.action)) &&
            readyCalls.some((c) => isObservation(c.name) || c.name === DELEGATE_TASK_TOOL) &&
            readyCalls.every(
              (c) =>
                c.name !== DIAGNOSIS_TOOL || ['history', 'review'].includes(String(c.input.action)),
            )
          ) {
            afterReads.push(call);
            continue;
          }
          const outcome = canDiagnose
            ? this.diagnosisOutcome(call, signal, fmt, incidentRequest())
            : this.vetoOutcome(
                opts?.trace,
                call,
                'toolset',
                'diagnosis is unavailable in this session.',
                fmt,
              );
          if (outcome.event.type !== 'tool_result') {
            diagnosisBatch = false;
            diagnosisErrors++;
          } else if (call.input.action === 'close' || call.input.action === 'inconclusive') {
            reportClosed = true;
            closingBatch = true;
          } else if (!['status', 'review', 'history'].includes(String(call.input.action)))
            advanced = true;
          this.messages.push(outcome.message);
          yield outcome.event;
          continue;
        }

        // question (Hito 2.5, F7): tanda única de preguntas al usuario. Tool de
        // control — se intercepta aquí y nunca llega al dispatcher.
        if (call.name === QUESTION_TOOL) {
          if (!questionsAsked && !questionCall) {
            questionCall = call;
          } else {
            const err =
              'Ya preguntaste al usuario en este turno: `question` es una tanda única. ' +
              'Continúa con los supuestos más razonables.';
            const o = this.toolErrorOutcome(call.id, call.name, err, true, fmt);
            yield o.event;
            this.messages.push(o.message);
          }
          continue;
        }

        // todo (Hito 11): tool de control. Se aplica aquí mismo, en orden, para
        // que el snapshot que se inyecta como tool result refleje ya el cambio
        // y una tanda de varias llamadas (update + update) se acumule bien.
        if (call.name === TODO_TOOL) {
          // Fuera del modo normal la lista no existe: en plan/execute el
          // checklist del plan es la única fuente de verdad del progreso.
          if (mode !== 'normal') {
            const err =
              mode === 'plan'
                ? 'todo no está disponible en modo plan: describe los pasos en present_plan.'
                : 'todo no está disponible durante la ejecución de un plan: usa update_plan.';
            const o = this.toolErrorOutcome(call.id, call.name, err, true, fmt);
            yield o.event;
            this.messages.push(o.message);
            continue;
          }
          try {
            const applied = this.todos.apply(call.input as unknown as TodoInput);
            const snapshot = formatTodoSnapshot(applied.items, applied.notes);
            yield {
              type: 'todo_updated',
              items: this.todos.snapshot,
              stale: this.todos.staleTurns,
            };
            const o = this.toolResultOutcome(call.id, call.name, snapshot, 0);
            yield o.event;
            this.messages.push(o.message);
          } catch (err) {
            const message = err instanceof TodoError ? err.message : String(err);
            const o = this.toolErrorOutcome(call.id, call.name, message, true, fmt);
            yield o.event;
            this.messages.push(o.message);
          }
          continue;
        }

        // test_evidence (Hito 13): tool de control. Se aplica en orden, aquí
        // mismo, para que dos fases registradas en la misma tanda se validen
        // una contra otra (un `green` tras el `red` del mismo turno es válido).
        if (call.name === TEST_EVIDENCE_TOOL) {
          try {
            const input = call.input as unknown as TddRecordInput & { action?: string };
            const applied =
              input.action === 'list'
                ? { entries: this.tdd.snapshot, notes: [] as string[] }
                : this.tdd.record(input);
            const snapshot = formatTddSnapshot(applied.entries, applied.notes);
            const o = this.toolResultOutcome(call.id, call.name, snapshot, 0);
            yield o.event;
            this.messages.push(o.message);
          } catch (err) {
            const message = err instanceof TddError ? err.message : String(err);
            const o = this.toolErrorOutcome(call.id, call.name, message, true, fmt);
            yield o.event;
            this.messages.push(o.message);
          }
          continue;
        }

        // delegate_task (Hito 8): interceptada como las tools de control de plan.
        // En modo plan (read-only) cae al rechazo de tool mutante de más abajo.
        if (call.name === DELEGATE_TASK_TOOL && mode !== 'plan') {
          delegateCalls.push(call);
          continue;
        }

        // present_plan: cierre de Fase 1. Solo válido (una vez) en modo plan.
        if (call.name === PRESENT_PLAN_TOOL) {
          if (mode === 'plan' && !presentPlanCall) {
            presentPlanCall = call;
          } else {
            const err =
              mode === 'plan'
                ? 'present_plan ya fue invocada en este turno.'
                : 'present_plan solo está disponible en modo plan.';
            const o = this.toolErrorOutcome(call.id, call.name, err, true, fmt);
            yield o.event;
            this.messages.push(o.message);
          }
          continue;
        }

        // update_plan: actualización de estado de paso. Solo válido en execute.
        if (call.name === UPDATE_PLAN_TOOL) {
          if (mode === 'execute') {
            updatePlanCalls.push(call);
          } else {
            const err = 'update_plan solo está disponible durante la ejecución de un plan.';
            const o = this.toolErrorOutcome(call.id, call.name, err, true, fmt);
            yield o.event;
            this.messages.push(o.message);
          }
          continue;
        }

        // Modo plan: cualquier tool mutante fuera del allowlist read-only se
        // rechaza con un tool_error recuperable inyectado (UI §5.4, Fase 1).
        // Hito 17: `exec` pasa si el comando solo observa.
        const planReadOnlyCall =
          PLAN_READ_ONLY_CALL_TOOLS.has(call.name) && !callEffects(call.name, call.input).mutating;
        if (mode === 'plan' && !PLAN_ALLOWLIST.has(call.name) && !planReadOnlyCall) {
          const effects = PLAN_READ_ONLY_CALL_TOOLS.has(call.name)
            ? callEffects(call.name, call.input)
            : null;
          const err = effects
            ? `Plan mode: only read-only commands can run until the plan is approved (${effects.reason ?? 'this command changes state'})`
            : `Plan mode: tool '${call.name}' deshabilitada hasta aprobar el plan`;
          const o = this.vetoOutcome(opts?.trace, call, 'plan', err, fmt, {
            suggestion: 'Use only read-only tools, then call present_plan with your plan.',
          });
          yield o.event;
          this.messages.push(o.message);
          continue;
        }

        // Hito 17 — `requirePlan` de un entorno (§12.18): fuera de un plan
        // aprobado nada cambia allí. Leer sí se puede (así se investiga para el
        // plan). Con un gate de aprobación disponible, el turno escala a modo
        // plan; sin él (subagente, `run` sin TTY, Desktop) solo se rechaza.
        if (mode !== 'execute' && opts?.planApproved !== true) {
          const violation = requirePlanViolation(
            call.name,
            call.input,
            this.config,
            this.extras?.workspace,
          );
          if (violation) {
            const { env, target } = violation;
            const canEscalate = mode === 'normal' && opts?.onApprovePlan !== undefined;
            if (canEscalate && !planEscalated) {
              planEscalated = true;
              mode = 'plan';
              yield { type: 'warning', message: `plan_required:${env.name}` };
            }
            const err = canEscalate
              ? `Environment "${env.name}" requires an approved plan before changing anything on ` +
                `${target}. You are now in PLAN MODE: investigate with read-only tools (exec is ` +
                'allowed for commands that only read state), then call present_plan with the ' +
                'concrete steps. The change runs after the user approves the plan.'
              : `Environment "${env.name}" requires an approved plan before changing anything on ` +
                `${target}, and this session cannot present one for approval. Report what you ` +
                'would change and ask the user to run the task as a plan (/plan in the chat, or ' +
                'stratum run --plan).';
            const o = this.vetoOutcome(opts?.trace, call, 'plan', err, fmt, {
              reason: redactText(err, this.config),
            });
            yield o.event;
            this.messages.push(o.message);
            continue;
          }
        }

        regularCalls.push(call);
      }

      // Lecturas idénticas de más (`agent/repeat.ts`): no se ejecutan.
      const excess = repeats.excess(regularCalls, isRead);
      if (excess.size > 0) {
        const cut = regularCalls.filter((_, i) => excess.has(i));
        regularCalls = regularCalls.filter((_, i) => !excess.has(i));
        loopLog.info('repeated tool calls cut', { iter, tools: cut.map((c) => c.name) });
        for (const call of cut) {
          const o = this.repeatCutOutcome(opts?.trace, call, fmt);
          yield o.event;
          this.messages.push(o.message);
        }
      }
      if (excess.size > 0 && excess.size === readyCalls.length) {
        stuckRounds++;
        if (stuckRounds >= MAX_STUCK_ROUNDS)
          appendRuntimeNotice(this.messages, FINAL_ANSWER_NOTICE);
      } else if (readyCalls.length > 0) stuckRounds = 0;

      // ----- Fase 3: aplicar update_plan (estados vivos) -----
      for (const call of updatePlanCalls) {
        const stepId = String((call.input as { stepId?: unknown }).stepId ?? '');
        const status = String((call.input as { status?: unknown }).status ?? '') as PlanStepStatus;
        const step = plan?.steps.find((s) => s.id === stepId);
        if (!step) {
          const err = `No existe el paso "${stepId}" en el plan.`;
          const o = this.toolErrorOutcome(call.id, call.name, err, true, fmt);
          yield o.event;
          this.messages.push(o.message);
          continue;
        }
        step.status = status;
        yield { type: 'plan_step_update', stepId, status };
        persistPlan(plan ? isPlanComplete(plan) : false);
        this.messages.push(this.toolMessage(call.id, call.name, `Paso ${stepId} → ${status}.`));
      }

      // Steering llegado durante una pausa a mitad del lote: lo que quede por
      // empezar —tools aprobadas, delegaciones, preguntas, el plan— se descarta
      // entero, como hace el punto seguro de antes del dispatch.
      const steeringPending = (): boolean =>
        inbox !== undefined && jobScope === MAIN_JOB_SCOPE && inbox.hasPendingUserMessages();
      let batchSuperseded = false;

      // Despachar tool calls con JSON válido (excluyendo las de control de plan)
      if (regularCalls.length > 0) {
        const ctx: ToolContext = {
          signal,
          cwd: this.extras?.workspace?.root ?? this.env.cwd,
          env: this.env.env,
          config: this.config,
          sessionId: opts?.sessionId,
          workspace: this.extras?.workspace,
          fileState: this.extras?.fileState,
          skills: this.extras?.skills,
          diagnostics: this.extras?.diagnostics,
          plugins: this.extras?.plugins,
          pluginAgent: this.extras?.pluginAgent,
          allowDestructive: opts?.allowDestructive,
          destructivePolicy:
            opts?.destructivePolicy ?? (opts?.allowDestructive === true ? 'allow' : 'ask'),
          confirmDestructive: opts?.onConfirmDestructive,
          approvalGrants: opts?.approvalGrants,
          readOnly,
          diagnosisTargets: diagnosing ? activeTargets() : undefined,
          trace: opts?.trace,
          jobs: opts?.jobs,
          jobScope,
          pause,
          // El steering es del agente principal: un subagente nunca lo ve.
          supersededBySteering: () => (steeringPending() ? SUPERSEDED_BY_STEERING : null),
          // M15: la del modelo que atendió esta petición (un fallback la cambia).
          vision: this.router?.vision,
          browser: this.extras?.browser,
        };

        const dispatchStart = performance.now();
        const results: DispatchResult[] = await this.dispatcher.dispatch(regularCalls, ctx);
        this._turnUsage.toolMs += performance.now() - dispatchStart;

        for (const res of results) {
          if (!res.result.ok && res.result.error === SUPERSEDED_BY_STEERING) batchSuperseded = true;
          if (res.result.ok) {
            // PL1: lo que ve el modelo puede llevar la anotación de un plugin
            // (`presented`); el write-log lee siempre el resultado de la tool.
            const shown = res.presented?.ok ? res.presented.output : res.result.output;
            const originCall = regularCalls.find(
              (c) => c.id === res.callId && c.name === res.toolName,
            );
            let evidence: string | undefined;
            if (originCall && !res.notRun && !signal.aborted) {
              const agent = this.extras?.pluginAgent;
              evidence = this.extras?.evidenceSink
                ? this.extras.evidenceSink(
                    originCall,
                    res.result.output,
                    agent?.kind === 'subagent' ? agent.profile : undefined,
                  )
                : this.incidents.capture(originCall, res.result.output);
              if (evidence) triage?.received(originCall, evidence);
              if (
                watchIncident &&
                evidence &&
                progress.observe(originCall, res.result.output, evidence)
              )
                advanced = true;
            }
            const o = this.toolResultOutcome(
              res.callId,
              res.toolName,
              evidence
                ? presentEvidence(shown, evidence, this.incidents.comparison(evidence))
                : shown,
              res.durationMs,
              res.result.document,
            );
            // M15: la captura no entra en el historial ni en el evento; va al
            // búfer de la sesión y, a la traza, solo como metadatos (antes del
            // evento, que es el que cierra el paso de la tool).
            if (res.result.image) {
              this.extras?.screenshots?.add(res.callId, res.result.image);
              opts?.trace?.screenshot?.(res.callId, res.result.image);
            }
            yield o.event;
            this.messages.push(o.message);
            // 6E: la imagen que `send_image` enseña en el chat (solo su id).
            if (res.result.shared) {
              yield { type: 'image_shared', id: res.callId, image: res.result.shared };
            }
            // Hito 12 — write-log de sesión: alimenta la protección del revisor.
            if (originCall) {
              const change = changeFromToolCall(res.toolName, originCall.input, res.result.output);
              if (change) this.changes.record(change.path, change.added, change.deleted);
            }
            // Señal semántica de recuperación de memoria (§5/UI §11): el agente
            // ejecutó recall_decisions con éxito. Emitir el evento con las
            // decisiones estructuradas que el orquestador acaba de devolver.
            if (res.toolName === 'recall_decisions') {
              const recalled = getDecisionMemory(this.config).takeLastRecall();
              if (recalled.length > 0) {
                yield {
                  type: 'memory_retrieved',
                  decisions: recalled.map((r) => ({
                    id: r.record.id,
                    title: r.record.title,
                    content: r.record.content,
                    type: r.record.type,
                    tags: r.record.tags,
                    importance: r.record.importance,
                    timestamp: r.record.timestamp,
                  })),
                };
              }
            }
          } else {
            if (diagnosing && !res.notRun && !signal.aborted && !res.result.blocked) {
              const call = regularCalls.find((c) => c.id === res.callId && c.name === res.toolName);
              if (call) {
                triage?.failed(call, res.result.error);
                if (this.extras?.failedReadSink) this.extras.failedReadSink(call, res.result.error);
                else this.incidents.failed(call, res.result.error);
              }
            }
            const o = this.toolErrorOutcome(
              res.callId,
              res.toolName,
              res.result.error,
              res.result.recoverable,
              fmt,
              undefined,
              res.result.executed,
              res.result.blocked,
            );
            yield o.event;
            this.messages.push(o.message);
          }
        }

        // Llamadas repetidas (`agent/repeat.ts`): solo las que llegaron a
        // ejecutarse (las de más se cortaron antes del dispatch). Se avisa al modelo al final del lote, sin
        // tocar el system prompt, y la decisión queda en la traza.
        const repeated: { tool: string; count: number }[] = [];
        for (const res of results) {
          if (res.notRun) continue;
          const call = regularCalls.find((c) => c.id === res.callId);
          if (!call) continue;
          const count = repeats.observe(res.toolName, call.input);
          if (count === 0) continue;
          repeated.push({ tool: res.toolName, count });
          opts?.trace?.runtime({ event: 'repeat', tool: res.toolName, callId: res.callId, count });
        }
        if (repeated.length > 0) {
          appendRuntimeNotice(this.messages, formatRepeatNotice(repeated));
          loopLog.info('repeated tool calls', { tools: repeated.map((r) => r.tool) });
        }

        // Protección del revisor (Hito 12): un aviso cuando el cambio acumulado
        // de la sesión cruza el umbral de lo que un humano revisa bien. No
        // bloquea nada; solo informa, y se re-arma cada vez que se duplica.
        const largeChange = this.changes.takeLargeChangeWarning();
        if (largeChange) {
          loopLog.info('large change warning', { message: largeChange });
          yield { type: 'warning', message: largeChange };
        }
      }
      // Un subagente puede cambiar el estado y el usuario puede contar algo
      // nuevo: tras delegar o preguntar, lo leído antes ya no es «lo mismo».
      if (delegateCalls.length > 0 || questionCall) {
        repeats.reset();
        progress.reset();
        advanced = true;
      }

      // -----------------------------------------------------------------------
      // Hito 8 — Delegación (§12.16). En 8C, los delegate_task de un mismo turno
      // se ejecutan en PARALELO acotados por un semáforo (agents.maxConcurrency);
      // con maxConcurrency=1 el comportamiento es secuencial (8A/8B). Los eventos
      // del hijo se re-emiten envueltos (subagent_event) y los resultados,
      // truncados, se inyectan como tool results (inject & recover). Ver
      // runDelegations() más abajo.
      // -----------------------------------------------------------------------
      // Pausa cooperativa: lo que queda del lote es trabajo nuevo. Si se pidió
      // pausa mientras corrían sus tools, espera aquí antes de delegar o de
      // abrir un gate; y si en esa pausa (o en la del dispatcher) llegó
      // steering, no se empieza nada de ello.
      const restOfBatch = [...delegateCalls, ...afterReads, questionCall, presentPlanCall].filter(
        (c): c is ToolCallReady => c != null,
      );
      if (restOfBatch.length > 0 && !batchSuperseded && pause?.pauseRequested && !signal.aborted) {
        loopLog.info('paused before the rest of the batch', { iter, calls: restOfBatch.length });
        await pause.waitAtSafePoint(signal);
        batchSuperseded = !signal.aborted && steeringPending();
      }
      if (batchSuperseded && !signal.aborted) {
        loopLog.info('rest of the batch superseded by steering', { iter });
        for (const call of restOfBatch) {
          const o = this.vetoOutcome(opts?.trace, call, 'steering', SUPERSEDED_BY_STEERING, fmt, {
            reason: 'a user message arrived while the run was paused, before this call started',
          });
          yield o.event;
          this.messages.push(o.message);
        }
        continue;
      }

      if (delegateCalls.length > 0) {
        // Hito 17: un hijo delegado durante la Fase 3 trabaja bajo el plan aprobado.
        const delegationOpts: RunOptions = {
          ...opts,
          readOnly,
          ...(mode === 'execute' ? { planApproved: true } : {}),
          ...(diagnosing ? { diagnosisTargets: activeTargets(), diagnosisScope: scope() } : {}),
        };
        // Mientras espera a sus hijos este loop no puede empezar nada propio:
        // para la pausa, los que cuentan son ellos.
        const unpark = pauseUnit?.park();
        try {
          yield* this.runDelegations(delegateCalls, delegationOpts, signal, fmt);
        } finally {
          unpark?.();
        }
      }

      for (const call of afterReads) {
        const outcome = this.diagnosisOutcome(call, signal, fmt, incidentRequest());
        this.messages.push(outcome.message);
        yield outcome.event;
      }

      // §12.12 — cancelado mientras corrían las tools o los subagentes: no se
      // abre ningún gate más (preguntar o pedir aprobación después de un Ctrl+C
      // sería justo lo contrario de lo que pidió el usuario), pero las tool
      // calls de control pendientes reciben su resultado, para que el
      // `assistant` con `tool_calls` no quede sin respuesta en el historial.
      if (signal.aborted) {
        for (const call of [questionCall, presentPlanCall]) {
          if (!call) continue;
          const o = this.toolErrorOutcome(call.id, call.name, CANCELLED_BY_USER, true, fmt);
          yield o.event;
          this.messages.push(o.message);
        }
        loopLog.info('cancelled', { iter });
        yield { type: 'done', stopReason: 'cancelled' };
        return;
      }

      // Solo un hijo de triaje automático termina al entregar las lecturas
      // previstas. El padre sigue a cargo de contrastarlas y cerrar el caso.
      const receipt = triage?.summary();
      if (receipt && (!inbox || inbox.sealIfIdle(jobScope))) {
        yield* this.finishDiagnosis(receipt);
        return;
      }

      // -----------------------------------------------------------------------
      if (watchIncident && this.incidents.active && !signal.aborted && !batchSuperseded) {
        const step = progress.finishRound(advanced);
        if (step === 'warn')
          appendRuntimeNotice(
            this.messages,
            'Two rounds without new evidence or a saved decision. Use the existing E ids now. ' +
              this.incidents.nextStep(),
          );
        if (step === 'stop' && (!inbox || inbox.sealIfIdle(jobScope))) {
          yield {
            type: 'warning',
            message:
              'Tres rondas sin nuevas evidencias ni decisiones. Se cierra la investigación como inconclusa.',
          };
          yield* this.closeIncompleteDiagnosis(signal, fmt);
          return;
        }
      }

      // Si el agente insiste en emitir veredictos tras una denegación sin
      // mediciones, acotar la recuperación. Una nueva lectura, una instrucción
      // pendiente o una acción aceptada impiden cerrar por este camino.
      rejectedWithoutAccess =
        explicitDiagnosis &&
        mode === 'normal' &&
        this.incidents.limits?.postMortem &&
        this.incidents.accessBlocked &&
        !parseErrors.length &&
        diagnosisErrors > 0 &&
        diagnosisErrors === readyCalls.length
          ? rejectedWithoutAccess + 1
          : 0;
      if (rejectedWithoutAccess >= 2 && (!inbox || inbox.sealIfIdle(jobScope))) {
        yield* this.closeIncompleteDiagnosis(signal, fmt);
        return;
      }

      // Si todo el lote se guardó y el usuario pidió un post mortem, su
      // conclusión ya está redactada. No pedir al modelo que la reinvente.
      if (closingBatch && diagnosisBatch && mode === 'normal') {
        const summary = this.incidents.postMortem();
        if (summary && (!inbox || inbox.sealIfIdle(jobScope))) {
          yield* this.finishDiagnosis(summary);
          return;
        }
      }

      // Hito 2.5 (F7) — Gate de preguntas. Como el de plan, se resuelve al final
      // de la iteración (tras las tools del mismo turno) y siempre inyecta un
      // tool result: sin callback o sin respuestas, se instruye al agente a
      // continuar con supuestos razonables en vez de bloquear el loop.
      // -----------------------------------------------------------------------
      if (questionCall) {
        questionsAsked = true;
        const items = parseQuestionInput(questionCall.input);
        if (items.length === 0) {
          const err = 'question requiere al menos una pregunta no vacía.';
          const o = this.toolErrorOutcome(questionCall.id, questionCall.name, err, true, fmt);
          yield o.event;
          this.messages.push(o.message);
        } else {
          yield { type: 'questions_asked', questions: items };
          let answers: QuestionAnswer[] | null = null;
          try {
            answers = opts?.onAskQuestions
              ? await untilAborted(opts.onAskQuestions(items), signal, null)
              : null;
          } catch {
            answers = null;
          }
          // La resolución estricta (token opaco / dominio cerrado) la aplica
          // `formatQuestionAnswers`; aquí se recalcula solo para dejar los
          // descartes en el log: sin esto, una respuesta fuera de dominio
          // desaparecería sin rastro para quien depura el gate.
          const { rejections } = resolveQuestionAnswers(items, answers);
          loopLog.info('questions asked', {
            count: items.length,
            answered: answers !== null,
            ...(rejections.length > 0 ? { rejected: rejections.map((r) => r.reason) } : {}),
          });
          yield { type: 'questions_answered', answers };
          if (signal.aborted) {
            this.messages.push(
              this.toolMessage(questionCall.id, questionCall.name, CANCELLED_BY_USER),
            );
            yield { type: 'done', stopReason: 'cancelled' };
            return;
          }
          this.messages.push(
            this.toolMessage(
              questionCall.id,
              questionCall.name,
              formatQuestionAnswers(items, answers),
            ),
          );
        }
      }

      // -----------------------------------------------------------------------
      // Hito 7 — Fase 2: gate de aprobación. Se procesa AL FINAL del turno, tras
      // cualquier tool read-only del mismo turno, para cerrar la planificación.
      // -----------------------------------------------------------------------
      if (presentPlanCall) {
        const proposed = makePlanFromProposal(
          presentPlanCall.input as {
            summary: string;
            steps: Array<{ title: string; detail?: string }>;
          },
        );
        plan = proposed;
        yield { type: 'plan_proposed', plan: proposed };
        // No persistir antes del gate: si el usuario rechaza, el plan nunca
        // llega a ejecutarse y no debe quedar como in_progress en disco.

        // Resolver el gate. Sin callback (CI/piped sin TTY) → rechazo.
        let decision: PlanDecision;
        try {
          decision = opts?.onApprovePlan
            ? await untilAborted(opts.onApprovePlan(proposed), signal, {
                decision: 'reject',
              } as PlanDecision)
            : { decision: 'reject' };
        } catch {
          decision = { decision: 'reject' };
        }
        if (signal.aborted) {
          this.messages.push(
            this.toolMessage(presentPlanCall.id, presentPlanCall.name, CANCELLED_BY_USER),
          );
          yield { type: 'done', stopReason: 'cancelled' };
          return;
        }

        if (decision.decision === 'approve') {
          plan = decision.plan;
          mode = 'execute';
          persistPlan(isPlanComplete(plan));
          loopLog.info('plan approved', { steps: plan.steps.length });
          this.messages.push(
            this.toolMessage(
              presentPlanCall.id,
              presentPlanCall.name,
              buildExecutionInjection(plan),
            ),
          );
          // Continúa el loop: la próxima iteración ya corre en modo execute.
          continue;
        }

        // Rechazo: el turno termina sin ejecutar (UI §5.4 Fase 2).
        loopLog.info('plan rejected');
        this.messages.push(
          this.toolMessage(
            presentPlanCall.id,
            presentPlanCall.name,
            'El usuario rechazó el plan. Detente y espera nuevas instrucciones.',
          ),
        );
        yield { type: 'done', stopReason: 'stop' };
        return;
      }
    }

    loopLog.warn('max iterations reached', { maxIterations });
    yield { type: 'done', stopReason: 'max_iterations' };
  }

  /** Triaje de una apertura explícita. Las delegaciones del runtime siguen
   * el mismo contrato de eventos y mensajes que las propuestas por el modelo. */
  private async *runTriage(
    branches: TriageBranch[],
    opts: RunOptions,
    signal: AbortSignal,
    fmt: 'xml' | 'json',
  ): AsyncGenerator<AgentEvent> {
    const calls = branches.map((b) => ({
      id: 'call_' + randomUUID().replaceAll('-', ''),
      name: DELEGATE_TASK_TOOL,
      input: { profile: b.profile.name, task: b.task },
    }));
    this.messages.push({
      role: 'assistant',
      content: null,
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.input) },
      })),
    });
    for (const { id, name, input } of calls) {
      yield { type: 'tool_call_start', id, name, input_so_far: JSON.stringify(input) };
      yield { type: 'tool_call_ready', id, name, input };
    }
    if (opts.inbox?.hasPendingUserMessages() && !signal.aborted) {
      for (const call of calls) {
        const o = this.vetoOutcome(opts.trace, call, 'steering', SUPERSEDED_BY_STEERING, fmt);
        this.messages.push(o.message);
        yield o.event;
      }
      return;
    }
    yield* this.runDelegations(calls, opts, signal, fmt, branches);
  }

  /** Resolver los perfiles pedidos por el modelo o las ramas de triaje ya
   * acotadas. Emitir resultados en el orden de las llamadas (§12.3). */
  private async *runDelegations(
    delegateCalls: ToolCallReady[],
    opts: RunOptions | undefined,
    signal: AbortSignal,
    fmt: 'xml' | 'json',
    branches?: TriageBranch[],
  ): AsyncGenerator<AgentEvent> {
    const jobs: DelegationJob[] = [];
    const collected = new Map<string, string[]>();
    for (const [index, call] of delegateCalls.entries()) {
      const branch = branches?.[index];
      if (branch) {
        const ids: string[] = [];
        collected.set(call.id, ids);
        jobs.push({
          callId: call.id,
          profile: branch.profile,
          taskText: branch.task,
          subId: generateSubagentId(),
          triageScope: branch.scope,
          evidenceSink: (read, output, agent) => {
            const id = this.incidents.capture(read, output, agent);
            if (id) ids.push(id);
            return id;
          },
        });
        continue;
      }
      const input = call.input as { task?: unknown; profile?: unknown; context?: unknown };
      const profileName =
        typeof input.profile === 'string' && input.profile
          ? input.profile
          : this.config.agents.defaultProfile;
      const resolved = resolveDelegationProfile(this.extras?.profiles, profileName);

      if (!resolved.ok) {
        const o = this.toolErrorOutcome(
          call.id,
          call.name,
          resolved.error,
          true,
          fmt,
          resolved.hint,
        );
        yield o.event;
        this.messages.push(o.message);
        continue;
      }

      const context = Array.isArray(input.context)
        ? input.context.filter((p): p is string => typeof p === 'string')
        : undefined;
      jobs.push({
        callId: call.id,
        profile: resolved.profile,
        taskText: String(input.task ?? ''),
        context,
        subId: generateSubagentId(),
      });
    }

    if (jobs.length === 0) return;

    const results = yield* executeDelegations(jobs, {
      registry: this.registry,
      config: this.config,
      signal,
      opts,
      skills: this.extras?.skills,
      env: this.env,
      diagnostics: this.extras?.diagnostics,
      plugins: this.extras?.plugins,
      evidenceSink: this.incidents.active ? this.incidents.capture.bind(this.incidents) : undefined,
      failedReadSink: this.incidents.active
        ? this.incidents.failed.bind(this.incidents)
        : undefined,
    });

    for (const job of jobs) {
      const result = results.get(job.subId);
      if (!result) continue; // no debería ocurrir; defensivo.
      const ids = collected.get(job.callId);
      const serialized = truncateToolOutput(
        ids
          ? this.incidents.triageReceipt(
              ids,
              result.status,
              job.triageScope?.hostReaders ? job.triageScope.remote?.[0] : undefined,
            )
          : serializeSubagentResult(result, job.profile.name),
      );
      const o = this.toolResultOutcome(
        job.callId,
        DELEGATE_TASK_TOOL,
        serialized,
        result.usage.durationMs,
      );
      yield o.event;
      this.messages.push(o.message);
    }
  }

  // -------------------------------------------------------------------------
  // Hito 16 — frontera única hacia el historial. Todo lo que el loop entrega
  // como resultado de una tool (despachada, de control, rechazo o delegación)
  // pasa por aquí: se redacta UNA vez y el mismo texto va al evento (UI,
  // subagent_event del padre) y al mensaje (historial, SessionStore, provider).
  // Idempotente con lo que el dispatcher ya redactó.
  // -------------------------------------------------------------------------

  private diagnosisOutcome(
    call: ToolCallReady,
    signal: AbortSignal,
    fmt: 'xml' | 'json',
    request: string,
    runtime = false,
  ) {
    try {
      if (signal.aborted) throw new Error(CANCELLED_BY_USER);
      const result = this.incidents.apply(call.input, request, runtime);
      return this.toolResultOutcome(call.id, call.name, result, 0);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const next = !signal.aborted ? this.incidents.nextStep() : '';
      return this.toolErrorOutcome(
        call.id,
        call.name,
        next ? message + ' Nothing recorded by this call. ' + next : message,
        true,
        fmt,
      );
    }
  }

  private *finishDiagnosis(summary?: string): Generator<AgentEvent> {
    applyIncidentPrompt(this.messages, DIAGNOSIS_HINT);
    if (summary) {
      const delta = '\n\n' + summary;
      this.messages.push({ role: 'assistant', content: delta });
      yield { type: 'text_delta', delta };
    }
    yield { type: 'done', stopReason: 'stop' };
  }

  private async *closeIncompleteDiagnosis(
    signal: AbortSignal,
    fmt: 'xml' | 'json',
  ): AsyncGenerator<AgentEvent> {
    const saved = yield* this.recordRuntimeDiagnosis(
      'inconclusive',
      'Cierre automático de la CLI. El agente terminó sin completar la verificación. Consulta la cronología y los datos pendientes antes de atribuir una causa.',
      signal,
      fmt,
    );
    if (!saved) {
      if (!signal.aborted)
        yield {
          type: 'error',
          fatal: true,
          message: 'Could not finish the local incident report.',
        };
      yield { type: 'done', stopReason: signal.aborted ? 'cancelled' : 'error' };
      return;
    }
    yield {
      type: 'warning',
      message: `Diagnóstico incompleto. Informe inconcluso en ${this.incidents.path}`,
    };
    yield* this.finishDiagnosis(this.incidents.postMortem());
  }

  /** Igual que la delegación directa, --diagnose deja un par completo en
   * el historial y emite los eventos normales para la UI y la traza. */
  private async *recordRuntimeDiagnosis(
    action: 'symptom' | 'inconclusive' | 'history',
    text: string,
    signal: AbortSignal,
    fmt: 'xml' | 'json',
  ): AsyncGenerator<AgentEvent, boolean> {
    const id = 'call_' + randomUUID().replaceAll('-', '');
    const name = DIAGNOSIS_TOOL;
    // Los límites proceden de la petición íntegra. Solo se publica y se guarda
    // el síntoma acotado y redactado, incluso si el alias aparece al final.
    const input = {
      action,
      ...(action === 'history' ? {} : { text: this.incidents.symptom(text) }),
      ...(action === 'inconclusive' ? this.incidents.accessConclusion() : {}),
    };
    const args = JSON.stringify(input);
    this.messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
    });
    yield { type: 'tool_call_start', id, name, input_so_far: args };
    yield { type: 'tool_call_ready', id, name, input };
    const outcome = this.diagnosisOutcome({ id, name, input }, signal, fmt, text, true);
    this.messages.push(outcome.message);
    yield outcome.event;
    return outcome.event.type === 'tool_result';
  }

  private toolMessage(id: string, name: string, content: string): Message {
    return { role: 'tool', tool_call_id: id, name, content: redactText(content, this.config) };
  }

  private toolResultOutcome(
    id: string,
    name: string,
    result: string,
    durationMs: number,
    document?: string,
  ): { event: AgentEvent; message: Message } {
    const safe = redactText(result, this.config);
    return {
      event: {
        type: 'tool_result',
        id,
        name,
        result: safe,
        durationMs,
        ...(document ? { document } : {}),
      },
      message: { role: 'tool', tool_call_id: id, name, content: safe },
    };
  }

  /**
   * Una llamada que el loop no deja ejecutar: el veto va a la traza y el
   * `tool_error` dice quién la vetó (`blocked`). Siempre recuperable.
   */
  private vetoOutcome(
    trace: TraceScope | undefined,
    call: ToolCallReady,
    source: ToolBlockSource,
    error: string,
    fmt: 'xml' | 'json',
    { reason = error, suggestion }: { reason?: string; suggestion?: string } = {},
  ): { event: AgentEvent; message: Message } {
    trace?.runtime({ event: 'veto', source, tool: call.name, callId: call.id, reason });
    return this.toolErrorOutcome(call.id, call.name, error, true, fmt, suggestion, false, source);
  }

  /**
   * Una lectura repetida que ya no se ejecuta. Veto en la traza, pero sin
   * `blocked` en el evento: no es una política, y un cliente del protocolo ya
   * instalado rechazaría un origen que no conoce.
   */
  private repeatCutOutcome(
    trace: TraceScope | undefined,
    call: ToolCallReady,
    fmt: 'xml' | 'json',
    reason = REPEAT_CUT_ERROR,
  ): { event: AgentEvent; message: Message } {
    trace?.runtime({
      event: 'veto',
      source: 'repeat',
      tool: call.name,
      callId: call.id,
      reason,
    });
    return this.toolErrorOutcome(
      call.id,
      call.name,
      reason,
      true,
      fmt,
      REPEAT_CUT_SUGGESTION,
      false,
    );
  }

  private toolErrorOutcome(
    id: string,
    name: string,
    error: string,
    recoverable: boolean,
    fmt: 'xml' | 'json',
    suggestion?: string,
    executed?: boolean,
    blocked?: ToolBlockSource,
  ): { event: AgentEvent; message: Message } {
    const safe = redactText(error, this.config);
    return {
      event: {
        type: 'tool_error',
        id,
        name,
        error: safe,
        recoverable,
        ...(executed ? { executed: true } : {}),
        ...(blocked ? { blocked } : {}),
      },
      message: {
        role: 'tool',
        tool_call_id: id,
        name,
        content: formatToolError(name, safe, fmt, suggestion),
      },
    };
  }

  getContextUsage(): { used: number; max: number; pct: number; estimated: boolean } {
    return this.contextManager.usage(this.messages);
  }

  /** Iteraciones del loop ejecutadas en el último run (para usage de subagentes). */
  get iterationsRun(): number {
    return this._iterations;
  }

  /**
   * Tokens acumulados del último run (Hito 8B, best-effort). 0 si el backend
   * nunca devolvió `usage`. Los subagentes lo exponen como `usage.tokens`.
   */
  get tokensUsed(): number {
    return this._tokensUsed;
  }

  /**
   * Contabilidad de tokens con estado explícito (Hito 13). Prefiérela a
   * `tokensUsed`: un 0 puede significar «cero tokens» o «el backend no lo
   * dice», y esas dos cosas se tratan distinto.
   */
  get tokenAccounting(): TokenAccounting {
    if (this._usageReports > 0) return { status: 'reported', tokens: this._tokensUsed };
    if (this._completedRequests > 0) return { status: 'unsupported' };
    return { status: 'unavailable' };
  }

  /**
   * Desglose de uso del turno en curso (UX-3): tokens por concepto, caché,
   * tiempos y coste. Copia: mutarlo desde fuera no altera la contabilidad.
   */
  get turnUsage(): TurnUsage {
    return { ...this._turnUsage };
  }
}
