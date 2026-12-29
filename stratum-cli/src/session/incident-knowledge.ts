import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { StratumConfig } from '../config/schema.js';
import type { Evidence, Incident } from '../agent/incident.js';
import { signalKindSchema, signalNames, type SignalKind } from '../agent/incident-signals.js';
import {
  checkHistory,
  checksSchema,
  distinction,
  distinguish,
  diskReading,
} from '../agent/incident-context.js';
import { cleanText } from '../security/diagnosis-text.js';
import { archiveDirectory, readLocalFile, type LocalReport } from './incident-archive.js';
import { healthIndex, healthResources, type HealthItem } from './incident-health.js';

const marker = '<!-- stratum-causes-v1 ';
const idSchema = z.string().regex(/^inc_\d{8}_[a-f0-9]{16}$/);
const hSchema = z.string().regex(/^H[1-9]\d?$/);
const eventKey = z
  .object({
    kind: signalKindSchema,
    scope: z.string().regex(/^[a-f0-9]{24}$/),
  })
  .strict();
const evidenceId = z.string().regex(/^E[1-9]\d{0,8}$/);
const anchor = eventKey
  .extend({
    reading: evidenceId,
    state: evidenceId,
    observedAt: z.string().datetime(),
    context: distinction.optional(),
  })
  .strict();
export type SignalAnchor = z.infer<typeof anchor> & { resource: HealthItem; examined?: string };
const indexSchema = z
  .object({
    id: idSchema,
    at: z.string().datetime(),
    scoped: z.literal(true).optional(),
    causes: z
      .array(
        z
          .object({
            hypothesis: hSchema,
            keys: z.array(eventKey).max(10),
            anchor: anchor.optional(),
            checks: checksSchema.optional(),
          })
          .strict(),
      )
      .max(24),
  })
  .strict();
type Index = z.infer<typeof indexSchema>;
const resolutionSchema = z
  .object({
    id: idSchema,
    hypothesis: hSchema,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    at: z.string().datetime(),
    solution: z.string().min(1).max(400),
    verification: z.string().min(1).max(400),
  })
  .strict();
type Resolution = z.infer<typeof resolutionSchema>;
export const referenceSchema = z
  .object({
    id: idSchema,
    at: z.string().datetime(),
    hypothesis: hSchema,
    kind: signalKindSchema,
    evidence: evidenceId,
    hasResolution: z.boolean(),
  })
  .strict();
export type CaseReference = z.infer<typeof referenceSchema>;
export interface PastCase extends CaseReference {
  resolution?: Pick<Resolution, 'at' | 'solution' | 'verification'>;
}

// Un umbral aislado, un error genérico y una propuesta de reparación nunca
// bastan para recuperar una solución. Separar causas que comparten un log.
const tags: Partial<Record<SignalKind, RegExp>> = {
  oom: /\b(?:oom\w*|RAM|memoria|memory)\b/i,
  gpuMemory: /\b(?:GPU|CUDA|HIP|VRAM)\b/i,
  enospc: /\b(?:ENOSPC|inod\w*|space|espacio)\b/i,
  missing:
    /\b(?:ENOENT|missing|absent|ausen\w*|falta(?:n|ba)? (?:(?:el|la|un|una) |\/)|inexistent\w*|no (?:se )?(?:encuentra|existe|hall[oó])|no encontrad[oa]s?|no such file|not found)\b/i,
  readOnly: /\b(?:read.only|solo lectura|EROFS)\b/i,
  permission:
    /\b(?:EACCES|permission\w*|permisos?|acceso (?:denegado|rechazado)|denegaci[oó]n de acceso|access denied)\b/i,
  dns: /\b(?:DNS|NXDOMAIN)\b/i,
};
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
// Un pod puede incluir varios contenedores y sidecars. Solo resolver el
// origen implícito cuando describe acredita un único contenedor activo.
function logOrigin(e: Evidence, reads: Evidence[]) {
  if (!e.facts) return;
  if (e.tool !== 'k8s_inspect' || !e.logScope) return e.facts.origin;
  const state = reads.find((r) => r.health?.scope === e.logScope && r.podSources);
  const sources = state?.podSources;
  if (!sources) return;
  if (e.implicitContainer) return sources.length === 1 ? sources[0] : undefined;
  return sources.includes(e.facts.origin) ? e.facts.origin : undefined;
}

function eventScope(origin: string, signal: { source?: string; fileKey?: string }) {
  const values = [origin, signal.source];
  if (signal.fileKey) values.push(signal.fileKey);
  return digest(JSON.stringify(values)).slice(0, 24);
}
function keysFor(e: Evidence, claim?: string, reads: Evidence[] = []) {
  const origin = logOrigin(e, reads);
  if (!e.facts || !origin) return [];
  const keys = new Map<string, z.infer<typeof eventKey>>();
  for (const s of e.facts.signals) {
    const tag = tags[s.kind];
    if (!tag || (claim !== undefined && !tag.test(claim))) continue;
    // Un episodio recuperado u otra alternativa descartada dentro del mismo
    // extracto no debe heredar la solución de la hipótesis principal.
    if (
      s.kind === 'dns' &&
      (e.facts.signals.some(
        (r) => r.kind === 'recovery' && r.source === s.source && r.at >= s.at,
      ) ||
        (claim &&
          /\b(?:pista falsa|descart\w*|resuelt\w*|recuper\w*|false lead|resolved)\b/i.test(claim)))
    )
      continue;
    if (
      s.kind === 'oom' &&
      claim &&
      /\b(?:CUDA|VRAM|GPU|HIP)\b/i.test(claim) &&
      !/\bRAM\b/i.test(claim)
    )
      continue;
    const scope = eventScope(origin, s);
    keys.set(scope + s.kind, { kind: s.kind, scope });
  }
  return [...keys.values()];
}

/** Relacionar el error fechado más reciente con el estado de la misma carga.
 * La consulta de un registro antiguo no convierte su contenido en un evento nuevo. */
export function activeSignals(reads: Evidence[]): SignalAnchor[] {
  const resources = healthResources(reads);
  return resources.flatMap((resource) => {
    const logs = reads.filter((r) => (r.serviceFailure ?? r.logScope) === resource.scope);
    const sources = logs.map((read) => ({
      facts: read.facts,
      origin: logOrigin(read, reads),
      id: read.id,
      read,
    }));
    if (
      sources.some(({ facts, origin }) => !facts || facts.invalidTime || facts.omitted || !origin)
    )
      return [];
    const signals = sources
      .flatMap(({ facts, origin, id, read }) => {
        if (!facts || !origin) return [];
        const specific = facts.signals.some((r) => !r.sample && tags[r.kind]);
        return facts.signals.flatMap((s) => {
          // Un fallo genérico de la misma salida (p. ej. "unavailable")
          // no es un segundo mecanismo. Una lectura posterior solo con fallos
          // genéricos, recuperaciones o timeouts sí impide inferir continuidad.
          if (s.sample || (s.kind === 'failure' && specific)) return [];
          return [
            {
              kind: s.kind,
              scope: eventScope(origin, s),
              observedAt: s.last ?? s.at,
              reading: id,
              state: resource.evidence,
              resource,
              context: distinguish(s, read, reads),
              examined: diskReading(s, read, reads),
            },
          ];
        });
      })
      .sort((a, b) => b.observedAt.localeCompare(a.observedAt));
    const latest = signals[0];
    if (
      !latest ||
      !tags[latest.kind] ||
      Date.parse(latest.observedAt) > Date.now() ||
      signals.some(
        (s) =>
          s.observedAt === latest.observedAt &&
          (s.kind !== latest.kind || s.scope !== latest.scope),
      )
    )
      return [];
    if (
      signals.some(
        (s) =>
          s.observedAt === latest.observedAt &&
          (s.context?.value !== latest.context?.value ||
            s.context?.volume !== latest.context?.volume),
      )
    )
      latest.context = undefined;
    return [latest];
  });
}

// El agente puede describir el contador agotado sin repetir el código
// POSIX. «bytes» por sí solo no identifica un fallo. Exigir el registro
// fechado, el estado y la medición del volumen de esa misma hipótesis.
function measuredByteExhaustion(signal: SignalAnchor, claim: string, linked: Evidence[]) {
  if (signal.kind !== 'enospc' || signal.context?.value !== 'bytes') return false;
  return (
    [signal.state, signal.reading, signal.context.evidence].every((id) =>
      linked.some((e) => e.id === id),
    ) &&
    /\b(?:(?:cero|sin|(?<![.,])0) bytes (?:libres|disponibles)|(?:no|zero|(?<![.,])0) (?:(?:free|available) bytes|bytes (?:free|available))|bytes agotados|agotamiento de bytes)\b/i.test(
      claim,
    )
  );
}

// Una explicación genérica previa a las medidas no puede absorber un error
// concreto y terminar archivada como causa confirmada del post mortem.
export function vagueWorkloadCause(reads: Evidence[], hypothesis: string) {
  if (
    !reads.length ||
    !reads.every((e) =>
      ['container_inspect', 'k8s_inspect', 'service_status', 'log_query', 'sys_inspect'].includes(
        e.tool,
      ),
    ) ||
    healthResources(reads).length !== 1
  )
    return;
  const [signal] = activeSignals(reads);
  if (!signal || !['permission', 'readOnly', 'missing', 'enospc'].includes(signal.kind)) return;
  const samples = reads.filter((r) => r.tool === 'sys_inspect');
  // Con otras mediciones la hipótesis podría estar probando otra causa.
  if (
    samples.length &&
    (signal.kind !== 'enospc' ||
      !signal.context ||
      samples.some(
        (r) =>
          r.id !== signal.context?.evidence ||
          r.facts?.signals.some((s) => !['disk', 'inodes'].includes(s.kind)),
      ))
  )
    return;
  if (
    (tags[signal.kind]?.test(hypothesis) || measuredByteExhaustion(signal, hypothesis, reads)) &&
    !/\b(?:crash ?loop|OOM(?:Killed)?|reinici\w*)\b.{0,45}\b(?:o|or)\b/i.test(hypothesis)
  )
    return;
  return (
    'La hipótesis debe identificar el mecanismo observado en el error más reciente de ' +
    signal.reading +
    ' (' +
    signalNames[signal.kind] +
    '). No confirmes una lista de explicaciones posibles. Si hay una hipótesis genérica abierta, aplázala con defer y crea un assess con el mecanismo medido en text y todas las lecturas que lo acreditan.'
  );
}

export function causeIndex(incident: Incident) {
  const reads = incident.entries.flatMap((e) => e.evidence ?? []);
  const signals = activeSignals(reads);
  return incident.entries
    .filter((e) => e.action === 'confirm')
    .map((v) => {
      const entries = incident.entries.filter((e) => e.hypothesis === v.hypothesis);
      const claim = entries.find((e) => e.action === 'hypothesis')!.text;
      const distinct = new Map<string, z.infer<typeof eventKey>>();
      for (const e of entries) {
        if (!e.evidence) continue;
        for (const key of keysFor(e.evidence, claim, reads))
          distinct.set(key.scope + key.kind, key);
      }
      const linked = entries.flatMap((e) => e.evidence ?? []);
      for (const signal of signals)
        if (measuredByteExhaustion(signal, claim, linked))
          distinct.set(signal.scope + signal.kind, { kind: signal.kind, scope: signal.scope });
      const keys = [...distinct.values()];
      const matches = signals.filter(
        (s) =>
          keys.some((k) => k.kind === s.kind && k.scope === s.scope) &&
          [s.state, s.reading].every((id) => entries.some((e) => e.evidence?.id === id)),
      );
      const hit = matches.length === 1 ? matches[0] : undefined;
      // Una medición de otro veredicto no acredita esta causa.
      const context =
        hit?.context && entries.some((e) => e.evidence?.id === hit.context!.evidence)
          ? hit.context
          : undefined;
      if (hit && keys.length > 10) {
        const index = keys.findIndex((k) => k.kind === hit.kind && k.scope === hit.scope);
        if (index >= 10) keys.unshift(...keys.splice(index, 1));
      }
      return {
        hypothesis: v.hypothesis!,
        keys: keys.slice(0, 10),
        ...(hit
          ? {
              anchor: {
                kind: hit.kind,
                scope: hit.scope,
                state: hit.state,
                reading: hit.reading,
                observedAt: hit.observedAt,
                ...(context ? { context } : {}),
              },
              checks: checkHistory(incident, { ...hit, context }, v.hypothesis!),
            }
          : {}),
      };
    });
}

/** Índice sin el síntoma, la interpretación o las recomendaciones. */
export function causeFooter(incident: Incident) {
  const close = incident.entries.at(-1)!;
  if (close.action !== 'close' || !incident.analysisVersion) return '';
  const causes = causeIndex(incident);
  const scoped = incident.entries.some((e) => e.evidence?.serviceFailure || e.evidence?.logScope);
  const doc = indexSchema.safeParse({
    id: incident.id,
    at: close.at,
    causes,
    scoped: scoped || undefined,
  });
  return doc.success ? marker + JSON.stringify(doc.data) + ' -->' : '';
}

export function readIndex(report: LocalReport): Index | undefined {
  const lines = report.text.trimEnd().split(/\r?\n/);
  if (lines[0] !== '# Incidente ' + report.id || !lines[2]?.startsWith('**Cerrado con evidencia**'))
    return;
  const line = lines.at(-1)?.startsWith('<!-- stratum-metrics-v1 ') ? lines.at(-2) : lines.at(-1);
  if (!line?.startsWith(marker) || !line.endsWith(' -->')) return;
  try {
    const parsed = indexSchema.parse(JSON.parse(line.slice(marker.length, -4)));
    if (
      parsed.id === report.id &&
      new Set(parsed.causes.map((c) => c.hypothesis)).size === parsed.causes.length &&
      parsed.causes.every(
        (c) =>
          (!c.anchor && !c.checks) ||
          (!!c.anchor &&
            c.anchor.observedAt <= parsed.at &&
            (!c.checks ||
              c.checks.used.every(
                (check) =>
                  (check === 'disks' &&
                    c.anchor!.kind === 'enospc' &&
                    !!c.anchor!.context?.volume) ||
                  (check === 'resources' && c.anchor!.kind === 'oom') ||
                  (check === 'gpu' && c.anchor!.kind === 'gpuMemory'),
              )) &&
            (!c.anchor.context ||
              (c.anchor.kind === 'permission' &&
                c.anchor.context.evidence === c.anchor.reading &&
                !c.anchor.context.volume &&
                ['read', 'write', 'execute'].includes(c.anchor.context.value)) ||
              (c.anchor.kind === 'enospc' &&
                !!c.anchor.context.volume &&
                ![c.anchor.reading, c.anchor.state].includes(c.anchor.context.evidence) &&
                ['bytes', 'inodes'].includes(c.anchor.context.value))) &&
            c.anchor.reading !== c.anchor.state &&
            c.keys.some((k) => k.kind === c.anchor!.kind && k.scope === c.anchor!.scope)),
      )
    )
      return parsed;
  } catch {
    /* pie incompatible o incompleto */
  }
}

function resolutionFile(cwd: string, id: string, hypothesis: string) {
  return join(
    archiveDirectory(cwd),
    idSchema.parse(id) + '.' + hSchema.parse(hypothesis) + '.resolution.json',
  );
}
function clean(s: string, config: StratumConfig) {
  return cleanText(
    s
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    config,
  );
}

/** Solo el operador, fuera del turno de investigación. No edita el informe
 * ni permite que una propuesta del modelo aparezca como solución aplicada. */
export function recordResolution(
  cwd: string,
  config: StratumConfig,
  id: string,
  input: { hypothesis?: string; solution: string; verification: string },
) {
  if (!idSchema.safeParse(id).success) throw Error('Identificador de incidente inválido.');
  const report = { id, text: readLocalFile(join(archiveDirectory(cwd), id + '.md')) };
  const index = readIndex(report);
  if (!index?.causes.length)
    throw Error('Se necesita un informe cerrado con una causa confirmada e índice de diagnóstico.');
  const h =
    input.hypothesis ?? (index.causes.length === 1 ? index.causes[0]!.hypothesis : undefined);
  if (!h || !index.causes.some((c) => c.hypothesis === h))
    throw Error(
      'Indica --hypothesis con una causa confirmada del informe: ' +
        index.causes.map((c) => c.hypothesis).join(', ') +
        '.',
    );
  const resolution = resolutionSchema.safeParse({
    id,
    hypothesis: h,
    digest: digest(report.text),
    at: new Date().toISOString(),
    solution: clean(input.solution, config),
    verification: clean(input.verification, config),
  });
  if (!resolution.success)
    throw Error('La solución y la verificación deben tener entre 1 y 400 caracteres cada una.');
  const path = resolutionFile(cwd, id, h);
  try {
    writeFileSync(path, JSON.stringify(resolution.data, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST')
      throw Error('La solución ya existe. No se sobrescribe.');
    throw e;
  }
  return { hypothesis: h, path };
}

export function resolutionFor(
  cwd: string,
  config: StratumConfig,
  report: LocalReport,
  h: string,
): PastCase['resolution'] {
  try {
    const row = resolutionSchema.parse(
      JSON.parse(readLocalFile(resolutionFile(cwd, report.id, h), 8192)),
    );
    if (row.id === report.id && row.hypothesis === h && row.digest === digest(report.text))
      return {
        at: row.at,
        solution: clean(row.solution, config),
        verification: clean(row.verification, config),
      };
  } catch {
    /* los registros locales son opcionales y no constituyen autoridad */
  }
}

/** Comparar únicamente señales actuales con el mismo destino, ámbito y
 * origen. Un antecedente orienta la siguiente pregunta, nunca recibe una E. */
export function relatedCases(
  cwd: string,
  config: StratumConfig,
  reports: LocalReport[],
  reads: Evidence[],
  matches: { incident: string; hypothesis: string; evidence: string; kind: SignalKind }[] = [],
): PastCase[] {
  const keys = reads.flatMap((e) =>
    keysFor(e, undefined, reads).map((k) => ({ ...k, evidence: e.id, at: e.at })),
  );
  if (!keys.length) return [];
  const result: PastCase[] = [];
  for (const report of reports) {
    const prior = readIndex(report);
    if (!prior) continue;
    // Con un recurso identificado se exige el mismo vínculo que para sus
    // intervenciones. Un log antiguo o una instancia distinta no bastan.
    const scoped = prior.scoped || !!healthIndex(report);
    for (const cause of prior.causes) {
      const match =
        scoped || cause.anchor
          ? matches.find(
              (m) =>
                m.incident === report.id &&
                m.hypothesis === cause.hypothesis &&
                reads.some((e) => e.id === m.evidence),
            )
          : keys.find(
              (k) =>
                prior.at <= k.at &&
                cause.keys.some((old) => old.kind === k.kind && old.scope === k.scope),
            );
      if (!match) continue;
      const resolution = resolutionFor(cwd, config, report, cause.hypothesis);
      result.push({
        id: report.id,
        at: prior.at,
        hypothesis: cause.hypothesis,
        kind: match.kind,
        evidence: match.evidence,
        hasResolution: !!resolution,
        ...(resolution ? { resolution } : {}),
      });
    }
  }
  return result
    .sort((a, b) => Number(b.hasResolution) - Number(a.hasResolution) || b.at.localeCompare(a.at))
    .slice(0, 3);
}
