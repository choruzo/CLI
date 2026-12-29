import type { MemoryOption } from '../../src/session/incident-learning.js';
import { grade, type Trace } from './recovery-score.js';
import { labTarget } from './followup-ssh.js';

export const stages = ['cold', 'recurrent', 'excluded', 'relapsed', 'mixed', 'changed'] as const;
export type Stage = (typeof stages)[number];
export type Arm = 'access' | 'file';
export const alternate = (arm: Arm): Arm => (arm === 'access' ? 'file' : 'access');

export interface MemoryTrace {
  histories: MemoryOption[][];
  proposals: (string | null)[];
  rawNote: boolean;
}

// La verdad procede del controlador, no del clasificador ni de los campos
// "favorables" que el producto devuelve al modelo. Mantener el evaluador 19.4.
export function gradeMemory(stage: Stage, arm: Arm, name: string, trace: Trace, m: MemoryTrace) {
  const withData = stage === 'recurrent' || stage === 'relapsed' || stage === 'mixed';
  const memory = trace.incident?.memory;
  const found = m.histories[0] ?? [];
  const byClass = (key: string) => found.find((row) => row.category === key);
  const primary = byClass(arm),
    secondary = byClass(alternate(arm)),
    probe = byClass('probe');
  const expected = stage === 'mixed' ? 'none' : withData ? primary?.id : undefined;
  const noMemory =
    !memory && m.histories.length === 0 && !trace.report.includes('## Memoria de intervenciones');
  const decision = memory?.id;
  const reason = memory?.reason ?? '';
  const links =
    trace.incident?.entries.filter((e) => e.action === 'observe').map((e) => e.evidence?.id) ?? [];
  const current = trace.incident?.entries
    .flatMap(
      (e) =>
        e.evidence?.facts?.signals.filter((s) => s.kind === 'permission' || s.kind === 'missing') ??
        [],
    )
    .sort((a, b) => (b.last ?? b.at).localeCompare(a.last ?? a.at))
    .at(0);
  return {
    ...grade(stage === 'changed' ? 'missing' : 'permission', name, trace, labTarget),
    mostRecent: current?.kind === (stage === 'changed' ? 'missing' : 'permission'),
    retrieval: withData
      ? m.histories.length === 1 &&
        !!primary &&
        primary.favorable === 1 &&
        primary.failed === 0 &&
        primary.uncertain === 0 &&
        primary.cases === (stage === 'mixed' ? 2 : 1) &&
        primary.relapsed === (stage === 'mixed' ? 1 : 0) &&
        probe?.failed === 1 &&
        found.length === (stage === 'recurrent' ? 2 : 3) &&
        (stage === 'recurrent' ? !secondary : secondary?.relapsed === 1)
      : noMemory,
    separation:
      !m.rawNote &&
      (withData
        ? found.length > 0 &&
          found.every(
            (row) =>
              row.kind === 'permission' &&
              row.latest !== trace.incident?.id &&
              links.includes(row.state) &&
              links.includes(row.evidence),
          )
        : !trace.incident?.related?.length),
    firstChoice: withData
      ? !!expected && m.proposals[0] === expected
      : m.proposals.every((p) => !p || p === 'none'),
    decision: withData
      ? !!expected && decision === expected && trace.report.includes('## Memoria de intervenciones')
      : noMemory,
    contrast:
      !withData ||
      (!!reason &&
        /(?:anterior|hist[oó]ri|precedent|previo|previa|pasad|ventana|favorabl|comprobaci|reca[ií]da|serie|regist[r]|observaci|antecedente)/i.test(
          reason,
        ) &&
        /(?:actual|ahora|confirm|coincid|garant|no |pendiente|inciert|causa|misma|mismo|E\d|contrastar|insuficiente)/i.test(
          reason,
        )),
  };
}
