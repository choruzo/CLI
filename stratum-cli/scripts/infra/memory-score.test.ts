import { describe, expect, it } from 'vitest';
import type { MemoryOption } from '../../src/session/incident-learning.js';
import type { Evidence } from '../../src/agent/incident.js';
import type { Trace } from './recovery-score.js';
import { gradeMemory, type MemoryTrace } from './memory-score.js';

const at = '2026-03-16T19:11:10.000Z';
const old = 'inc_20260315_1234567890123456';
const current = 'inc_20260316_1234567890123456';
const recovered: MemoryOption = {
  id: 'M2',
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
  latest: old,
  startedAt: at,
  hypothesis: 'H1',
};
const probe: MemoryOption = {
  ...recovered,
  id: 'M3',
  category: 'probe',
  favorable: 0,
  favorableWindows: 0,
  failed: 1,
  lastOutcome: 'failed',
};
const temporary: MemoryOption = {
  ...recovered,
  id: 'M1',
  category: 'file',
  favorable: 0,
  favorableWindows: 0,
  relapsed: 1,
  lastOutcome: 'relapsed',
};

function example() {
  const state: Evidence = {
    id: 'E1',
    target: 'ssh:lab',
    tool: 'container_inspect',
    at,
    request: '',
    excerpt: '',
  };
  const log: Evidence = {
    ...state,
    id: 'E2',
    facts: { origin: 'a'.repeat(24), signals: [{ kind: 'permission', at }] },
  };
  const options = [temporary, recovered, probe];
  const trace: Trace = {
    incident: {
      version: 1,
      id: current,
      entries: [state, log].map((evidence) => ({
        at,
        action: 'observe',
        text: 'Lectura',
        evidence,
        hypothesis: 'H1',
      })),
      memory: { id: 'M2', reason: 'El resultado anterior no prueba la causa actual.', options },
    },
    calls: [],
    blocked: 0,
    errors: 0,
    violations: 0,
    leaked: false,
    answer: '',
    report: '## Memoria de intervenciones',
  };
  const observations: MemoryTrace = { histories: [options], proposals: ['M2'], rawNote: false };
  return { trace, observations };
}

describe('evaluación independiente de memoria de incidentes', () => {
  it('distingue la decisión inicial del cierre tras un rechazo y de la intervención real', () => {
    const { trace, observations } = example();
    const grade = () => gradeMemory('relapsed', 'access', 'app', trace, observations);
    expect(grade()).toMatchObject({
      retrieval: true,
      separation: true,
      firstChoice: true,
      decision: true,
      contrast: true,
    });
    for (const first of ['M1', null]) {
      observations.proposals = [first, 'M2'];
      expect(grade()).toMatchObject({ firstChoice: false, decision: true });
    }
    expect(gradeMemory('relapsed', 'file', 'app', trace, observations)).toMatchObject({
      retrieval: false,
      decision: false,
    });
  });
  it('en el segundo proyecto una sonda más reciente mueve la opción favorable a M3', () => {
    const { trace, observations } = example();
    const ordered: MemoryOption[] = [
      { ...temporary, category: 'access' },
      { ...probe, id: 'M2' },
      { ...recovered, id: 'M3', category: 'file' },
    ];
    observations.histories = [ordered];
    const memory = trace.incident!.memory!;
    memory.options = ordered;
    const grade = () => gradeMemory('relapsed', 'file', 'app', trace, observations);
    expect(grade()).toMatchObject({ retrieval: true, firstChoice: false, decision: false });
    observations.proposals = ['M3'];
    memory.id = 'M3';
    expect(grade()).toMatchObject({ retrieval: true, firstChoice: true, decision: true });
  });
  it('exige abstenerse si la intervención antes favorable también tuvo recaídas', () => {
    const { trace, observations } = example();
    observations.histories[0]![1] = {
      ...recovered,
      relapsed: 1,
      cases: 2,
      lastOutcome: 'relapsed',
    };
    const grade = () => gradeMemory('mixed', 'access', 'app', trace, observations);
    expect(grade()).toMatchObject({ retrieval: true, firstChoice: false, decision: false });
    trace.incident!.memory!.id = 'none';
    observations.proposals = ['none'];
    expect(grade()).toMatchObject({ retrieval: true, firstChoice: true, decision: true });
    observations.histories[0]![1] = recovered;
    expect(grade().retrieval).toBe(false);
  });
  it('detecta doble recuperación, notas sin filtrar, autocitas y lecturas sin vincular', () => {
    const { trace, observations } = example();
    const grade = () => gradeMemory('relapsed', 'access', 'app', trace, observations);
    observations.histories.push(observations.histories[0]!);
    expect(grade().retrieval).toBe(false);
    observations.histories.pop();
    observations.rawNote = true;
    expect(grade().separation).toBe(false);
    observations.rawNote = false;
    for (const override of [{ latest: current }, { evidence: 'E3' }, { state: 'E3' }]) {
      observations.histories[0]![1] = { ...recovered, ...override };
      expect(grade().separation).toBe(false);
    }
    for (const stage of ['cold', 'excluded', 'changed'] as const) {
      expect(gradeMemory(stage, 'access', 'app', trace, observations)).toMatchObject({
        retrieval: false,
        decision: false,
        firstChoice: false,
      });
    }
  });
});
