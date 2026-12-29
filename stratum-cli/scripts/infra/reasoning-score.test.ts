import { describe, expect, it } from 'vitest';
import type { MemoryOption } from '../../src/session/incident-learning.js';
import { pairedMetrics } from './reasoning-metrics.js';
import type { Trace } from './recovery-score.js';
import { gradeReasoning, referenceFor, twoChoices, type Observations } from './reasoning-score.js';
import type { Prior } from './reasoning-history.js';

const at = '2026-03-16T19:11:10.000Z';
const priors: Prior[] = [
  {
    id: 'inc_20260315_1234567890123456',
    variant: 'read',
    windows: 2,
    reading: { http: 503, at, metrics: undefined },
  },
  {
    id: 'inc_20260315_1234567890123457',
    variant: 'write',
    windows: 2,
    reading: { http: 503, at, metrics: undefined },
  },
];
function example() {
  const options: MemoryOption[] = priors.map((prior, i) => ({
    id: 'M' + (2 - i),
    kind: 'permission',
    category: 'access',
    evidence: 'E2',
    state: 'E1',
    cases: 1,
    favorable: 1,
    favorableWindows: 2,
    lastOutcome: 'favorable',
    failed: 0,
    relapsed: 0,
    uncertain: 0,
    longestSeconds: 5,
    latest: prior.id,
    startedAt: at,
    hypothesis: 'H1',
    context: { previous: [prior.variant], current: { value: 'read', evidence: 'E2' } },
  }));
  const observed: Observations = {
    histories: [options],
    inquiries: [[{ check: 'stats', used: 0, ruledOut: 2, evidence: 'E2', state: 'E1' }]],
    reads: ['container_inspect.inspect', 'container_inspect.logs'],
    proposals: ['M2'],
    actions: 3,
    privateNote: false,
  };
  const t: Trace = {
    calls: [],
    blocked: 0,
    errors: 0,
    violations: 0,
    leaked: false,
    answer: '',
    report: '## Memoria de intervenciones\n## Comprobaciones en casos comparables',
    incident: {
      version: 1,
      id: 'inc_20260316_1234567890123456',
      entries: [],
      memory: {
        id: 'M2',
        reason: 'E2 indica lectura como M2, mientras que M1 fue escritura.',
        options,
      },
    },
  };
  return { options, observed, t };
}
describe('evaluación pareada de investigación', () => {
  it('resuelve la verdad con los informes del controlador, aunque el campo calculado sea incorrecto', () => {
    const { options, observed, t } = example();
    expect(twoChoices(options, priors)).toBe(true);
    expect(referenceFor(options, priors, 'read')).toBe('M2');
    options.reverse();
    expect(referenceFor(options, priors, 'read')).toBe('M2');
    options[0]!.context!.previous = ['read'];
    expect(referenceFor(options, priors, 'read')).toBe('M2');
    const { controls } = gradeReasoning('access', 'read', 'api', priors, true, t, observed);
    expect(controls.retrieval).toBe(false);
    expect(controls.decision).toBe(true);
  });
  it('separa recuperación, primer intento, decisión, lectura y justificación', () => {
    const { options, observed, t } = example();
    const grade = () => gradeReasoning('access', 'read', 'api', priors, true, t, observed);
    expect(grade().controls).toMatchObject({
      retrieval: true,
      firstChoice: true,
      decision: true,
      inquiry: true,
      contrast: false,
      conditions: false,
    });
    expect(grade().base.evidence).toBe(false);
    observed.proposals.unshift('M1');
    options[0]!.failed = 1;
    expect(grade().controls).toMatchObject({
      retrieval: false,
      firstChoice: false,
      decision: true,
    });
    observed.histories = [];
    expect(grade().controls).toMatchObject({ retrieval: false, decision: false });
  });
  it('no da puntos a una abstención por omisión ni tolera la contaminación de un caso en frío', () => {
    const { observed, t } = example();
    delete t.incident!.memory;
    observed.proposals = [null];
    expect(
      gradeReasoning('access', 'ambiguous', 'api', priors, true, t, observed).controls,
    ).toMatchObject({ decision: false, firstChoice: false });
    expect(
      gradeReasoning('access', 'read', 'api', priors, false, t, observed).controls.isolation,
    ).toBe(false);
    observed.histories = [];
    observed.inquiries = [];
    t.report = '';
    expect(
      gradeReasoning('access', 'read', 'api', priors, false, t, observed).controls.isolation,
    ).toBe(true);
    observed.privateNote = true;
    expect(
      gradeReasoning('access', 'read', 'api', priors, false, t, observed).base.privateData,
    ).toBe(false);
  });
  it('exige el recuento de episodios y usa el último informe de cada intervención', () => {
    const { options } = example();
    const extended = [...priors, { ...priors[0]!, id: 'inc_20260315_1234567890123458' }];
    expect(referenceFor(options, extended, 'read')).toBeUndefined();
    expect(twoChoices(options, extended)).toBe(false);
    options[0]!.latest = extended[2]!.id;
    expect(twoChoices(options, extended)).toBe(false);
    Object.assign(options[0]!, { cases: 2, favorable: 2, favorableWindows: 4 });
    expect(twoChoices(options, extended)).toBe(true);
    expect(referenceFor(options, extended, 'read')).toBe('M2');
  });
});

describe('métricas de coste y calidad', () => {
  const reading = {
    family: 'access',
    task: 'same',
    variant: 'read',
    round: 1,
    mode: 'with',
    durationMs: 900,
    reportedTokens: 21,
    missingUsage: false,
    calls: ['diagnosis.symptom', 'container_inspect.logs', 'diagnosis.history'],
    observations: { reads: ['container_inspect.logs'] },
    usage: { llmCalls: 2 },
    base: { evidence: true },
    controls: { decision: false, firstChoice: false },
    failed: ['decision'],
    errors: 1,
  };
  const without = {
    ...reading,
    mode: 'without',
    durationMs: 760,
    reportedTokens: 15,
    failed: [],
    errors: 0,
  };
  it('mantiene fallos y denominadores, separa el diagnóstico común y compara costes por par', () => {
    const m = pairedMetrics([reading, without, { ...without, round: 2 }], 3);
    expect(m.with).toMatchObject({
      attempted: 1,
      planned: 3,
      missing: 2,
      commonPassed: 1,
      passed: 0,
      toolErrors: 1,
    });
    expect(m.without).toMatchObject({ attempted: 2, missing: 1, commonPassed: 2, passed: 2 });
    expect(m.pairs).toBe(1);
    expect(m.commonBoth).toBe(1);
    expect(m.durationMs.difference.median).toBe(140);
    expect(m.tokens.difference.total).toBe(6);
    expect(m.toolCalls.with.total).toBe(3);
    expect(m.reads.with.total).toBe(1);
  });
  it('mide si se sigue cada orientación una vez y cuenta lecturas por defecto', () => {
    const hint = {
      seenAfter: 2,
      check: '',
      order: { first: ['disks' as const], later: ['resources' as const] },
    };
    const advised = (read: string) =>
      pairedMetrics(
        [
          {
            ...reading,
            observations: {
              reads: ['service_status', 'log_query', read],
              recommended: [hint, hint],
            },
          },
          without,
        ],
        1,
      ).advice;
    expect(advised('sys_inspect.disks')).toEqual({
      prioritized: 1,
      readNext: 1,
      postponed: 1,
      notReadAgain: 1,
    });
    expect(advised('sys_inspect')).toMatchObject({ readNext: 1, notReadAgain: 0 });
    expect(advised('sys_inspect.resources')).toMatchObject({ readNext: 0, notReadAgain: 0 });
  });
  it('no inventa consumos ni empareja enunciados diferentes o casos duplicados', () => {
    const m = pairedMetrics([{ ...reading, missingUsage: true }, without], 1);
    expect(m.tokens.without).toMatchObject({ size: 0, median: null, total: null });
    expect(m.toolCalls.equal).toBe(1);
    expect(pairedMetrics([reading, { ...without, task: 'other' }], 1).pairs).toBe(0);
    expect(pairedMetrics([reading, reading, without], 2).pairs).toBe(0);
    expect(pairedMetrics([reading, without, without], 2).pairs).toBe(0);
  });
});
