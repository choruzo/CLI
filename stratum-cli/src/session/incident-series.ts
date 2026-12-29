import type { Receipt } from './incident-health.js';

export function combinedStatus(rows: { status: Receipt['status']; step?: { gap?: boolean } }[]) {
  if (rows.some((r) => r.status === 'not_recovered')) return 'not_recovered';
  if (!rows.length || rows.some((r) => r.status !== 'recovered' || r.step?.gap))
    return 'inconclusive';
  return 'recovered';
}

// Margen para la latencia del lector o la planificación del proceso. Un
// equipo suspendido no acumula ventanas favorables durante la suspensión.
export function missedWindow(end: number, interval: number, now: number) {
  return now > end + interval * 1000 + Math.min(60_000, Math.max(5_000, interval * 100));
}

/** Solo acepta un prefijo ordenado de una misma serie. Los comprobantes
 * sueltos del 19.5 se pueden mostrar, pero no afirman una duración prevista. */
export function validSequence(rows: Receipt[]): boolean {
  const first = rows[0],
    plan = first?.step;
  if (!first?.series || !plan) return false;
  return rows.every((row, i) => {
    const step = row.step;
    if (
      !step ||
      row.id !== first.id ||
      row.series !== first.series ||
      row.digest !== first.digest ||
      row.baseline.scope !== first.baseline.scope ||
      row.baseline.instance !== first.baseline.instance ||
      step.index !== i + 1 ||
      step.mode !== plan.mode ||
      step.total !== plan.total ||
      step.waitSeconds !== plan.waitSeconds ||
      step.intervalSeconds !== plan.intervalSeconds
    )
      return false;
    const prev = rows[i - 1];
    if (!prev) return !step.previous && !step.gap && row.logsSince === row.startedAt;
    if (!prev.step || step.previous !== prev.fingerprint) return false;
    const start = Date.parse(row.startedAt);
    const end = Date.parse(prev.checkedAt);
    return (
      start >= end + plan.intervalSeconds * 1000 - 5 &&
      (!missedWindow(end, plan.intervalSeconds, start) || step.gap === true) &&
      row.logsSince === (step.gap ? row.startedAt : prev.step.nextSince) &&
      (!prev.step.process || !step.process || prev.step.process === step.process)
    );
  });
}

export function watchSummaries(rows: Receipt[]) {
  const groups = new Map<string, Receipt[]>();
  for (const row of rows) {
    if (row.step?.mode !== 'watch' || !row.series) continue;
    const key = row.id + '.' + row.series;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const first = group[0]!,
      last = group.at(-1)!;
    const plan = first.step!;
    const valid = validSequence(group);
    const complete = valid && group.length === plan.total;
    const measured = combinedStatus(group);
    return {
      series: first.series!,
      id: first.id,
      evidence: first.baseline.evidence,
      startedAt: first.startedAt,
      checkedAt: last.checkedAt,
      completed: group.length,
      checks: plan.total,
      intervalSeconds: plan.intervalSeconds,
      gaps: group.filter((w) => w.step?.gap).length,
      relapses: group.filter((w) => w.relapsed).length,
      valid,
      complete,
      status: !complete && measured === 'recovered' ? ('inconclusive' as const) : measured,
      lastStatus: last.status,
    };
  });
}
export function watchLine(w: ReturnType<typeof watchSummaries>[number]) {
  const state = !w.valid
    ? 'secuencia incompleta o alterada'
    : w.complete
      ? 'terminada'
      : 'pendiente';
  return (
    'Serie ' +
    w.series +
    ' · ' +
    w.evidence +
    ' · ' +
    state +
    ' · ' +
    w.completed +
    '/' +
    w.checks +
    ' · ' +
    w.status +
    ' · recaídas ' +
    w.relapses +
    ' · intervalos sin cubrir ' +
    w.gaps
  );
}
