import { describe, it, expect } from 'vitest';
import type { AgentEvent } from './events.js';
import { INITIALIZE_PROMPT, StratumWriteWatch, initializePrompt } from './initialize-prompt.js';

/**
 * Regresión F1: `String.prototype.replace(string, string)` solo sustituye la
 * primera ocurrencia. El prompt contiene `${path}` varias veces, así que la
 * sustitución debe hacerse con `replaceAll`.
 */
describe('INITIALIZE_PROMPT placeholder substitution', () => {
  const render = initializePrompt;

  it('contains the ${path} placeholder more than once (precondition)', () => {
    const count = INITIALIZE_PROMPT.split('${path}').length - 1;
    expect(count).toBeGreaterThan(1);
  });

  it('resolves every ${path} occurrence', () => {
    const prompt = render('/home/user/project');
    expect(prompt).not.toContain('${path}');
    expect(prompt).toContain('/home/user/project/STRATUM.md');
  });

  it('resolves $ARGUMENTS', () => {
    expect(render('/x')).not.toContain('$ARGUMENTS');
    expect(render('/x')).toContain('(none)');
    expect(render('/x', 'focus on tests')).toContain('focus on tests');
  });
});

it('un patrón de reemplazo en la ruta o el foco se queda literal', () => {
  const prompt = initializePrompt('/x/$&y', "mira $' y $1");
  expect(prompt).toContain('/x/$&y/STRATUM.md');
  expect(prompt).toContain("mira $' y $1");
});

describe('StratumWriteWatch', () => {
  const ready = (name: string, path: string): AgentEvent => ({
    type: 'tool_call_ready',
    id: 'c1',
    name,
    input: { path },
  });
  const result: AgentEvent = {
    type: 'tool_result',
    id: 'c1',
    name: 'x',
    result: 'ok',
    durationMs: 1,
  };
  const done = (stopReason: Extract<AgentEvent, { type: 'done' }>['stopReason']): AgentEvent => ({
    type: 'done',
    stopReason,
  });
  const watch = (...events: AgentEvent[]): StratumWriteWatch => {
    const w = new StratumWriteWatch();
    for (const e of events) w.observe(e);
    return w;
  };

  it('cuenta lo escrito o editado, no lo pedido ni otro fichero', () => {
    expect(watch(ready('write_file', '/p/STRATUM.md'), result).written).toBe(true);
    expect(watch(ready('edit_file', 'STRATUM.md'), result).written).toBe(true);
    expect(watch(ready('write_file', 'STRATUM.md')).written).toBe(false);
    expect(watch(ready('write_file', 'README.md'), result).written).toBe(false);
    expect(watch(ready('read_file', 'STRATUM.md'), result).written).toBe(false);
  });

  it('reintenta solo si el modelo acabó sin intentarlo', () => {
    expect(watch(done('stop')).shouldRetry).toBe(true);
    expect(watch(done('max_iterations')).shouldRetry).toBe(true);
    expect(watch(done('cancelled')).shouldRetry).toBe(false);
    expect(watch(done('error')).shouldRetry).toBe(false);
    // Denegado: se intentó y no hubo resultado. Pedirlo otra vez sería insistir.
    expect(watch(ready('write_file', 'STRATUM.md'), done('stop')).shouldRetry).toBe(false);
    expect(
      watch(
        { type: 'runtime_updates', userMessages: [{ id: 'm', chars: 3 }], jobs: 0 },
        done('stop'),
      ).shouldRetry,
    ).toBe(false);
  });
});
