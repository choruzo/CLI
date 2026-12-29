import { z } from 'zod';
import { decisionSchema, optionId } from '../tools/infra/diagnosis.js';
import { conditionName, type Distinction, type Checks } from '../agent/incident-context.js';
import {
  comparison,
  comparisonSchema,
  describeComparison,
  learnChecks,
  inquiryLines,
  peers,
} from './incident-comparison.js';
import { signalKindSchema, signalNames } from '../agent/incident-signals.js';
import type { StratumConfig } from '../config/schema.js';
import type { Evidence } from '../agent/incident.js';
import { cleanText } from '../security/diagnosis-text.js';
import { recentReports, type LocalReport } from './incident-archive.js';
import {
  healthIndex,
  incidentId,
  readIncident,
  readVerifications,
  type Receipt,
} from './incident-health.js';
import { readIndex, type SignalAnchor } from './incident-knowledge.js';
import { validSequence } from './incident-series.js';

// El texto libre de una intervención no sale del archivo local. La etiqueta
// es orientativa. Dos notas distintas NO se agrupan por compartir etiqueta.
const categories = {
  access: 'permisos de acceso',
  file: 'reposición de un fichero o ruta',
  capacity: 'capacidad o espacio disponible',
  rollback: 'vuelta a una versión anterior',
  probe: 'cambio en la sonda de salud',
  config: 'cambio de configuración',
  restart: 'reinicio',
  other: 'intervención sin clasificar',
} as const;
type Category = keyof typeof categories;
function category(text: string): Category {
  const hints: [Category, RegExp][] = [
    [
      'access',
      /\b(?:permisos?|propietario|acceso de (?:lectura|escritura|ejecución)|permissions?|ownership|(?:read|write|execute) access)\b/i,
    ],
    ['file', /\b(?:archivo|fichero|ruta|file|path)\b/i],
    ['capacity', /\b(?:espacio|capacidad|cuota|inodos?|space|capacity|quota|inodes?)\b/i],
    ['rollback', /\b(?:rollback|reversi[óo]n|versi[óo]n anterior|rolled back)\b/i],
    ['probe', /\b(?:sonda|healthcheck|health check|probe)\b/i],
    ['config', /\b(?:configuraci[óo]n|config|configuration)\b/i],
    ['restart', /\b(?:reinici\w+|restart\w*)\b/i],
  ];
  return hints.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other';
}

const count = z.number().int().min(0).max(640);
const evidenceId = z.string().regex(/^E[1-9]\d{0,8}$/);
const optionSchema = z
  .object({
    id: optionId,
    kind: signalKindSchema,
    context: comparisonSchema.optional(),
    category: z.enum(Object.keys(categories) as [Category, ...Category[]]),
    evidence: evidenceId,
    state: evidenceId,
    cases: count.min(1).max(40),
    favorable: count,
    favorableWindows: count,
    lastOutcome: z.enum(['favorable', 'failed', 'relapsed', 'uncertain']),
    failed: count,
    relapsed: count,
    uncertain: count,
    unlinked: count.optional(),
    longestSeconds: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    latest: incidentId,
    startedAt: z.string().max(32).datetime(),
    hypothesis: z.string().regex(/^H[1-9]\d?$/),
  })
  .strict();
export type MemoryOption = z.infer<typeof optionSchema>;
export const memorySchema = decisionSchema
  .extend({ options: z.array(optionSchema).min(1).max(4) })
  .strict()
  .refine(
    (m) =>
      new Set(m.options.map((o) => o.id)).size === m.options.length &&
      (m.id === 'none' || m.options.some((o) => o.id === m.id && eligible(o))),
  );
export type IncidentMemory = z.infer<typeof memorySchema>;

export function eligible(o: MemoryOption) {
  return (
    o.favorable > 0 &&
    o.favorableWindows >= 2 * o.favorable &&
    !o.relapsed &&
    !o.failed &&
    !o.unlinked &&
    !o.uncertain
  );
}
export function describeOption(o: MemoryOption) {
  return (
    o.id +
    ' · ' +
    categories[o.category] +
    ' · ' +
    o.cases +
    (o.cases === 1 ? ' incidente' : ' incidentes') +
    ' · series favorables ' +
    o.favorable +
    (o.favorable
      ? ' (' + o.favorableWindows + ' ventanas, máximo observado ' + o.longestSeconds + ' s)'
      : '') +
    ' · con fallo ' +
    o.failed +
    ' · con recaída ' +
    o.relapsed +
    ' · sin verificar ' +
    o.uncertain +
    (o.unlinked ? ' (' + o.unlinked + ' sin causa vinculada)' : '') +
    (o.context ? describeComparison(o.context) : '')
  );
}

export function memoryLines(memory: IncidentMemory) {
  return memory.options.map(
    (o) =>
      '- **' +
      describeOption(o) +
      '** · ' +
      signalNames[o.kind] +
      ' (' +
      o.evidence +
      ', ' +
      o.state +
      ') · última referencia [' +
      o.latest +
      '](./' +
      o.latest +
      '.md) · ' +
      o.hypothesis +
      ' · inicio ' +
      o.startedAt,
  );
}

interface Link {
  id: string;
  hypothesis: string;
  at: string;
  signal: SignalAnchor;
  previousContext?: Distinction;
  checks?: Checks;
}
type Candidate = Omit<Link, 'hypothesis'> & { hypothesis?: string };
function linksFor(report: LocalReport, signals: SignalAnchor[], self = false): Candidate[] {
  const index = readIndex(report);
  const health = healthIndex(report);
  if (!health) return [];
  return signals.flatMap<Candidate>((signal) => {
    const row = health.rows.find(
      (r) =>
        r.scope === signal.resource.scope &&
        r.instance === signal.resource.instance &&
        r.kind === signal.resource.kind,
    );
    if (!row || (!self && Date.parse(health.at) >= Date.parse(signal.observedAt))) return [];
    const candidate = { id: report.id, at: health.at, signal };
    if (!index || health.at !== index.at) return [candidate];
    const matching = index.causes.filter((c) => c.anchor?.state === row.evidence);
    // Para el formato antiguo solo cabe atribuir un registro inequívoco.
    const legacy =
      !index.scoped &&
      !matching.length &&
      index.causes.length === 1 &&
      !index.causes[0]!.anchor &&
      index.causes[0]!.keys.length === 1 &&
      health.rows.length === 1;
    const cause = legacy ? index.causes[0] : matching.length === 1 ? matching[0] : undefined;
    const key = legacy ? cause?.keys[0] : cause?.anchor;
    if (!cause) return [candidate];
    if (key?.kind !== signal.kind || key.scope !== signal.scope) return [];
    return [
      {
        ...candidate,
        hypothesis: cause.hypothesis,
        previousContext: cause.anchor?.context,
        checks: cause.checks,
      },
    ];
  });
}

type Outcome = 'relapsed' | 'failed' | 'uncertain' | 'favorable';
interface Episode {
  incident: string;
  hypothesis: string;
  series?: string;
  at: string;
  until: string;
  checks: number;
  result: Outcome;
}

// Una observación posterior sin intervención nueva puede desmentir una
// recuperación. Nunca prolonga artificialmente el tiempo de éxito medido.
function episode(link: Link, rows: Receipt[], row: Receipt, partial: boolean): Episode {
  const own = row.series ? rows.filter((w) => w.series === row.series) : [row];
  const end = own.at(-1)!;
  const next = rows.find((w) => w !== row && w.intervention && w.startedAt >= row.startedAt);
  const overlaps = rows.some(
    (w) => !own.includes(w) && w.startedAt < end.checkedAt && w.checkedAt > row.startedAt,
  );
  const failures = rows.filter(
    (w) =>
      w.status === 'not_recovered' &&
      w.startedAt >= row.startedAt &&
      (!next || w.startedAt < next.startedAt),
  );
  const relapse = failures.some((w) =>
    own.some((r) => r.status === 'recovered' && r.checkedAt <= w.startedAt),
  );
  const complete =
    own.length >= 2 &&
    own[0] === row &&
    own.length === row.step?.total &&
    validSequence(own) &&
    !own.some((w) => w.step?.gap);
  const result: Outcome = relapse
    ? 'relapsed'
    : failures.length
      ? 'failed'
      : partial || overlaps || !complete || !own.every((w) => w.status === 'recovered')
        ? 'uncertain'
        : 'favorable';
  return {
    incident: link.id,
    hypothesis: link.hypothesis,
    series: row.series,
    at: row.startedAt,
    until: end.checkedAt,
    checks: own.length,
    result,
  };
}

interface Group {
  signal: SignalAnchor;
  description: string;
  episodes: Episode[];
  contexts: (Distinction | undefined)[];
  unlinked: { incident: string; at: string; series?: string }[];
}
function describeGroup(
  { description, signal, episodes, unlinked }: Group,
  i: number,
): MemoryOption {
  const total = (outcome: Outcome) => episodes.filter((e) => e.result === outcome).length;
  const latest = episodes.at(-1)!;
  return {
    id: 'M' + (i + 1),
    kind: signal.kind,
    evidence: signal.reading,
    state: signal.state,
    category: category(description),
    cases: new Set(episodes.map((e) => e.incident)).size,
    favorable: total('favorable'),
    favorableWindows: episodes.reduce(
      (sum, e) => sum + (e.result === 'favorable' ? e.checks : 0),
      0,
    ),
    lastOutcome: latest.result,
    failed: total('failed'),
    relapsed: total('relapsed'),
    uncertain: total('uncertain') + unlinked.length,
    ...(unlinked.length ? { unlinked: unlinked.length } : {}),
    longestSeconds: Math.max(
      0,
      ...episodes
        .filter((e) => e.result === 'favorable')
        .map((e) => Math.floor((Date.parse(e.until) - Date.parse(e.at)) / 1000)),
    ),
    latest: latest.incident,
    startedAt: new Date(latest.at).toISOString(),
    hypothesis: latest.hypothesis,
  };
}

/** Ventana de memoria acotada al proyecto. Orden cronológico, sin adelantar
 * al modelo qué opción conviene. Se cuentan ejecuciones, no lecturas. */
export function learnInterventions(
  cwd: string,
  config: StratumConfig,
  reports: LocalReport[],
  signals: SignalAnchor[],
  self?: string,
) {
  const possible = signals.length
    ? reports.flatMap((r) => linksFor(r, signals, r.id === self))
    : [];
  const matched = reports.filter((r) => possible.some((l) => l.id === r.id));
  const { rows, partial } = readVerifications(cwd, matched, 640);
  // No recortar una serie por la mitad y presentar su prefijo como un
  // antecedente. El síntoma debe ser posterior al seguimiento de ese caso.
  const candidates = possible.filter(
    (l) =>
      l.id === self ||
      !rows.some(
        (r) =>
          r.id === l.id &&
          r.baseline.scope === l.signal.resource.scope &&
          Date.parse(r.checkedAt) >= Date.parse(l.signal.observedAt),
      ),
  );
  const links = candidates.filter((l): l is Link => !!l.hypothesis);
  const groups = new Map<string, Group>();
  // Procesar primero las causas confirmadas. Un expediente inconcluso de
  // la misma instancia con la misma intervención nunca origina una opción
  // ni una asociación causal, pero impide omitir una posible recaída.
  for (const link of [...links, ...candidates.filter((l) => !l.hypothesis)]) {
    const subject = link.signal.resource;
    const history = rows.filter((r) => r.id === link.id && r.baseline.scope === subject.scope);
    for (const row of history) {
      if (!row.intervention) continue;
      const description = cleanText(row.intervention, config)
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!description || /\[redacted\b/i.test(description)) continue;
      const key = JSON.stringify([subject.scope, link.signal.scope, link.signal.kind, description]);
      if (!link.hypothesis) {
        groups
          .get(key)
          ?.unlinked.push({ incident: link.id, at: row.startedAt, series: row.series });
        continue;
      }
      const group: Group = groups.get(key) ?? {
        signal: link.signal,
        description,
        episodes: [],
        contexts: [],
        unlinked: [],
      };
      const part = episode(
        { ...link, hypothesis: link.hypothesis },
        history,
        row,
        partial.size > 0,
      );
      group.episodes.push(part);
      if (part.result === 'favorable') group.contexts.push(link.previousContext);
      groups.set(key, group);
    }
  }
  const all = [...groups.values()];
  for (const group of all) group.episodes.sort((a, b) => a.at.localeCompare(b.at));
  all.sort((a, b) => b.episodes.at(-1)!.at.localeCompare(a.episodes.at(-1)!.at));
  const selected = all.slice(0, 4);
  // Que varias intervenciones recientes sin éxito no oculten la última
  // referencia con mediciones favorables, aunque otras sean más recientes.
  if (all.length > 4 && !selected.some((g) => eligible(describeGroup(g, 0)))) {
    const favorable = all.find((g) => eligible(describeGroup(g, 0)));
    if (favorable) selected[3] = favorable;
  }
  const options = selected.map(describeGroup);
  const viable = options.filter(eligible);
  const omitted = all
    .filter((g) => !selected.includes(g))
    .map(describeGroup)
    .filter(eligible);
  for (const [i, option] of options.entries()) {
    if (!eligible(option)) continue;
    const group = selected[i]!;
    const context = comparison(
      group.signal.context,
      group.contexts,
      peers(option, viable).length > 1,
      peers(option, omitted).length > 0,
      group.signal.examined,
    );
    if (context) option.context = context;
  }
  return {
    options,
    inquiry: partial.size ? undefined : learnChecks(links, self),
    partial: !!partial.size,
    matches: links.map((l) => ({
      incident: l.id,
      hypothesis: l.hypothesis,
      at: l.at,
      kind: l.signal.kind,
      evidence: l.signal.reading,
    })),
    omitted: all.length - selected.length,
    groups: selected.map((g, i) => ({
      option: options[i]!,
      description: g.description,
      episodes: g.episodes,
      unlinked: g.unlinked,
    })),
  };
}

export function recallInterventions(
  cwd: string,
  config: StratumConfig,
  reports: LocalReport[],
  signals: SignalAnchor[],
) {
  const { options, partial, omitted, matches, inquiry } = learnInterventions(
    cwd,
    config,
    reports,
    signals,
  );
  // Única proyección hacia el modelo. Sin etiquetas libres, descripciones,
  // comandos, logs, huellas ni instrucciones de otro incidente.
  return { matches, inquiry, summary: options.length ? { options, partial, omitted } : undefined };
}

const outcomes = {
  favorable: 'favorable',
  failed: 'con fallo',
  relapsed: 'con recaída',
  uncertain: 'sin verificar',
};
/** Las E pertenecen exclusivamente a este incidente. Proyectar los campos
 * tipados una sola vez por lectura, sin repetirlos por cada opción M. */
export function comparisonReadings(
  options: readonly MemoryOption[],
  reads: ReadonlyMap<string, Evidence>,
) {
  const values = new Map<string, string>();
  for (const o of options) {
    const state = reads.get(o.state);
    const facts = state?.facts;
    const docker = facts?.docker;
    if (docker) values.set(o.state, 'Docker ' + docker.state + ', health=' + docker.health);
    else if (facts?.service) values.set(o.state, 'servicio ' + facts.service.state);
    else if (state?.health?.kind === 'pod')
      values.set(
        o.state,
        facts?.workloadRead === 'notReady' ? 'pod sin disponibilidad' : 'fallo observado en el pod',
      );
    if (reads.has(o.evidence)) values.set(o.evidence, signalNames[o.kind]);
    const measured = o.context?.examined;
    if (measured && reads.has(measured))
      values.set(measured, 'medición sin distinción concluyente entre bytes e inodos');
    const now = o.context?.current;
    if (now && reads.has(now.evidence))
      values.set(
        now.evidence,
        (now.evidence === o.evidence ? signalNames[o.kind] + ', ' : '') + conditionName[now.value],
      );
  }
  return [...values].map(([id, fact]) => id + ' · ' + fact);
}

export function interventionData(
  memory: ReturnType<typeof recallInterventions>['summary'],
  reads: ReadonlyMap<string, Evidence>,
) {
  if (!memory) return;
  return {
    ...memory,
    currentReadings: comparisonReadings(memory.options, reads),
    options: memory.options.map((o) => ({
      ...o,
      label: categories[o.category],
      previous: outcomes[o.lastOutcome],
    })),
    units:
      'All E ids refer to currentReadings only. M ids refer to the past. favorable counts complete series. favorableWindows counts readings inside them, never separate successes. One series requires at least two windows. Category is estimated from a local operator note.',
  };
}

/** Vista del modelo. La observación de hoy se presenta una sola vez,
 * separada del pasado. Repetirla junto a cada M induce falsos empates.
 * La traza y el informe conservan la procedencia completa. */
export function promptInterventions(data: ReturnType<typeof interventionData>) {
  if (!data?.options.some((o) => o.context)) return data;
  const observed = new Map<string, { condition: string; evidence: string }>();
  const options = data.options.map((o) => {
    const c = o.context;
    if (c)
      observed.set(o.evidence, {
        condition: c.current?.value ?? 'unknown',
        evidence: c.current?.evidence ?? c.examined ?? o.evidence,
      });
    return {
      id: o.id,
      signal: o.evidence,
      category: o.label,
      previousConditions: c?.previous,
      incomplete: c?.incomplete,
      hidden: c?.hidden,
      favorable: o.favorable,
      favorableWindows: o.favorableWindows,
      failed: o.failed,
      relapsed: o.relapsed,
      uncertain: o.uncertain,
      unlinked: o.unlinked,
    };
  });
  return {
    currentReadings: data.currentReadings,
    observedBySignal: Object.fromEntries(observed),
    options,
    partial: data.partial,
    omitted: data.omitted,
    units:
      'E is current. M is historical. Each favorable series has at least two verified windows (favorableWindows). Current probes cannot change past outcomes or prove a fix.',
  };
}

/** Consulta del operador sin red. Incluye las comprobaciones del propio
 * informe además de los precedentes, separadas por id de incidente. */
export function incidentMemory(cwd: string, config: StratumConfig, id: string) {
  const report = readIncident(cwd, id);
  const index = readIndex(report);
  const health = healthIndex(report);
  if (!index || !health)
    throw Error('Se necesita un post mortem cerrado con evidencia y estado de la carga.');
  const signals = index.causes.flatMap(({ anchor }) => {
    if (!anchor) return [];
    const resource = health.rows.find((row) => row.evidence === anchor.state);
    return resource ? [{ ...anchor, resource }] : [];
  });
  const result = learnInterventions(cwd, config, [report, ...recentReports(cwd, id)], signals, id);
  const lines = [
    'Memoria de intervenciones · ' + id,
    'Asociaciones temporales de la misma carga y señal. No demuestran causalidad ni autorizan cambios.',
    'Las opciones M se numeran para esta consulta. Para comparar con el informe usa el incidente y la fecha de inicio.',
  ];
  if (result.inquiry)
    lines.push('', 'Comprobaciones de investigaciones anteriores', ...inquiryLines(result.inquiry));
  if (result.partial)
    lines.push('Archivo parcial. Se excluye toda preferencia por una intervención.');
  if (!signals.length)
    lines.push('Falta una asociación inequívoca entre estado, causa y error fechado.');
  if (!result.groups.length) lines.push('Sin intervenciones comparables con comprobantes válidos.');
  for (const group of result.groups) {
    lines.push('', describeOption(group.option), '  Nota local · ' + group.description);
    for (const u of group.unlinked)
      lines.push(
        '  ' +
          u.incident +
          ' · ' +
          u.at +
          ' · misma intervención sin causa vinculada' +
          (u.series ? ' · ' + u.series : ''),
      );
    for (const ep of group.episodes)
      lines.push(
        '  ' +
          ep.incident +
          ' · ' +
          ep.hypothesis +
          ' · ' +
          ep.at +
          ' · ' +
          ep.checks +
          ' ventanas · ' +
          outcomes[ep.result] +
          (ep.series ? ' · ' + ep.series : ''),
      );
  }
  if (result.omitted) lines.push('Otras intervenciones omitidas · ' + result.omitted);
  return { id, ...result, text: lines.join('\n') + '\n' };
}
