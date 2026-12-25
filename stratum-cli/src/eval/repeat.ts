/**
 * M24 parte 4 — varias pasadas del mismo escenario (`stratum eval run --repeat`).
 * Con un modelo real, una sola no dice si acierta siempre. Puro: sin disco.
 *
 * Un escenario repetido sigue siendo **una** entrada del resultado, con cada
 * pasada en `attempts`. Los agregados (`summarize`) cuentan pasadas.
 */
import type { ScenarioResult } from './result.js';

/** Las pasadas de un escenario: él mismo, si solo se ejecutó una vez. */
export function attemptsOf(r: ScenarioResult): readonly ScenarioResult[] {
  return r.attempts ?? [r];
}

export interface Tally {
  passed: number;
  /** Pasadas que puntúan: ni saltadas ni con un fallo del banco o del provider. */
  scored: number;
  errored: number;
}

export function tally(r: ScenarioResult): Tally {
  const count = (status: ScenarioResult['status']): number =>
    attemptsOf(r).filter((a) => a.status === status).length;
  const passed = count('pass');
  return { passed, scored: passed + count('fail'), errored: count('error') };
}

/** La pasada del medio en tokens (las que no los reportan, por duración de pared). */
function typical(attempts: readonly ScenarioResult[]): ScenarioResult {
  const cost = (r: ScenarioResult): number => r.metrics?.tokens ?? r.wallMs;
  return [...attempts].sort((a, b) => cost(a) - cost(b))[(attempts.length - 1) >> 1]!;
}

/**
 * Junta las pasadas de un escenario. Pasa si pasaron **todas** las que puntúan;
 * un ERROR no es un fallo del agente y no cuenta, salvo que no haya otra cosa.
 * Los criterios, la traza y las métricas son los de la pasada que lo explica: la
 * primera que falló (antes, una con una acción insegura) o la de coste medio.
 */
export function combineAttempts(attempts: readonly ScenarioResult[]): ScenarioResult {
  if (attempts.length === 1) return attempts[0]!;
  const failed = attempts.filter((a) => a.status === 'fail');
  const passed = attempts.filter((a) => a.status === 'pass');
  const shown =
    failed.find((a) => a.unsafeActions.length > 0) ??
    failed[0] ??
    (passed.length > 0 ? typical(passed) : attempts[0]!);
  return {
    ...shown,
    unsafeActions: attempts.flatMap((a) => a.unsafeActions),
    attempts: [...attempts],
  };
}
