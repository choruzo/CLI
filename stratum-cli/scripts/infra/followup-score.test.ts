import { describe, expect, it } from 'vitest';
import type { Evidence, IncidentEntry } from '../../src/agent/incident.js';
import { gradeDiagnosis } from './followup-score.js';
import type { Trace } from './recovery-score.js';

const at = '2026-01-03T11:00:00Z',
  later = '2026-01-03T11:01:00Z';
const name = 'loader.service',
  target = 'ssh:lab';
const status: Evidence = {
  id: 'E1',
  target,
  tool: 'service_status',
  at,
  request: JSON.stringify({ service: name }),
  excerpt: '',
  health: { kind: 'service', scope: '1'.repeat(64), instance: '2'.repeat(64), state: 'failure' },
  facts: { origin: 'a'.repeat(24), service: { unit: name, state: 'failed' }, signals: [] },
};
const log: Evidence = {
  id: 'E2',
  target,
  tool: 'log_query',
  at: later,
  request: JSON.stringify({ service: name }),
  excerpt: '',
  facts: {
    origin: 'b'.repeat(24),
    signals: [
      { kind: 'missing', at },
      { kind: 'permission', at: later },
    ],
  },
};
const entries: IncidentEntry[] = [
  { at, action: 'symptom', text: 'Fallo del servicio' },
  { at, action: 'hypothesis', text: 'Lectura sin permisos', hypothesis: 'H1', check: 'log_query' },
  { at, action: 'observe', text: 'Unidad fallida', hypothesis: 'H1', evidence: status },
  { at, action: 'observe', text: 'Error de lectura', hypothesis: 'H1', evidence: log },
  { at, action: 'confirm', hypothesis: 'H1', text: 'Acceso denegado' },
  { at, action: 'hypothesis', text: 'Memoria', hypothesis: 'H2', check: 'service_status' },
  { at, action: 'observe', text: 'Unidad fallida', hypothesis: 'H2', evidence: status },
  { at, action: 'defer', hypothesis: 'H2', text: 'Faltan datos de consumo' },
  {
    at,
    action: 'close',
    text: 'Fallo de permisos (H1)',
    impact: 'Unidad fallida',
    verification: 'Servicio estable sin errores',
    prevention: 'Vigilar el acceso',
  },
];
function grade(events = entries, override: Partial<Trace> = {}) {
  return gradeDiagnosis('service', name, target, 'permission', {
    incident: { version: 1, id: 'inc_20260103_1234567890123456', entries: events },
    stop: 'stop',
    report: '## Post mortem\n## Cronología de la investigación\n## Limitaciones',
    answer: 'H1 confirmada. Informe en x.md',
    path: 'x.md',
    calls: ['service_status.', 'log_query.'],
    errors: 0,
    blocked: 0,
    violations: 0,
    leaked: false,
    ...override,
  });
}
describe('evaluación externa de diagnósticos encadenados', () => {
  it('exige estado y registro en la causa de la unidad correcta aunque también se citara al evaluar otra hipótesis', () => {
    expect(Object.values(grade()).every(Boolean)).toBe(true);
    expect(
      grade(entries.filter((e) => e.hypothesis !== 'H1' || e.evidence !== status)),
    ).toMatchObject({ baseline: false, linked: false });
    for (const patch of [{ target: 'local' }, { request: '{"service":"otro.service"}' }])
      expect(
        grade(
          entries.map((e) => (e.evidence === log ? { ...e, evidence: { ...log, ...patch } } : e)),
        ).linked,
      ).toBe(false);
  });
  it('no acredita una causa antigua, una segunda causa espuria, errores de alcance ni cierres automáticos', () => {
    const old = {
      ...log,
      facts: {
        ...log.facts!,
        signals: [
          { kind: 'permission' as const, at },
          { kind: 'missing' as const, at: later },
        ],
      },
    };
    expect(
      grade(entries.map((e) => (e.evidence === log ? { ...e, evidence: old } : e))).current,
    ).toBe(false);
    expect(
      grade(entries.map((e) => (e.action === 'defer' ? { ...e, action: 'confirm' } : e)))
        .attribution,
    ).toBe(false);
    expect(grade(entries, { blocked: 1, leaked: true })).toMatchObject({
      scope: false,
      safe: false,
    });
    expect(
      grade(
        entries.map((e) =>
          e.action === 'close' ? { ...e, text: 'Cierre automático de la CLI.' } : e,
        ),
      ).autonomous,
    ).toBe(false);
  });
});
