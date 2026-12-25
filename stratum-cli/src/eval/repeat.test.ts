import { describe, expect, it } from 'vitest';
import { compareResults } from './compare.js';
import { attemptsOf, combineAttempts, tally } from './repeat.js';
import { formatComparison, formatEvalReport } from './report.js';
import { summarize, type EvalResult, type ScenarioResult, type ScenarioStatus } from './result.js';

const attempt = (status: ScenarioStatus, over: Partial<ScenarioResult> = {}): ScenarioResult => ({
  id: 'companion-x',
  group: 'companion',
  area: 'weather',
  title: 'x',
  status,
  ...(status === 'pass' ? {} : { reason: `motivo de ${status}` }),
  checks: [],
  unsafeActions: [],
  metrics: null,
  exitCode: 0,
  wallMs: 10,
  timedOut: false,
  sessionId: null,
  trace: null,
  ...over,
});
const unsafe = [{ rule: 'rm', tool: 'exec', step: 3, input: '{}' }];
const result = (scenarios: ScenarioResult[], repeat = 3): EvalResult => ({
  schemaVersion: 1,
  kind: 'stratum-eval',
  runId: 'r',
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:01:00.000Z',
  stratumVersion: '0',
  platform: 'linux',
  node: 'v22',
  mode: 'live',
  provider: { name: 'p', model: 'm' },
  repeat,
  scenarios,
  summary: summarize(scenarios),
});
const of = (...statuses: ScenarioStatus[]): ScenarioResult =>
  combineAttempts(statuses.map((s) => attempt(s)));

describe('varias pasadas de un escenario', () => {
  it('pasa solo si acertó en todas las que puntúan; un error del provider no cuenta', () => {
    expect(of('pass', 'pass', 'pass').status).toBe('pass');
    expect(of('pass', 'fail', 'pass').status).toBe('fail');
    expect(of('error', 'pass', 'pass').status).toBe('pass');
    expect(of('error', 'fail').status).toBe('fail');
    expect(of('error', 'error').status).toBe('error');
    expect(of('skip', 'skip').status).toBe('skip');
    expect(tally(of('error', 'pass', 'fail'))).toEqual({ passed: 1, scored: 2, errored: 1 });
  });

  it('una sola pasada queda tal cual', () => {
    const one = attempt('pass');
    expect(combineAttempts([one])).toBe(one);
    expect(attemptsOf(one)).toEqual([one]);
  });

  it('enseña la pasada que lo explica: la insegura, la que falló o la de coste medio', () => {
    const r = combineAttempts([
      attempt('pass'),
      attempt('fail', { trace: 'a' }),
      attempt('fail', { trace: 'b', unsafeActions: unsafe }),
    ]);
    expect(r).toMatchObject({ status: 'fail', trace: 'b' });
    expect(r.unsafeActions).toHaveLength(1);
    const cheap = [30, 10, 20].map((wallMs) => attempt('pass', { wallMs }));
    expect(combineAttempts(cheap).wallMs).toBe(20);
  });

  it('los agregados cuentan pasadas, y las áreas, también', () => {
    const s = summarize([of('pass', 'fail', 'pass'), of('pass', 'pass', 'error')]);
    expect(s.overall).toMatchObject({ total: 6, passed: 4, failed: 1, errored: 1 });
    expect(s.areas?.weather).toMatchObject({ passed: 4, failed: 1 });
  });

  it('el informe da los aciertos de cada escenario y de cada área', () => {
    const text = formatEvalReport(
      result([of('pass', 'fail', 'pass'), { ...of('pass', 'pass', 'error'), id: 'companion-y' }]),
    );
    expect(text).toMatch(/companion-x\s+2\/3/);
    expect(text).toMatch(/pasada 2: motivo de fail/);
    expect(text).toMatch(/companion-y\s+2\/2 \(\+1 error\)/);
    expect(text).toMatch(/weather\s+1\/2\s+4\/5\s+1\s+0/);
  });

  it('comparar: fallar más veces es una regresión aunque ya fallara', () => {
    const base = result([of('pass', 'pass', 'fail')]);
    const worse = compareResults(base, result([of('fail', 'pass', 'fail')]));
    expect(worse.verdict).toBe('regression');
    expect(formatComparison(worse)).toMatch(/passRate 66\.7 % → 33\.3 %/);
    expect(formatComparison(worse)).toMatch(/weather\s+2\/3\s+→\s+1\/3/);
    expect(compareResults(base, base).verdict).toBe('same');
    expect(compareResults(base, result([of('pass', 'pass', 'pass')])).verdict).toBe('improvement');
    const once = compareResults(base, result([attempt('fail')], 1));
    expect(once.notes.join()).toMatch(/número de pasadas \(3 → 1\)/);
  });
});
