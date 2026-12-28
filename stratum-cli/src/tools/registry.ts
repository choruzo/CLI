import { zodToJsonSchema } from 'zod-to-json-schema';
import { redact } from '../logging/redact.js';
import type {
  ToolDefinition,
  ToolContext,
  ToolResult,
  ToolCallReady,
  DestructiveDecision,
  GrantMatch,
} from '../agent/types.js';
import type { ToolSchema } from '../providers/base.js';
import type { AgentMode } from '../agent/types.js';
import { truncateToolOutput } from './truncate.js';
import { canonicalJson } from './canonical-json.js';
import { untilAborted } from '../agent/concurrency.js';
import {
  PLAN_ALLOWLIST,
  PLAN_READ_ONLY_CALL_TOOLS,
  PRESENT_PLAN_TOOL,
  UPDATE_PLAN_TOOL,
} from '../agent/plan.js';
import { DELEGATE_TASK_TOOL } from './agent/delegate.js';
import { QUESTION_TOOL } from './question.js';
import { TODO_TOOL } from './todo.js';
import { TEST_EVIDENCE_TOOL } from './tdd.js';
import { DIAGNOSIS_TOOL, isObservation } from './infra/names.js';
import { READ_SKILL_TOOL } from './skills/read-skill.js';
import { describeRoutineProposal, PROPOSE_ROUTINE_TOOL } from './routines/propose.js';
import { describeWatchProposal, PROPOSE_WATCH_TOOL } from './watches/propose.js';
import { isJobTool } from '../jobs/types.js';
import { BROWSER_NAVIGATE_TOOL, isBrowserTool } from './browser/names.js';
import { getLogger } from '../logging/index.js';
import { redactText } from '../security/redact-output.js';
import { environmentGate, readOnlyVeto, type EnvironmentGate } from './call-policy.js';
import { callEffects } from './environments.js';

const log = getLogger('tools');

const EXEC_TOOL_NAME = 'exec';

/**
 * Hito 16 — red de seguridad de una tool con `structuredCancellation`: tras el
 * abort, se le da este margen para matar su trabajo y devolver su propio
 * resultado `cancelled` antes de rechazar la llamada.
 */
export const STRUCTURED_CANCEL_GRACE_MS = 5000;

/** Hito 16 — redacción de secretos (§11.3) sobre la salida o el error de una tool. */
function redactResult(result: ToolResult, ctx: ToolContext): ToolResult {
  // M15: la captura no es texto y no se redacta; sigue aparte hasta el loop.
  // 6E: de una imagen enviada, su pie (texto del modelo) sí.
  return result.ok
    ? {
        ok: true,
        output: redactText(result.output, ctx.config),
        ...(result.document ? { document: result.document } : {}),
        ...(result.image ? { image: result.image } : {}),
        ...(result.shared
          ? {
              shared: {
                ...result.shared,
                ...(result.shared.caption !== undefined
                  ? { caption: redactText(result.shared.caption, ctx.config) }
                  : {}),
              },
            }
          : {}),
      }
    : { ...result, error: redactText(result.error, ctx.config) };
}

/** Loop-1 — cuántas llamadas de solo lectura de un lote van a la vez. */
export const PARALLEL_READ_LIMIT = 2;

/**
 * Loop-1 — ¿puede la llamada ir en el pool de lecturas? Solo lo que
 * `callEffects` sabe que no muta (lecturas, `exec` read-only en cualquier
 * target) y no se declara `serialized`. Todo lo demás —escrituras, MCP, lo
 * desconocido— es una barrera: va solo, en el orden del modelo. Si clasificar
 * lanza, barrera.
 */
function runsConcurrently(tool: ToolDefinition | undefined, call: ToolCallReady): boolean {
  if (tool?.serialized === true) return false;
  try {
    const input =
      call.input && typeof call.input === 'object' ? (call.input as Record<string, unknown>) : {};
    const effects = callEffects(call.name, input);
    return effects.known && !effects.mutating;
  } catch (err) {
    log.warn('callEffects threw, serializing', { tool: call.name, err });
    return false;
  }
}

/**
 * ¿Es la tool `name` visible para el modelo en el modo dado? (Hito 7)
 * - 'normal'  → todo salvo las tools de control de plan.
 * - 'plan'    → solo la allowlist read-only + present_plan (Fase 1).
 * - 'execute' → todo salvo present_plan; update_plan sí (Fase 3).
 */
export function isToolVisibleInMode(name: string, mode: AgentMode): boolean {
  // Las tools de jobs acompañan a `exec` en todos los modos.
  if (isJobTool(name)) return isToolVisibleInMode(EXEC_TOOL_NAME, mode);
  if (mode === 'plan') {
    // Hito 17: `exec` se ofrece también — el loop admite sus llamadas read-only.
    return (
      name === PRESENT_PLAN_TOOL || PLAN_ALLOWLIST.has(name) || PLAN_READ_ONLY_CALL_TOOLS.has(name)
    );
  }
  // Hito 11: durante un plan aprobado el checklist ES el plan. Ofrecer además
  // `todo` invita al modelo a llevar dos listas divergentes del mismo trabajo.
  if (mode === 'execute') {
    return name !== PRESENT_PLAN_TOOL && name !== TODO_TOOL;
  }
  // normal
  return name !== PRESENT_PLAN_TOOL && name !== UPDATE_PLAN_TOOL;
}

/**
 * Filtrado de toolset por perfil (Hito 8A). Generaliza el filtro de modo a la
 * dimensión "perfil de subagente":
 *  - `allowedTools` (cuando no es null) restringe a su intersección.
 *  - `isSubagent` fuerza profundidad = 1 ocultando delegate_task: el subagente
 *    nunca puede delegar de nuevo (§12.16). Oculta también `question`: la TTY
 *    es del padre y un hijo en paralelo no tiene con quién dialogar.
 */
export interface ToolsetFilter {
  allowedTools?: readonly string[] | null;
  isSubagent?: boolean;
  /**
   * Hito 15 — perfil activo como agente principal. `'keep'` deja pasar las
   * tools de control del loop (`CONTROL_TOOLS`) aunque `allowedTools` no las
   * liste: un perfil describe capacidades operativas, y sin `present_plan` un
   * `/plan` bajo `/agent code` no podría ni presentar el plan. El filtro de
   * modo sigue decidiendo cuáles aplican.
   */
  controlTools?: 'keep';
  /** Hito 17 — ocultas aunque `allowedTools` las admita (y aunque sean de control). */
  hiddenTools?: readonly string[] | null;
  /**
   * Hito 17 — otro filtro que también tiene que admitir la tool (intersección).
   * Así se componen el perfil de sesión, el perfil de agente y el modo read-only
   * sin que ninguno conozca a los demás.
   */
  also?: ToolsetFilter;
}

/** Nombre de tool contra una entrada de lista: exacta o glob con `*` (`mcp__*`). */
function toolNameMatches(pattern: string, name: string): boolean {
  if (!pattern.includes('*')) return pattern === name;
  const body = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}$`).test(name);
}

/**
 * Tools de control interceptadas por el loop (nunca tocan el sistema). No
 * incluye `delegate_task`: delegar en `general` devolvería todas las tools a un
 * perfil restringido, así que solo aparece si el perfil la lista.
 */
export const CONTROL_TOOLS: ReadonlySet<string> = new Set([
  PRESENT_PLAN_TOOL,
  UPDATE_PLAN_TOOL,
  QUESTION_TOOL,
  TODO_TOOL,
  TEST_EVIDENCE_TOOL,
]);

export function isToolVisibleForProfile(name: string, filter?: ToolsetFilter): boolean {
  if (!filter) return true;
  // Las tools de jobs siguen a `exec`: quien puede lanzar un job tiene que
  // poder leerlo y pararlo, y quien no tiene `exec` no tiene jobs que mirar.
  if (isJobTool(name)) return isToolVisibleForProfile(EXEC_TOOL_NAME, filter);
  if (filter.also && !isToolVisibleForProfile(name, filter.also)) return false;
  if (filter.hiddenTools?.some((p) => toolNameMatches(p, name))) return false;
  // `read_skill` acompaña al índice `# Skills`, que todo agente recibe (también
  // un subagente): solo lee instrucciones que eligió el runtime, así que un
  // perfil restringido no la pierde por no listarla. Ocultarla sí la quita.
  if (name === READ_SKILL_TOOL) return true;
  if (filter.controlTools === 'keep' && CONTROL_TOOLS.has(name)) return true;
  // Hito 11: `todo` también queda fuera. La lista es del padre y se reinyecta
  // en SU system prompt; un hijo con contexto aislado no comparte ese estado.
  // El navegador es de la sesión y del agente principal: un hijo no lo maneja.
  if (
    filter.isSubagent &&
    (name === DELEGATE_TASK_TOOL ||
      name === DIAGNOSIS_TOOL ||
      name === QUESTION_TOOL ||
      name === TODO_TOOL ||
      isBrowserTool(name))
  ) {
    return false;
  }
  if (filter.allowedTools && !filter.allowedTools.some((p) => toolNameMatches(p, name))) {
    return false;
  }
  return true;
}

/** Hito 17 — compone filtros por intersección; `undefined` si no queda ninguno. */
export function composeToolsetFilters(
  ...filters: (ToolsetFilter | undefined)[]
): ToolsetFilter | undefined {
  const [first, ...rest] = filters.filter((f): f is ToolsetFilter => f !== undefined);
  if (!first) return undefined;
  const tail = composeToolsetFilters(...rest);
  if (!tail) return first;
  return { ...first, also: first.also ? composeToolsetFilters(first.also, tail) : tail };
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private disabledTools = new Set<string>();

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  /**
   * Retira una tool del registro. La usa `/mcp reload` (Hito 10) para que las
   * tools de un server que ya no conecta no queden apuntando a un cliente
   * muerto. Devuelve true si la tool existía.
   */
  unregister(name: string, preserveFailures = false): boolean {
    if (!preserveFailures) this.disabledTools.delete(name);
    return this.tools.delete(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /** Elimina la tool del schema enviado al LLM para el resto de la sesión (spec 12.3). */
  disableForSession(name: string): void {
    this.disabledTools.add(name);
  }

  /** Deshace `disableForSession` (M20: `read_skill` cuando un conector trae la primera skill). */
  enableForSession(name: string): void {
    this.disabledTools.delete(name);
  }

  list(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  /**
   * Las tools en el orden en que se ofrecen al modelo. Las definiciones van al
   * principio del prompt, así que su orden decide cuánto reutiliza la caché de
   * prefijo del backend: tiene que ser el mismo en cada llamada y en cada
   * sesión. Las built-in conservan el de registro, que fija el código; las MCP
   * van después y ordenadas por nombre, porque su orden de registro depende de
   * qué server conecta antes (arranque `lazy`, reconexiones) y de cómo anuncie
   * cada uno su catálogo.
   *
   * Lo mismo vale dentro de cada definición: el JSON Schema de una tool MCP lo
   * serializa su server, y el orden de sus claves puede cambiar entre arranques
   * sin que cambie el schema. Se manda en forma canónica (`canonicalParameters`).
   * Los schemas de las built-in salen de Zod, en un orden que fija el código: no
   * se tocan.
   */
  private canonicalOrder(): ToolDefinition[] {
    const builtin: ToolDefinition[] = [];
    const mcp: ToolDefinition[] = [];
    for (const tool of this.tools.values())
      (tool.name.startsWith('mcp__') ? mcp : builtin).push(tool);
    mcp.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return [...builtin, ...mcp];
  }

  /** Schema MCP con las claves ordenadas; una copia por schema, no por llamada al modelo. */
  private readonly canonicalCache = new WeakMap<object, Record<string, unknown>>();

  private canonicalParameters(raw: Record<string, unknown>): Record<string, unknown> {
    let canonical = this.canonicalCache.get(raw);
    if (!canonical) {
      canonical = canonicalJson(raw);
      this.canonicalCache.set(raw, canonical);
    }
    return canonical;
  }

  toToolSchemas(mode: AgentMode = 'normal', filter?: ToolsetFilter): ToolSchema[] {
    return this.canonicalOrder()
      .filter((tool) => !this.disabledTools.has(tool.name))
      .filter((tool) => isToolVisibleInMode(tool.name, mode))
      .filter((tool) => isToolVisibleForProfile(tool.name, filter))
      .map((tool) => {
        // Tools MCP traen su propio JSON Schema — usarlo directamente para
        // evitar una conversión lossy (JSON Schema → Zod → JSON Schema).
        const parameters: Record<string, unknown> = tool.rawParameters
          ? this.canonicalParameters(tool.rawParameters)
          : (() => {
              const full = zodToJsonSchema(tool.schema, {
                $refStrategy: 'none',
                target: 'jsonSchema7',
              }) as Record<string, unknown>;
              const { $schema: _unused, ...rest } = full;
              return rest;
            })();
        return {
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters,
          },
        } satisfies ToolSchema;
      });
  }
}

/**
 * Una llamada rechazada sin preguntar: se anota en la traza y el resultado
 * lleva quién la vetó (`blocked`), que viaja hasta el `tool_error`. El motivo
 * ya llega redactado.
 */
/**
 * M27 — tope del texto de una confirmación que se aprueba entera
 * (`describeConfirmation`): lo que el publicador manda sin recortar
 * (`INPUT_CHARS` de `host/session-publisher.ts`).
 */
const CONFIRMATION_TEXT_MAX = 2_000;

function vetoed(
  ctx: ToolContext,
  call: ToolCallReady,
  source: 'preflight' | 'read-only' | 'environment' | 'steering' | 'plugin',
  veto: ToolResult,
): ToolResult {
  ctx.trace?.runtime({
    event: 'veto',
    source,
    tool: call.name,
    callId: call.id,
    reason: veto.ok ? '' : veto.error,
  });
  return veto.ok ? veto : { ...veto, blocked: source };
}

/** Resultado de una llamada que no llegó a ejecutarse porque el turno se canceló. */
function cancelledBeforeRun(): ToolResult {
  return {
    ok: false,
    error: 'Cancelled by the user before it ran.',
    recoverable: true,
    countsAsFailure: false,
  };
}

export interface DispatchResult {
  callId: string;
  toolName: string;
  /**
   * El resultado de la tool, redactado y truncado. Es el que leen los
   * consumidores internos (el write-log): ningún plugin lo cambia.
   */
  result: ToolResult;
  /**
   * PL1 — lo que ve el modelo cuando un `tool.after` de plugin cambió la salida
   * (redactado y truncado otra vez). Ausente → `result`.
   */
  presented?: ToolResult;
  durationMs: number;
  /** No llegó a ejecutarse: vetada, denegada, descartada por steering o cancelada antes. */
  notRun?: true;
}

/** La concesión que cubre la llamada, o `null`. Un fallo de la consulta es `null`: se pregunta. */
function matchGrant(ctx: ToolContext, tool: string, target: string | undefined): GrantMatch | null {
  try {
    return ctx.approvalGrants?.match(tool, target) ?? null;
  } catch (err) {
    log.warn('grant lookup threw', { tool, err });
    return null;
  }
}

export class ToolDispatcher {
  private readonly toolFailureCounts = new Map<string, number>();
  /** El usuario respondió `!` (allow-all): no volver a preguntar en esta sesión. */
  private allowAllDestructive = false;

  constructor(
    private readonly registry: ToolRegistry,
    private readonly maxToolRetries: number = 3,
    private readonly cancelGraceMs: number = STRUCTURED_CANCEL_GRACE_MS,
  ) {}

  async dispatch(calls: ToolCallReady[], ctx: ToolContext): Promise<DispatchResult[]> {
    if (calls.length === 0) return [];

    // -------------------------------------------------------------------
    // Fase de confirmación destructiva (§12.5 / UI §12).
    // Se resuelve secuencialmente ANTES de ejecutar nada (§12.9: nunca dos
    // prompts a la vez), así las aprobadas pueden correr en paralelo después.
    // -------------------------------------------------------------------
    const denied = new Map<string, ToolResult>();

    // Capa de veto (Hito 11): se evalúa ANTES de confirmar nada. Al usuario no
    // se le pregunta por un `rm -rf /` que nunca se va a ejecutar, y ninguna
    // política de sesión puede levantar este rechazo.
    // PL1: primero los `tool.before` de los plugins, para todo el lote. Solo
    // vetan (no cambian argumentos ni aprueban), así que su orden respecto a las
    // guardas no afecta a la seguridad: va primero para no preguntar por algo
    // que un plugin va a vetar.
    const pluginVetoes = await this.pluginVetoes(calls, ctx);
    for (const call of calls) {
      const byPlugin = pluginVetoes.get(call.id);
      if (byPlugin) {
        denied.set(call.id, vetoed(ctx, call, 'plugin', byPlugin));
        continue;
      }
      // Hito 17: el modo read-only (de sesión o de entorno) va antes que el
      // preflight de la tool — es una política de la sesión, no de la tool.
      const readOnly = this.readOnlyVeto(call, ctx);
      const veto = readOnly ?? this.preflight(call, ctx);
      if (veto === null) continue;
      denied.set(call.id, vetoed(ctx, call, readOnly ? 'read-only' : 'preflight', veto));
    }

    for (const call of calls) {
      if (denied.has(call.id)) continue;
      // §12.12: tras un Ctrl+C no se pregunta nada más al usuario.
      if (ctx.signal.aborted) break;
      const verdict = await this.confirmIfDestructive(call, ctx);
      // Hito 16: el rechazo cita el comando, que puede llevar un secreto.
      if (verdict !== null) denied.set(call.id, redactResult(verdict, ctx));
    }

    // Pausa cooperativa — punto seguro del dispatcher: entre decidir y ejecutar.
    // Si se pidió pausa mientras una persona contestaba, su respuesta no la
    // levanta: lo aprobado espera aquí y se ejecuta al reanudar. Una tool que
    // ya empezó no pasa por aquí: termina.
    if (ctx.pause?.pauseRequested && !ctx.signal.aborted && denied.size < calls.length) {
      await ctx.pause.waitAtSafePoint(ctx.signal);
      // Y si durante esa pausa el usuario redirigió al agente, lo aprobado
      // tampoco se ejecuta: la aprobación era anterior al mensaje. Consta como
      // resuelta, pero la acción se descarta —igual que un lote propuesto y
      // aún no despachado— y el modelo decide de nuevo con el mensaje delante.
      const superseded = ctx.signal.aborted ? null : (ctx.supersededBySteering?.() ?? null);
      if (superseded !== null) {
        for (const call of calls) {
          if (denied.has(call.id)) continue;
          const veto: ToolResult = {
            ok: false,
            error: superseded,
            recoverable: true,
            countsAsFailure: false,
          };
          denied.set(call.id, vetoed(ctx, call, 'steering', veto));
        }
      }
    }

    // §12.12: una llamada que aún no empezó no se lanza con el turno ya
    // cancelado. Antes se ejecutaba con la señal abortada y el `race` la daba
    // por cancelada, pero una tool que no mira la señal (`write_file`) llegaba
    // a escribir igualmente.
    if (ctx.signal.aborted) {
      for (const call of calls) {
        if (!denied.has(call.id)) denied.set(call.id, cancelledBeforeRun());
      }
    }

    const approved = calls.filter((c) => !denied.has(c.id));

    const deniedResults: DispatchResult[] = calls
      .filter((c) => denied.has(c.id))
      .map((c) => ({
        callId: c.id,
        toolName: c.name,
        result: denied.get(c.id)!,
        durationMs: 0,
        notRun: true as const,
      }));

    const executed = await this.dispatchApproved(approved, ctx);

    // Mantener el orden original de las calls
    const byId = new Map<string, DispatchResult>();
    for (const r of [...deniedResults, ...executed]) byId.set(r.callId, r);
    return calls.map((c) => byId.get(c.id)!);
  }

  /**
   * PL1 — vetos de `tool.before` del lote. El host ya falla cerrado (un handler
   * que lanza o vence su plazo veta); si el propio host lanzase, se vetan todas.
   * El motivo lo escribe un tercero: se redacta como cualquier otro.
   */
  private async pluginVetoes(
    calls: ToolCallReady[],
    ctx: ToolContext,
  ): Promise<Map<string, ToolResult>> {
    const out = new Map<string, ToolResult>();
    const plugins = ctx.plugins;
    if (!plugins?.hasHook('tool.before')) return out;
    const blocked = (reason: string): ToolResult =>
      redactResult({ ok: false, error: reason, recoverable: true, countsAsFailure: false }, ctx);
    try {
      const vetoes = await plugins.vetoBatch(
        calls.map((call) => ({
          callId: call.id,
          tool: call.name,
          input: call.input,
          agent: ctx.pluginAgent ?? { kind: 'main' },
          ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
        })),
        ctx.signal,
      );
      for (const [callId, veto] of vetoes) {
        out.set(callId, blocked(veto.reason));
        log.warn('plugin blocked', { callId, plugin: veto.pluginId });
      }
    } catch (err) {
      log.warn('plugin veto phase threw', { err });
      for (const call of calls) {
        out.set(
          call.id,
          blocked(
            'Blocked: the plugin checks could not be evaluated, so this call was not executed.',
          ),
        );
      }
    }
    return out;
  }

  /**
   * PL1 — `tool.after`: los plugins ven el resultado ya redactado y pueden
   * sustituir la salida que verá el modelo, solo si fue bien. Lo que devuelven
   * se redacta y trunca otra vez. `undefined` si nadie la cambió (o falló: los
   * hooks que observan fallan abierto).
   */
  private async pluginAfter(
    call: ToolCallReady,
    result: ToolResult,
    durationMs: number,
    ctx: ToolContext,
  ): Promise<ToolResult | undefined> {
    const plugins = ctx.plugins;
    if (!plugins?.hasHook('tool.after')) return undefined;
    try {
      const output = await plugins.afterTool(
        {
          tool: call.name,
          input: call.input,
          callId: call.id,
          ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
          agent: ctx.pluginAgent ?? { kind: 'main' },
          ok: result.ok,
          ...(result.ok ? { output: result.output } : { error: result.error }),
          durationMs,
        },
        ctx.signal,
      );
      if (output === undefined || !result.ok) return undefined;
      return { ok: true, output: truncateToolOutput(redactText(output, ctx.config)) };
    } catch (err) {
      log.warn('plugin tool.after phase threw', { tool: call.name, err });
      return undefined;
    }
  }

  /** Hito 17 — veto de modo read-only (§12.18), de sesión o de entorno. */
  private readOnlyVeto(call: ToolCallReady, ctx: ToolContext): ToolResult | null {
    let verdict: ToolResult | null;
    try {
      verdict = readOnlyVeto(call.name, call.input, ctx);
    } catch (err) {
      log.warn('read-only check threw', { tool: call.name, err });
      // Falla cerrado solo en una sesión read-only: ahí dejar pasar una
      // escritura sería peor que rechazar una lectura.
      return ctx.readOnly
        ? {
            ok: false,
            error: 'Read-only session: the call could not be verified as read-only.',
            recoverable: true,
            countsAsFailure: false,
          }
        : null;
    }
    if (verdict === null) return null;
    verdict = redactResult(verdict, ctx);
    log.warn('read-only blocked', { tool: call.name, reason: verdict.ok ? '' : verdict.error });
    return verdict;
  }

  /**
   * Veto de preflight (Hito 11). `null` si la tool no define el hook o lo pasa.
   * Un fallo del propio hook **falla cerrado**: el preflight es el único punto
   * donde viven los vetos inapelables (hard-deny de `exec`, rutas `blocked`,
   * confinamiento de Desktop), así que dejar pasar la call cuando el chequeo no
   * se pudo evaluar sería levantar justo lo que no se puede levantar.
   */
  private preflight(call: ToolCallReady, ctx: ToolContext): ToolResult | null {
    const tool = this.registry.get(call.name);
    if (!tool?.preflight) return null;
    let verdict: ToolResult | null;
    try {
      verdict = tool.preflight(call.input, ctx);
    } catch (err) {
      log.warn('preflight threw', { tool: call.name, err });
      return {
        ok: false,
        error:
          `Tool "${call.name}": the safety check could not be evaluated for this call, ` +
          'so it was not executed. Rephrase the call (simpler arguments) or use another approach.',
        recoverable: true,
        countsAsFailure: false,
      };
    }
    if (verdict === null) return null;
    verdict = redactResult(verdict, ctx);
    log.warn('preflight blocked', {
      tool: call.name,
      reason: verdict.ok ? '' : verdict.error,
    });
    return verdict;
  }

  /**
   * Devuelve `null` si la call puede ejecutarse, o un ToolResult de error si
   * fue bloqueada (denegada por el usuario o por política).
   */
  private async confirmIfDestructive(
    call: ToolCallReady,
    ctx: ToolContext,
  ): Promise<ToolResult | null> {
    const tool = this.registry.get(call.name);
    if (!tool) return null; // dispatchOne reportará "not found"

    // Hito 17 — regla del entorno del target que la llamada cambia (§12.18).
    let gate: EnvironmentGate | null = null;
    try {
      gate = environmentGate(call.name, call.input, ctx);
    } catch (err) {
      // Falla cerrado: sin poder decidir el entorno, un `confirm-always` o un
      // `typed` quedarían sin efecto.
      log.warn('environment gate threw', { tool: call.name, err });
      return vetoed(ctx, call, 'environment', {
        ok: false,
        error:
          `Tool "${call.name}": the environment policy could not be evaluated for this call, ` +
          'so it was not executed.',
        recoverable: true,
        countsAsFailure: false,
      });
    }
    // `confirm-always`: se pregunta por todo cambio, y ni
    // `tools.confirmDestructive: false`, ni `--allow-destructive`, ni el
    // allow-all de sesión lo saltan.
    // Lo mismo si la propia tool lo exige para esta llamada (un push forzado).
    let toolForced = false;
    try {
      toolForced = tool.confirmAlways?.(call.input, ctx) ?? false;
    } catch (err) {
      // Falla cerrado: ante la duda, se pregunta siempre.
      log.warn('confirmAlways threw', { tool: call.name, err });
      toolForced = true;
    }
    const forced = gate?.forced === true || toolForced;

    if (!forced && !ctx.config.tools.confirmDestructive) return null;

    let dynamicDestructive = false;
    try {
      dynamicDestructive = tool.isDestructive?.(call.input, ctx) ?? false;
    } catch (err) {
      // Ante la duda, se pregunta: tratarla como inocua sería fallar abierto.
      log.warn('isDestructive threw', { tool: call.name, err });
      dynamicDestructive = true;
    }
    const isDestructive = forced || tool.destructive === true || dynamicDestructive;
    if (!isDestructive) return null;

    const policy = ctx.destructivePolicy ?? (ctx.allowDestructive === true ? 'allow' : 'ask');

    if (!forced) {
      if (policy === 'allow' || this.allowAllDestructive) return null;
      // Entorno `allow` (un laboratorio): sin confirmación, salvo que la sesión
      // deniegue (`--deny-destructive`, CI) o el host pida `confirmAll`.
      if (gate?.env.policy === 'allow' && policy === 'ask' && !gate.hostConfirmAll) return null;
    }

    // Hito 16: la descripción cita el comando (puede llevar un secreto) y va al
    // log y al prompt de confirmación: redactada con el núcleo y los extras.
    // M27 — una tool que da su propio texto (lo forzado de un conector, que se
    // aprueba entero) lo recibe con los argumentos ya redactados.
    let described: string;
    try {
      described = tool.describeConfirmation
        ? tool.describeConfirmation(redact(call.input))
        : describeCall(call);
    } catch (err) {
      // Falla cerrado: lo que se aprueba entero no se pregunta con un resumen.
      log.warn('describeConfirmation threw', { tool: call.name, err });
      return vetoed(ctx, call, 'preflight', {
        ok: false,
        error: `Tool "${call.name}": its confirmation could not be described, so it was not executed.`,
        recoverable: true,
        countsAsFailure: false,
      });
    }
    const description = redactText(described, ctx.config);
    // Lo que da su propio texto se aprueba entero: si al redactarlo ya no cabe
    // en lo que publica el anfitrión (se recortaría), no se pregunta.
    if (tool.describeConfirmation && description.length > CONFIRMATION_TEXT_MAX) {
      return vetoed(ctx, call, 'preflight', {
        ok: false,
        error:
          `Tool "${call.name}": its confirmation is too long to be shown in full ` +
          `(${description.length} characters; at most ${CONFIRMATION_TEXT_MAX}), so it was not executed.`,
        recoverable: true,
        countsAsFailure: false,
      });
    }
    const traceDecision = (
      decision: 'approved' | 'allow-all' | 'granted' | 'denied' | 'blocked',
      grant?: GrantMatch,
    ): void =>
      ctx.trace?.runtime({
        event: 'confirmation',
        decision,
        tool: call.name,
        callId: call.id,
        description,
        ...(gate ? { environment: gate.env.name } : {}),
        ...(forced ? { forced: true } : {}),
        ...(grant ? { grantId: grant.id, grantExpiresAt: grant.expiresAt } : {}),
      });

    // M17 — una concesión temporal de la sesión cubre la llamada: no se
    // pregunta. Nunca en lo forzado ni con frase (`grantScope` da `null`), y
    // nunca contra `--deny-destructive`.
    const scope = this.grantScope(call, ctx, gate, forced);
    const grant = policy !== 'deny' && scope ? matchGrant(ctx, call.name, scope.target) : null;
    if (grant) {
      log.info('destructive allowed by grant', {
        tool: call.name,
        grantId: grant.id,
        description,
        env: gate?.env.name,
      });
      traceDecision('granted', grant);
      return null;
    }

    if (policy === 'deny' || !ctx.confirmDestructive) {
      // --deny-destructive explícito, o modo piped/CI sin TTY (§12.5)
      log.warn('destructive blocked', {
        tool: call.name,
        policy,
        description,
        env: gate?.env.name,
      });
      traceDecision('blocked');
      return {
        ok: false,
        error: gate?.forced
          ? `Change blocked: ${description}. Environment "${gate.env.name}" requires the user to ` +
            'approve every change, and nobody can approve it in this session. Ask the user to run ' +
            'it from an interactive session.'
          : toolForced
            ? `Operation blocked: ${description}. It has to be approved by the user every time, ` +
              'and nobody can approve it in this session. Ask the user to run it themselves.'
            : `Destructive operation blocked: ${description}. ` +
              'Destructive operations are not allowed in this session. Consider a non-destructive alternative.',
        recoverable: true,
      };
    }

    let decision: DestructiveDecision;
    try {
      // Un Ctrl+C mientras se pregunta equivale a «no» (§12.12), aunque la UI no
      // llegue a resolver su promesa.
      const pending = ctx.confirmDestructive({
        callId: call.id,
        toolName: call.name,
        description,
        ...(gate
          ? {
              target: gate.target,
              environment: { name: gate.env.name, tier: gate.env.tier },
              ...(gate.phrase ? { confirmPhrase: gate.phrase } : {}),
            }
          : scope?.target !== undefined
            ? { target: scope.target }
            : {}),
        ...(forced ? { forced: true } : {}),
        ...(scope ? { grantable: true } : {}),
      });
      decision = await untilAborted(pending, ctx.signal, 'deny');
    } catch {
      decision = 'deny';
    }
    if (ctx.signal.aborted) return cancelledBeforeRun();

    log.info('destructive decision', {
      tool: call.name,
      decision,
      description,
      env: gate?.env.name,
    });

    traceDecision(
      decision === 'approve' ? 'approved' : decision === 'allow-all' ? 'allow-all' : 'denied',
    );

    if (decision === 'allow-all') {
      // `confirm-always` y la confirmación tecleada no admiten «permitir todo»:
      // la aprobación vale solo para esta llamada.
      if (!forced && !gate?.phrase) this.allowAllDestructive = true;
      return null;
    }
    if (decision === 'approve') return null;

    return {
      ok: false,
      error: `User denied execution of: ${description}. Ask the user how to proceed or try a non-destructive alternative.`,
      recoverable: true,
    };
  }

  /**
   * M17 — la pareja tool + target que cubriría una concesión para esta llamada,
   * o `null` si no admite ninguna: forzada, con frase, una sesión sin
   * concesiones, o una llamada que cambia más de un target (una concesión
   * cubre uno). Sin target (una tool que Stratum no sabe clasificar), la tool
   * entera. Un fallo al clasificar es `null`: se pregunta.
   */
  private grantScope(
    call: ToolCallReady,
    ctx: ToolContext,
    gate: EnvironmentGate | null,
    forced: boolean,
  ): { target?: string } | null {
    if (forced || gate?.phrase !== undefined || ctx.approvalGrants?.enabled !== true) return null;
    let targets: string[];
    try {
      targets = [
        ...new Set(
          callEffects(call.name, call.input, ctx.config)
            .targets.filter((t) => t.mutating)
            .map((t) => t.target),
        ),
      ];
    } catch (err) {
      log.warn('grant scope threw', { tool: call.name, err });
      return null;
    }
    if (targets.length > 1) return null;
    if (gate && targets[0] !== gate.target) return null;
    return targets.length === 1 ? { target: targets[0]! } : {};
  }

  private async dispatchApproved(
    calls: ToolCallReady[],
    ctx: ToolContext,
  ): Promise<DispatchResult[]> {
    if (calls.length === 0) return [];
    if (calls.length === 1) {
      return [await this.dispatchOne(calls[0]!, ctx)];
    }

    // Loop-1: las lecturas seguidas forman un grupo que corre en un pool de
    // PARALLEL_READ_LIMIT; una llamada que no es de solo lectura espera a que
    // el grupo termine y corre sola. Así una lectura posterior a una escritura
    // ve lo escrito, y los resultados quedan en el orden del modelo.
    const results: DispatchResult[] = new Array(calls.length);
    let group: number[] = [];
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!;
      if (runsConcurrently(this.registry.get(call.name), call)) {
        group.push(i);
        continue;
      }
      await this.dispatchPool(calls, group, results, ctx);
      group = [];
      results[i] = await this.settleOne(call, ctx);
    }
    await this.dispatchPool(calls, group, results, ctx);
    return results;
  }

  /** Ejecuta `indices` de `calls` con a lo sumo PARALLEL_READ_LIMIT en vuelo. */
  private async dispatchPool(
    calls: ToolCallReady[],
    indices: number[],
    results: DispatchResult[],
    ctx: ToolContext,
  ): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < indices.length) {
        const i = indices[next++]!;
        results[i] = await this.settleOne(calls[i]!, ctx);
      }
    };
    const workers = Math.min(PARALLEL_READ_LIMIT, indices.length);
    await Promise.all(Array.from({ length: workers }, worker));
  }

  /** `dispatchOne` sin rechazos: una excepción es un error recuperable de esa llamada. */
  private async settleOne(call: ToolCallReady, ctx: ToolContext): Promise<DispatchResult> {
    try {
      return await this.dispatchOne(call, ctx);
    } catch (err) {
      return {
        callId: call.id,
        toolName: call.name,
        result: { ok: false, error: String(err), recoverable: true },
        durationMs: 0,
      };
    }
  }

  private recordFailure(name: string): void {
    this.toolFailureCounts.set(name, (this.toolFailureCounts.get(name) ?? 0) + 1);
  }

  /**
   * Hito 16 — contabilidad CONSECUTIVA (§12.3, y lo que ya decía el mensaje de
   * deshabilitado): un éxito reinicia la racha; un error que la tool marca con
   * `countsAsFailure: false` (un comando que se ejecutó y salió ≠ 0) ni suma ni
   * la reinicia. Antes el contador era acumulado: tres `grep` sin coincidencias
   * a lo largo de la sesión bastaban para quedarse sin shell.
   */
  private recordOutcome(name: string, result: ToolResult): void {
    if (result.ok) {
      this.toolFailureCounts.delete(name);
      return;
    }
    if (result.countsAsFailure === false) return;
    this.recordFailure(name);
  }

  /**
   * §12.3 — al ALCANZAR el límite de fallos consecutivos la tool se deshabilita
   * en ese mismo resultado (que pasa a no recuperable y lo explica), no en la
   * llamada siguiente: si no, seguiría en el schema de la próxima iteración.
   */
  private applyRetryLimit(name: string, result: ToolResult): ToolResult {
    if (result.ok || result.countsAsFailure === false) return result;
    const failures = this.toolFailureCounts.get(name) ?? 0;
    if (failures < this.maxToolRetries) return result;
    this.registry.disableForSession(name);
    log.warn('tool disabled for session', { tool: name, failures });
    return {
      ...result,
      recoverable: false,
      error:
        `${result.error}\n\nTool "${name}" has been disabled for this session after ` +
        `${failures} consecutive failures.`,
    };
  }

  private async dispatchOne(call: ToolCallReady, ctx: ToolContext): Promise<DispatchResult> {
    const start = Date.now();
    const tool = this.registry.get(call.name);

    if (!tool) {
      log.warn('tool not found', { tool: call.name });
      return {
        callId: call.id,
        toolName: call.name,
        result: { ok: false, error: `Tool "${call.name}" not found`, recoverable: false },
        durationMs: Date.now() - start,
      };
    }

    const failCount = this.toolFailureCounts.get(call.name) ?? 0;
    if (failCount >= this.maxToolRetries) {
      log.warn('tool disabled for session', { tool: call.name, failures: failCount });
      this.registry.disableForSession(call.name);
      return {
        callId: call.id,
        toolName: call.name,
        result: {
          ok: false,
          error: `Tool "${call.name}" has been disabled for this session after ${failCount} consecutive failures.`,
          recoverable: false,
        },
        durationMs: Date.now() - start,
      };
    }

    log.debug('tool start', { tool: call.name });

    const parsed = tool.schema.safeParse(call.input);
    if (!parsed.success) {
      this.recordFailure(call.name);
      const error = redactText(`Invalid parameters: ${parsed.error.message}`, ctx.config);
      log.warn('tool invalid params', { tool: call.name, error });
      return {
        callId: call.id,
        toolName: call.name,
        result: this.applyRetryLimit(call.name, { ok: false, error, recoverable: true }),
        durationMs: Date.now() - start,
      };
    }

    // Timeout y cancelación: el signal derivado combina la cancelación del
    // usuario (Ctrl+C → ctx.signal) con el timeout de la tool, y se pasa a
    // execute() para que las tools bien portadas aborten su trabajo subyacente
    // (fetch, execa...). El Promise.race actúa de red de seguridad para tools
    // que ignoren el signal.
    const timeoutMs = tool.timeout ?? 30000;
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(
      () =>
        timeoutController.abort(new Error(`Tool "${call.name}" timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    const combinedSignal = AbortSignal.any([ctx.signal, timeoutController.signal]);
    const execCtx: ToolContext = { ...ctx, signal: combinedSignal, callId: call.id };
    // Hito 16: con `structuredCancellation` la tool mata su propio trabajo y
    // devuelve un resultado `cancelled`; si el race rechazase en el acto, ese
    // resultado (y su auditoría) se perdería. Solo queda una red de seguridad.
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    // Un abort que llega cuando la tool ya terminó no debe armar nada: sin esto,
    // un Ctrl+C tras un `exec` dejaba un temporizador de gracia vivo.
    let raceSettled = false;
    let onRaceAbort: (() => void) | undefined;

    try {
      let raw = await Promise.race([
        tool.execute(parsed.data, execCtx),
        new Promise<never>((_, reject) => {
          onRaceAbort = () => {
            if (raceSettled) return;
            const reason: unknown = combinedSignal.reason;
            const err =
              reason instanceof Error ? reason : new Error(`Tool "${call.name}" was cancelled`);
            if (tool.structuredCancellation) {
              graceTimer = setTimeout(() => reject(err), this.cancelGraceMs);
            } else {
              reject(err);
            }
          };
          combinedSignal.addEventListener('abort', onRaceAbort, { once: true });
          // Una señal que ya llega abortada no vuelve a emitir `abort`: sin
          // esto, la red de seguridad no se armaría nunca.
          if (combinedSignal.aborted) onRaceAbort();
        }),
      ]).finally(() => {
        raceSettled = true;
        if (onRaceAbort) combinedSignal.removeEventListener('abort', onRaceAbort);
      });
      clearTimeout(timeoutId);
      clearTimeout(graceTimer);
      this.recordOutcome(call.name, raw);
      raw = this.applyRetryLimit(call.name, raw);
      // Redactar ANTES de loguear y de truncar: un bloque PEM cortado por el
      // truncado dejaría de casar con su patrón.
      const result = redactResult(raw, ctx);
      const durationMs = Date.now() - start;
      if (result.ok) {
        log.debug('tool ok', { tool: call.name, durationMs, outputChars: result.output.length });
      } else {
        // Un comando que se ejecutó y salió mal (`countsAsFailure: false`) es
        // operación normal y el usuario ya lo ve en el bloque de la tool: va a
        // `info`, que en el chat no llega a stderr.
        const level = result.countsAsFailure === false ? 'info' : 'warn';
        log[level]('tool error', {
          tool: call.name,
          durationMs,
          recoverable: result.recoverable,
          error: result.error,
        });
      }
      // F4: truncar cualquier salida de tool antes de que entre al historial,
      // para proteger el contexto del modelo (cabeza 80% + cola 20%).
      const truncated: ToolResult = result.ok
        ? {
            ok: true,
            output: truncateToolOutput(result.output),
            ...(result.document ? { document: result.document } : {}),
            ...(result.image ? { image: result.image } : {}),
            ...(result.shared ? { shared: result.shared } : {}),
          }
        : { ...result, error: truncateToolOutput(result.error) };
      const presented = await this.pluginAfter(call, result, durationMs, ctx);
      return {
        callId: call.id,
        toolName: call.name,
        result: truncated,
        ...(presented ? { presented } : {}),
        durationMs,
      };
    } catch (err) {
      clearTimeout(timeoutId);
      clearTimeout(graceTimer);
      // Que el usuario cancele no es un fallo de la tool: sin esto, tres Ctrl+C
      // durante un `web_fetch` lento lo deshabilitaban para toda la sesión. El
      // timeout propio de la tool sí cuenta.
      const cancelledByUser = ctx.signal.aborted;
      if (!cancelledByUser) this.recordFailure(call.name);
      const failure: ToolResult = {
        ok: false,
        error: String(err instanceof Error ? err.message : err),
        recoverable: true,
        ...(cancelledByUser ? { countsAsFailure: false } : {}),
      };
      const result = this.applyRetryLimit(call.name, redactResult(failure, ctx));
      log.warn('tool threw', {
        tool: call.name,
        durationMs: Date.now() - start,
        error: result.ok ? '' : result.error,
      });
      // Un error no se convierte en éxito: el plugin solo lo observa.
      await this.pluginAfter(call, result, Date.now() - start, ctx);
      return {
        callId: call.id,
        toolName: call.name,
        result,
        durationMs: Date.now() - start,
      };
    }
  }
}

/** Descripción legible de una tool call para el prompt de confirmación. */
export function describeCall(call: ToolCallReady): string {
  if (isObservation(call.name)) {
    const { target, ...query } = call.input;
    return `${call.name} [${typeof target === 'string' ? target.trim() : 'local'}]: ${JSON.stringify(redact(query))}`;
  }
  // `exec` y tools SSH (§12.14): el dónde va primero — antes de saber *qué* se
  // ejecuta, el usuario necesita saber *dónde*.
  if (call.name === 'exec' && typeof call.input.command === 'string') {
    const target =
      typeof call.input.target === 'string' && call.input.target.trim()
        ? call.input.target.trim()
        : 'local';
    return `exec [${target}]: ${call.input.command}`;
  }
  if (call.name.startsWith('ssh_') && typeof call.input.host === 'string') {
    const detail = [call.input.localPath, call.input.remotePath].filter(Boolean).join(' → ');
    return `${call.name} [${call.input.host}]: ${detail}`;
  }
  // M16 — aprobar una rutina es aprobar su prompt: entero, nunca el resumen de 120.
  if (call.name === PROPOSE_ROUTINE_TOOL) return describeRoutineProposal(call.input);
  // M22 — aprobar un vigilante es aprobarlo entero: lo enseñado es lo que se guarda.
  if (call.name === PROPOSE_WATCH_TOOL) return describeWatchProposal(call.input);
  // Aprobar una navegación es aprobar su URL: entera, nunca el resumen de 120.
  if (call.name === BROWSER_NAVIGATE_TOOL && typeof call.input.url === 'string') {
    return `${BROWSER_NAVIGATE_TOOL}: ${call.input.url}`;
  }
  // Redacción estructural antes de serializar: `redactText` (que el dispatcher
  // aplica después) solo reconoce formas de secreto, no un `{"password": "…"}`
  // cualquiera. La descripción viaja al usuario — a la terminal y, en Stratum
  // Desktop, al webview (`confirm_request`).
  const compact = JSON.stringify(redact(call.input));
  const summary = compact.length > 120 ? compact.slice(0, 117) + '...' : compact;
  return `${call.name}: ${summary}`;
}
