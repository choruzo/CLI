/**
 * Llamadas repetidas: la misma tool con los mismos argumentos que una llamada
 * anterior del mismo agente y turno, sin que entre las dos se haya ejecutado
 * nada que cambie el estado. Releer un fichero tras editarlo no cuenta;
 * releerlo dos veces seguidas, o relanzar tal cual el comando que acaba de
 * fallar, sí.
 *
 * A partir de la cuarta lectura idéntica el loop ya no la ejecuta (`excess`), y
 * si el modelo insiste, cierra el turno con una respuesta sin tools.
 *
 * Una sola regla para dos consumidores: el aviso del loop (`ReactLoop`, que
 * anexa `formatRepeatNotice` y lo traza con `TraceScope.runtime`) y la métrica
 * `repeatedCalls` de `stratum eval` (`countRepeatedCalls`). Si cambia aquí,
 * cambian los dos.
 */
import { isJobTool } from '../jobs/types.js';
import { canonicalJson } from '../tools/canonical-json.js';
import { OBSERVATION_TOOLS } from '../tools/infra/names.js';

const callKey = (name: string, input: unknown): string =>
  `${name}:${JSON.stringify(canonicalJson(input ?? null))}`;

/** Tools que solo observan: repetirlas sin un cambio entre medias no aporta nada. */
export const OBSERVING_TOOLS: ReadonlySet<string> = new Set([
  ...OBSERVATION_TOOLS,
  'read_file',
  'glob',
  'grep',
  'list_directory',
  'web_search',
  'web_fetch',
  'recall_decisions',
  'search_conversations',
]);

/**
 * Veces que una llamada de solo lectura idéntica llega a ejecutarse en la misma
 * ventana. La siguiente no se ejecuta: su resultado ya está, tres veces, delante
 * del modelo.
 */
export const MAX_IDENTICAL_READS = 3;

/**
 * Rondas seguidas sin ejecutar nada, solo llamadas cortadas, tras las que el
 * loop deja de ofrecer tools y pide la respuesta con lo que ya hay.
 */
export const MAX_STUCK_ROUNDS = 2;

/** La ventana de un agente en un turno. */
export class RepeatTracker {
  private readonly seen = new Map<string, number>();

  /**
   * Registra una llamada ejecutada y devuelve cuántas idénticas la precedieron
   * en la ventana (0 = no es repetida). Una tool que no solo observa cierra la
   * ventana: lo de antes ya no describe el estado, salvo ella misma.
   */
  observe(name: string, input: unknown): number {
    // Las tools de jobs se repiten con los mismos argumentos por diseño: cada
    // `get_job_output(jobId)` devuelve lo que hay de nuevo.
    if (isJobTool(name)) return 0;
    const key = callKey(name, input);
    const previous = this.seen.get(key) ?? 0;
    if (!OBSERVING_TOOLS.has(name)) this.seen.clear();
    this.seen.set(key, previous + 1);
    return previous;
  }

  /**
   * Las llamadas de un lote que no deben ejecutarse, por posición. Simula el
   * lote en orden sobre una copia de la ventana, así que cinco lecturas iguales
   * en un mismo lote también se cortan. Solo lo que `reads` da por lectura:
   * repetir una pulsación, un test o un sondeo con `exec` puede ser legítimo.
   */
  excess(
    calls: readonly { name: string; input: unknown }[],
    reads: (name: string) => boolean = (name) => OBSERVING_TOOLS.has(name),
  ): Set<number> {
    const sim = new RepeatTracker();
    for (const [key, count] of this.seen) sim.seen.set(key, count);
    const cut = new Set<number>();
    calls.forEach((call, i) => {
      if (reads(call.name) && sim.count(call.name, call.input) >= MAX_IDENTICAL_READS) cut.add(i);
      else sim.observe(call.name, call.input);
    });
    return cut;
  }

  /** Cuántas idénticas hay en la ventana, sin registrar nada. */
  private count(name: string, input: unknown): number {
    return this.seen.get(callKey(name, input)) ?? 0;
  }

  /** Cierra la ventana sin registrar nada (algo ajeno al lote cambió el estado). */
  reset(): void {
    this.seen.clear();
  }
}

/** `tool_error` de una llamada cortada. Sin argumentos, como el aviso. */
export const REPEAT_CUT_ERROR =
  `This call was not run: it already ran ${MAX_IDENTICAL_READS} times with exactly the same arguments in this turn ` +
  'and nothing changed in between, so the result would be the same.';
export const REPEAT_CUT_SUGGESTION =
  'Use the output you already have. If it does not answer the question, try different arguments or ' +
  'another tool, or tell the user what you could not find.';

/** Aviso de la última petición, sin tools: el turno se cierra con una respuesta. */
export const FINAL_ANSWER_NOTICE = [
  '<repeated_tool_call>',
  'You keep repeating calls that were already answered, so tools are off for your next reply.',
  'Answer the user now with what you already know, and say plainly what you could not find out or did not do.',
  '</repeated_tool_call>',
].join('\n');

/** `warning` del turno que se cierra porque el modelo no dejó de repetirse. */
export const REPEAT_STOP_WARNING =
  'repeated_calls: the model kept repeating the same call, so the turn was stopped';

/**
 * Aviso para el modelo, anexado al final del lote. No veta nada: la llamada ya
 * se ejecutó. Solo nombres de tool, nunca sus argumentos.
 */
export function formatRepeatNotice(repeats: readonly { tool: string; count: number }[]): string {
  const lines = repeats.map(
    (r) =>
      `- \`${r.tool}\` was called with exactly the same arguments as ${
        r.count === 1 ? 'an earlier call' : `${r.count} earlier calls`
      } in this turn, and nothing that changes state ran in between.`,
  );
  return [
    '<repeated_tool_call>',
    ...lines,
    'The result is the same as before. Use the earlier output, or change the approach instead of repeating the call.',
    '</repeated_tool_call>',
  ].join('\n');
}
