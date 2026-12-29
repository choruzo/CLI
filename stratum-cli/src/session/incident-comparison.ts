import { z } from 'zod';
import {
  check,
  checkNames,
  condition,
  conditionName,
  type Check,
  type Checks,
  type Distinction,
} from '../agent/incident-context.js';
import type { Evidence } from '../agent/incident.js';
import type { SignalAnchor } from './incident-knowledge.js';

const evidenceId = z.string().regex(/^E[1-9]\d{0,8}$/);
export const comparisonSchema = z
  .object({
    previous: z.array(condition).max(5),
    current: z.object({ value: condition, evidence: evidenceId }).strict().optional(),
    examined: evidenceId.optional(),
    incomplete: z.literal(true).optional(),
    hidden: z.literal(true).optional(),
  })
  .strict()
  .refine((c) => !(c.current && c.examined) && new Set(c.previous).size === c.previous.length);
type Comparison = z.infer<typeof comparisonSchema>;

// Se conservan las dos dimensiones por separado. El modelo recibe los
// datos para comparar, nunca una clasificación de opciones «ganadoras».
export function comparison(
  current: Distinction | undefined,
  history: (Distinction | undefined)[],
  competing: boolean,
  hidden: boolean,
  examined?: string,
): Comparison | undefined {
  if (!competing && !hidden && !history.some(Boolean)) return;
  const previous = [...new Set(history.flatMap((c) => (c ? [c.value] : [])))].sort();
  const incomplete = history.some((c) => !c || (current && c.volume !== current.volume));
  return {
    previous,
    ...(current ? { current: { value: current.value, evidence: current.evidence } } : { examined }),
    ...(incomplete ? { incomplete: true } : {}),
    ...(hidden ? { hidden: true } : {}),
  };
}

/** Recordatorio breve al reanudar o al llegar al cierre. El modelo recibe
 * hechos tipados, incluidos los rivales. No se sugiere un id ganador. */
export function comparisonGuide(options: (Candidate & { kind: string })[]) {
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const o of options) {
    const c = o.context;
    if (!c || seen.has(o.evidence)) continue;
    seen.add(o.evidence);
    const group = peers(o, options);
    const past = group
      .map(
        (r) =>
          r.id +
          '=' +
          (r.context?.previous.join('/') || 'unknown') +
          (r.context?.incomplete ? ' (incomplete)' : ''),
      )
      .join(', ');
    const now = c.current;
    const present = now
      ? now.evidence + ' ' + now.value + ' (' + conditionName[now.value] + ')'
      : (c.examined ?? o.evidence) + ' unknown';
    const note =
      c.hidden || group.some((r) => r.context?.incomplete)
        ? 'Comparison incomplete. Abstain for this signal.'
        : o.kind === 'permission'
          ? now
            ? 'Use only the latest operation in assess.text and close.text. Earlier attempts are separate.'
            : 'Operation unknown. State explicitly that the access mode is undetermined. Abstain.'
          : o.kind === 'enospc'
            ? now
              ? 'State which counter is zero and which has free capacity.'
              : 'No unique measured limit. Both counters must be known on the same filesystem. State any missing counter and abstain if still unknown.'
            : 'No distinguishing condition. Abstain.';
    hints.push('Current ' + present + '. Favorable past conditions: ' + past + '. ' + note);
  }
  return hints;
}

export function describeComparison(c: Comparison) {
  return (
    ' · en series favorables ' +
    (c.previous.map((p) => conditionName[p]).join(', ') || 'sin detalle') +
    (c.incomplete ? ' (comparación incompleta)' : '') +
    (c.hidden ? ' (otras opciones favorables omitidas)' : '')
  );
}

type Candidate = {
  id: string;
  evidence: string;
  state: string;
  context?: Comparison;
};

export function peers<T extends Candidate>(o: T, viable: T[]) {
  return viable.filter((c) => c.state === o.state && c.evidence === o.evidence);
}

/** La coherencia se comprueba después de la propuesta. Ni número de éxitos,
 * antigüedad, orden, ni etiqueta pueden resolver por sí solos un empate. */
export function distinguishable(o: Candidate, viable: Candidate[]) {
  const group = peers(o, viable);
  if (group.length === 1 && !o.context) return true;
  const now = o.context?.current;
  if (!now) return false;
  return group.every((candidate) => {
    const c = candidate.context;
    return (
      c &&
      c.current?.value === now.value &&
      c.current.evidence === now.evidence &&
      c.previous.length > 0 &&
      !c.incomplete &&
      !c.hidden &&
      c.previous.includes(now.value) === (candidate.id === o.id)
    );
  });
}

export const inquirySchema = z
  .array(
    z
      .object({
        evidence: evidenceId,
        state: evidenceId,
        check,
        used: z.number().int().min(0).max(40),
        ruledOut: z.number().int().min(0).max(40),
      })
      .strict(),
  )
  .min(1)
  .max(4)
  .refine(
    (rows) =>
      new Set(rows.map((r) => r.evidence + '.' + r.check)).size === rows.length &&
      rows.every(
        (r) =>
          r.evidence !== r.state && r.used + r.ruledOut <= 40 && (r.used > 0 || r.ruledOut >= 2),
      ),
  );
export type Inquiry = z.infer<typeof inquirySchema>;

export function learnChecks(
  links: { id: string; signal: SignalAnchor; checks?: Checks }[],
  self?: string,
): Inquiry | undefined {
  const counts = new Map<string, Inquiry[number]>();
  const seen = new Set<string>();
  for (const { id, signal, checks } of links) {
    if (!checks || id === self) continue;
    const { reading: evidence, state } = signal;
    for (const check of [...checks.used, ...checks.ruledOut]) {
      if (signal.resource.kind !== (check === 'stats' ? 'docker' : 'service')) continue;
      const key = evidence + '.' + check;
      if (seen.has(key + id)) continue;
      seen.add(key + id);
      const item = counts.get(key) ?? { evidence, state, check, used: 0, ruledOut: 0 };
      if (checks.used.includes(check)) item.used++;
      else item.ruledOut++;
      counts.set(key, item);
    }
  }
  const checks = [...counts.values()]
    .filter((r) => r.used || r.ruledOut >= 2)
    .sort((a, b) => b.used - a.used || b.ruledOut - a.ruledOut || a.check.localeCompare(b.check))
    .slice(0, 4);
  return checks.length ? checks : undefined;
}

export function inquiryLines(rows: Inquiry) {
  return rows.map(
    ({ check, used, ruledOut, evidence, state }) =>
      '- ' +
      checkNames[check] +
      ' · señal actual ' +
      evidence +
      ', ' +
      state +
      ' · casos en los que ayudó a distinguir la causa ' +
      used +
      ' · casos en los que solo se usó para descartar una alternativa ' +
      ruledOut,
  );
}

/** Reconocer también intentos sin muestra, por ejemplo si el lector
 * devuelve un aviso de que la sección no está disponible en este host. */
export function attempted(section: Check, log: Evidence, reads: Evidence[]) {
  return reads.some((r) => {
    if (r.target !== log.target) return false;
    if (section === 'stats')
      return r.facts?.containerRead === 'stats' && r.facts.origin === log.facts?.origin;
    if (r.tool !== 'sys_inspect') return false;
    if (
      section === 'disks'
        ? r.facts?.volumes
        : r.sample?.values.some(
            ([key]) => key === (section === 'resources' ? 'freeMemoryPct' : 'vramPct'),
          )
    )
      return true;
    try {
      const { sections } = JSON.parse(r.request);
      return Array.isArray(sections) ? sections.includes(section) : section !== 'gpu';
    } catch {
      return true;
    }
  });
}

// Los nombres de los lectores proceden del vocabulario cerrado, nunca del
// texto del incidente anterior. Una lectura intentada no se pide en bucle.
export function checkHint(inquiry: Inquiry | undefined, reads: Evidence[], unavailable: boolean) {
  if (!inquiry || unavailable) return;
  const first: Check[] = [],
    later: Check[] = [];
  for (const row of inquiry) {
    const log = reads.find((r) => r.id === row.evidence);
    if (!log || !reads.some((r) => r.id === row.state)) continue;
    if (
      log.tool !== (row.check === 'stats' ? 'container_inspect' : 'log_query') ||
      attempted(row.check, log, reads)
    )
      continue;
    // Una pista nueva prevalece sobre descartes de investigaciones anteriores.
    if (
      !row.used &&
      reads.some(
        (r) =>
          r.target === log.target &&
          r.facts?.signals.some((s) => s.sample || ['oom', 'gpuMemory'].includes(s.kind)),
      )
    )
      continue;
    (row.used ? first : later).push(row.check);
  }
  if (!first.length && !later.length) return;
  const label = (key: Check) =>
    key === 'stats' ? 'container_inspect stats' : 'sys_inspect sections=["' + key + '"]';
  const message = [
    first.length
      ? 'Previously informative: ' +
        first.map(label).join(', ') +
        '. If in scope, collect this missing measurement before assessing. Link it with current state and logs on the same H.'
      : '',
    first.includes('disks')
      ? 'Reuse the service error already observed. A broader journal cannot measure free space.'
      : '',
    later.length
      ? 'Only ruled out alternatives repeatedly: ' +
        later.map(label).join(', ') +
        '. Lower priority unless requested or justified by a new clue.'
      : '',
    'Never extend scope, skip required checks or treat history as proof.',
  ]
    .filter(Boolean)
    .join(' ');
  return { order: { first, later }, message };
}
