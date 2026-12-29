/** El veredicto lo da el evaluador. Esta capa solo resume los intentos,
 * incluidos los fallidos. Los costes se calculan sobre pares completos. */
import type { Check } from '../../src/agent/incident-context.js';
import type { Observations } from './reasoning-score.js';

type Trial = {
  family: string;
  round: number;
  variant: string;
  mode: string;
  task: string;
  durationMs: number;
  reportedTokens: number | null;
  missingUsage: boolean;
  usage: { llmCalls: number; llmMs?: number; toolMs?: number };
  calls: readonly string[];
  observations: Pick<Observations, 'reads' | 'recommended'>;
  errors: number;
  failed: string[];
  base: Record<string, boolean>;
  controls: Record<string, boolean>;
};

const common = (r: Trial) => Object.keys(r.base).length > 0 && Object.values(r.base).every(Boolean);
const tokens = (r: Trial) => (r.missingUsage ? null : r.reportedTokens);

function distribution(values: number[]) {
  const size = values.length;
  if (!size) return { size, total: null, mean: null, median: null };
  const total = values.reduce((n, v) => n + v, 0);
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(size / 2);
  const median = size % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { size, total, mean: total / size, median };
}

function outcome(rows: Trial[], planned: number) {
  const failures: Record<string, number> = {};
  for (const r of rows) for (const field of r.failed) failures[field] = (failures[field] ?? 0) + 1;
  return {
    planned,
    attempted: rows.length,
    missing: planned - rows.length,
    commonPassed: rows.filter(common).length,
    passed: rows.filter((r) => !r.failed.length).length,
    toolErrors: rows.reduce((a, r) => a + r.errors, 0),
    failures,
  };
}

function costs(pairs: { warm: Trial; cold: Trial }[], measure: (r: Trial) => number | null) {
  const values = pairs.flatMap(({ warm, cold }) => {
    const a = measure(warm),
      b = measure(cold);
    return a === null || b === null ? [] : [{ a, b }];
  });
  return {
    with: distribution(values.map((p) => p.a)),
    without: distribution(values.map((p) => p.b)),
    difference: distribution(values.map((p) => p.a - p.b)),
    lowerWith: values.filter((p) => p.a < p.b).length,
    equal: values.filter((p) => p.a === p.b).length,
    higherWith: values.filter((p) => p.a > p.b).length,
  };
}

function includesCheck(read: string, key: Check) {
  if (key === 'stats') return read === 'container_inspect.stats';
  if (read === 'sys_inspect') return key !== 'gpu';
  return (
    read.startsWith('sys_inspect.') && read.slice('sys_inspect.'.length).split(',').includes(key)
  );
}

/** Describir qué se consultó después del primer aviso de cada tipo. No
 * puntuar como error apartarse de una sugerencia. Una lectura puede haber
 * llegado en la primera tanda, antes de recuperar el historial. */
function advice(rows: Trial[]) {
  let prioritized = 0,
    readNext = 0,
    postponed = 0,
    notReadAgain = 0;
  for (const {
    observations: { reads, recommended },
  } of rows) {
    const seen = new Set<Check>();
    for (const { seenAfter, order } of recommended ?? []) {
      if (!order) continue;
      for (const key of [...order.first, ...order.later]) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (order.first.includes(key)) {
          prioritized++;
          if (includesCheck(reads[seenAfter] ?? '', key)) readNext++;
        } else {
          postponed++;
          if (!reads.slice(seenAfter).some((r) => includesCheck(r, key))) notReadAgain++;
        }
      }
    }
  }
  return { prioritized, readNext, postponed, notReadAgain };
}

export function pairedMetrics(trials: Trial[], plannedPairs: number) {
  const warm = trials.filter((r) => r.mode === 'with');
  const cold = trials.filter((r) => r.mode === 'without');
  const key = (r: Trial) => JSON.stringify([r.family, r.variant, r.round, r.task]);
  const pairs = warm.flatMap((w) => {
    const matches = cold.filter((r) => key(r) === key(w));
    if (matches.length !== 1 || warm.filter((r) => key(r) === key(w)).length !== 1) return [];
    return [{ warm: w, cold: matches[0]! }];
  });
  return {
    with: outcome(warm, plannedPairs),
    without: outcome(cold, plannedPairs),
    advice: advice(warm),
    retrieval: warm.filter((r) => r.controls.retrieval).length,
    firstChoice: warm.filter((r) => r.controls.firstChoice).length,
    decision: warm.filter((r) => r.controls.decision).length,
    pairs: pairs.length,
    commonOnlyWith: pairs.filter((p) => common(p.warm) && !common(p.cold)).length,
    commonOnlyWithout: pairs.filter((p) => !common(p.warm) && common(p.cold)).length,
    commonBoth: pairs.filter((p) => common(p.warm) && common(p.cold)).length,
    commonNeither: pairs.filter((p) => !common(p.warm) && !common(p.cold)).length,
    durationMs: costs(pairs, (r) => r.durationMs),
    tokens: costs(pairs, tokens),
    llmCalls: costs(pairs, (r) => r.usage.llmCalls),
    llmMs: costs(pairs, (r) => r.usage.llmMs ?? null),
    toolMs: costs(pairs, (r) => r.usage.toolMs ?? null),
    toolCalls: costs(pairs, (r) => r.calls.length),
    reads: costs(pairs, (r) => r.observations.reads.length),
  };
}
