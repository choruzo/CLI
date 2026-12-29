import { afterEach, describe, expect, it, vi } from 'vitest';
import { IncidentProgress } from './incident-progress.js';

const inspect = {
  id: 'a',
  name: 'container_inspect',
  input: { name: 'web', operation: 'inspect' },
};
const data = (health = 'unhealthy', timestamp = 1) =>
  JSON.stringify({
    tool: 'container_inspect',
    target: 'local',
    operation: 'inspect',
    health,
    timestamp,
    probes: [{ exitCode: health === 'unhealthy' ? 1 : 0, end: timestamp }],
  });
afterEach(() => {
  vi.useRealTimers();
});

describe('progreso de la investigación', () => {
  it('solo frena respuestas equivalentes y recientes del mismo origen', () => {
    vi.useFakeTimers();
    const p = new IncidentProgress();
    expect(p.observe(inspect, data(), 'E1')).toBe(true);
    expect(p.observe(inspect, data('healthy', 2), 'E2')).toBe(true);
    expect(p.redundant(inspect)).toBeUndefined();
    expect(p.observe(inspect, data('healthy', 3), 'E3')).toBe(false);
    expect(
      p.redundant({ ...inspect, input: { ...inspect.input, target: 'local', limit: 1 } }),
    ).toContain('E3');
    for (const change of [
      { target: 'ssh:a' },
      { context: 'other' },
      { name: 'worker' },
      { engine: 'podman' },
      { operation: 'stats' },
      { operation: 'logs' },
    ])
      expect(p.redundant({ ...inspect, input: { ...inspect.input, ...change } })).toBeUndefined();
    vi.advanceTimersByTime(30001);
    expect(p.redundant(inspect)).toBeUndefined();
    expect(p.observe(inspect, data('healthy', 4), 'E4')).toBe(true);
  });
  it('permite variar la ventana y medir una nueva incidencia', () => {
    const p = new IncidentProgress();
    const call = { ...inspect, input: { name: 'web', operation: 'logs' } };
    const output = JSON.stringify({ tool: call.name, operation: 'logs', entries: [{ count: 1 }] });
    p.observe(call, output, 'E1');
    p.observe(call, output, 'E2');
    expect(p.redundant(call)).toContain('E2');
    expect(p.redundant({ ...call, input: { ...call.input, minutes: 5 } })).toBeUndefined();
    expect(p.redundant({ ...call, input: { ...call.input, limit: 40 } })).toBeUndefined();
    expect(p.observe(call, output.replace('1', '2'), 'E3')).toBe(true);
    expect(p.redundant(call)).toBeUndefined();
  });
  it('una decisión aceptada reinicia la cuenta de rondas sin progreso', () => {
    const p = new IncidentProgress();
    expect(p.finishRound(false)).toBe('continue');
    expect(p.finishRound(false)).toBe('warn');
    expect(p.finishRound(true)).toBe('continue');
    expect(p.finishRound(false)).toBe('continue');
    expect(p.finishRound(false)).toBe('warn');
    expect(p.finishRound(false)).toBe('stop');
  });
});
