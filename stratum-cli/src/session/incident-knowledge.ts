import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { StratumConfig } from '../config/schema.js';
import type { Evidence, Incident } from '../agent/incident.js';
import { signalKindSchema, type SignalKind } from '../agent/incident-signals.js';
import { cleanText } from '../security/diagnosis-text.js';
import { archiveDirectory, readLocalFile, type LocalReport } from './incident-archive.js';

const marker = '<!-- stratum-causes-v1 ';
const idSchema = z.string().regex(/^inc_\d{8}_[a-f0-9]{16}$/);
const hSchema = z.string().regex(/^H[1-9]\d?$/);
const eventKey = z
  .object({
    kind: signalKindSchema,
    scope: z.string().regex(/^[a-f0-9]{24}$/),
  })
  .strict();
const indexSchema = z
  .object({
    id: idSchema,
    at: z.string().datetime(),
    causes: z
      .array(z.object({ hypothesis: hSchema, keys: z.array(eventKey).max(10) }).strict())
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
    evidence: z.string().regex(/^E[1-9]\d{0,8}$/),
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
    /\b(?:ENOENT|missing|absent|ausen\w*|falta(?:n|ba)? (?:(?:el|la|un|una) |\/)|inexistent\w*|no (?:se )?(?:encuentra|existe)|no such file)\b/i,
  readOnly: /\b(?:read.only|solo lectura|EROFS)\b/i,
  permission: /\b(?:EACCES|permission\w*|permisos?)\b/i,
  dns: /\b(?:DNS|NXDOMAIN)\b/i,
};
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
function keysFor(e: Evidence, claim?: string) {
  if (!e.facts) return [];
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
    const scope = digest(JSON.stringify([e.facts.origin, s.source])).slice(0, 24);
    keys.set(scope + s.kind, { kind: s.kind, scope });
  }
  return [...keys.values()];
}

/** Índice sin el síntoma, la interpretación o las recomendaciones. */
export function causeFooter(incident: Incident) {
  const close = incident.entries.at(-1)!;
  if (close.action !== 'close' || !incident.analysisVersion) return '';
  const causes = incident.entries
    .filter((e) => e.action === 'confirm')
    .map((v) => {
      const entries = incident.entries.filter((e) => e.hypothesis === v.hypothesis);
      const claim = entries.find((e) => e.action === 'hypothesis')!.text;
      const keys = entries.flatMap((e) => (e.evidence ? keysFor(e.evidence, claim) : []));
      return { hypothesis: v.hypothesis, keys: keys.slice(0, 10) };
    });
  const doc = indexSchema.safeParse({ id: incident.id, at: close.at, causes });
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
    if (parsed.id === report.id) return parsed;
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
): PastCase[] {
  const keys = reads.flatMap((e) => keysFor(e).map((k) => ({ ...k, evidence: e.id, at: e.at })));
  if (!keys.length) return [];
  const result: PastCase[] = [];
  for (const report of reports) {
    const prior = readIndex(report);
    if (!prior) continue;
    for (const cause of prior.causes) {
      const match = keys.find(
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
