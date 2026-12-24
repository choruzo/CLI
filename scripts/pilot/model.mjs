/**
 * El modelo del laboratorio: el mock de la TUI con una cola de respuestas que se
 * llena desde fuera (`pilot reply`). Con la cola vacía contesta el guion por
 * defecto del mock (`stratum-cli/scripts/tui/mock-llm.mjs`) o el de `--script`.
 */
import {
  defaultScript,
  httpError,
  reasoning,
  startMockLlm,
  text,
  toolCall,
  usage,
} from '../../stratum-cli/scripts/tui/mock-llm.mjs';

const KNOWN = new Set(['text', 'reasoning', 'tool', 'args', 'error', 'message', 'delay', 'usage']);

/**
 * Una respuesta escrita a mano → pasos del mock. Un texto suelto es la respuesta;
 * un objeto, `{ reasoning?, text?, tool?, args?, delay?, usage? }` o
 * `{ error: 500, message? }`.
 */
export function replySteps(reply) {
  if (typeof reply === 'string') return text(reply);
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
    throw new Error('una respuesta es un texto o un objeto');
  }
  const unknown = Object.keys(reply).filter((k) => !KNOWN.has(k));
  if (unknown.length > 0) {
    throw new Error(`campos desconocidos en la respuesta: ${unknown.join(', ')} (valen ${[...KNOWN].join(', ')})`);
  }
  if (reply.error) return httpError(reply.error, reply.message ?? 'error de prueba');
  const steps = [
    ...(reply.reasoning ? reasoning(reply.reasoning, reply.delay) : []),
    ...(reply.text ? text(reply.text, reply.delay) : []),
    ...(reply.tool ? toolCall(reply.tool, reply.args ?? {}) : []),
    ...(reply.usage ? usage(...reply.usage) : []),
  ];
  if (steps.length === 0) throw new Error('la respuesta no dice nada: falta text, tool o error');
  return steps;
}

/** `pilot reply <arg>`: JSON si lo parece; si no, el texto tal cual. */
export function parseReply(arg) {
  return /^\s*[{[]/.test(arg) ? JSON.parse(arg) : arg;
}

export async function startModel(script = defaultScript) {
  const queue = [];
  const server = await startMockLlm((request) => {
    // Solo el agente gasta la cola: las llamadas auxiliares (memoria, resumen)
    // van sin tools y se llevarían una respuesta que no es para ellas.
    if (queue.length > 0 && request.body.tools?.length > 0) return queue.shift();
    return script(request);
  });
  return {
    ...server,
    queued: () => queue.length,
    enqueue(replies) {
      // Se convierten todas antes de encolar: o entran todas o ninguna.
      queue.push(...replies.map(replySteps));
    },
  };
}

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((p) => p.text ?? `[${p.type}]`).join('')
      : '';
const cut = (value, max) => (value.length > max ? `${value.slice(0, max)}… (+${value.length - max})` : value);

/** Lo que recibió el modelo, legible: quién dice qué y qué tools se le ofrecen. */
export function describeRequest(body, index, max = 400) {
  const lines = [`── petición ${index} · ${body.model} · tools: ${(body.tools ?? []).map((t) => t.function?.name).join(', ') || 'ninguna'}`];
  for (const m of body.messages ?? []) {
    const calls = (m.tool_calls ?? []).map((c) => `→ ${c.function?.name}(${c.function?.arguments})`);
    lines.push(`${m.role}: ${cut([textOf(m.content), ...calls].filter(Boolean).join(' '), max)}`);
  }
  return lines.join('\n');
}
