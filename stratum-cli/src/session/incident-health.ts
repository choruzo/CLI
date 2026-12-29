import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Incident } from '../agent/incident.js';
import { archiveDirectory, readLocalFile, type LocalReport } from './incident-archive.js';
import { digest, dockerScope, hash, resourceKind } from './incident-identity.js';

const marker = '<!-- stratum-health-v1 ';
const marker2 = '<!-- stratum-health-v2 ';
export const incidentId = z.string().regex(/^inc_\d{8}_[a-f0-9]{16}$/);
const item = z
  .object({
    scope: digest,
    instance: digest,
    evidence: z.string().regex(/^E[1-9]\d{0,8}$/),
    lastCheck: z.string().datetime(),
    kind: resourceKind.optional(),
  })
  .strict();
type Item = z.infer<typeof item>;
const header = z.object({ id: incidentId, at: z.string().datetime() });
const schema = header.extend({ containers: z.array(item).min(1).max(4) }).strict();
const schema2 = header.extend({ resources: z.array(item).min(1).max(12) }).strict();

const probeReceipt = z
  .object({
    start: z.string().datetime(),
    end: z.string().datetime(),
    exitCode: z.number().int(),
  })
  .strict();
const receipt = z
  .object({
    id: incidentId,
    digest,
    baseline: item,
    checkedAt: z.string().datetime(),
    startedAt: z.string().datetime(),
    status: z.enum(['recovered', 'not_recovered', 'inconclusive']),
    reason: z.string().min(1).max(600),
    intervention: z.string().min(1).max(400).optional(),
    health: z.string().max(40).optional(),
    attempts: z.number().int().positive(),
    probes: z.array(probeReceipt).max(2).optional(),
    series: z.string().uuid().optional(),
    logsSince: z.string().datetime().optional(),
    restarts: z.number().int().nonnegative().optional(),
    logCheck: z
      .object({ result: z.enum(['passed', 'failed', 'incomplete']), at: z.string().datetime() })
      .optional(),
    eventCheck: z.enum(['passed', 'failed', 'incomplete']).optional(),
  })
  .strict()
  .refine((r) => {
    const start = Date.parse(r.startedAt),
      end = Date.parse(r.checkedAt);
    if (
      end < start ||
      Date.parse(r.baseline.lastCheck) > start ||
      (r.logsSince && Date.parse(r.logsSince) > start)
    )
      return false;
    if (r.status !== 'recovered') return true;
    // Un JSON parcial o incoherente no puede acreditar una recuperación ni
    // convertir un fallo posterior en recaída. Incluye los comprobantes v1.
    if (r.attempts < 2 || r.logCheck?.result !== 'passed') return false;
    if (Date.parse(r.logCheck.at) < start || Date.parse(r.logCheck.at) > end) return false;
    if (r.baseline.kind === 'service') return r.health === 'running';
    if (r.baseline.kind === 'pod') return r.health === 'Ready' && r.eventCheck === 'passed';
    const [a, b] = r.probes ?? [];
    return (
      !!a &&
      !!b &&
      Date.parse(a.end) < Date.parse(b.start) &&
      [a, b].every(
        (p) =>
          p.exitCode === 0 &&
          Date.parse(p.start) > start &&
          Date.parse(p.start) <= Date.parse(p.end) &&
          Date.parse(p.end) <= Date.parse(r.logCheck!.at),
      )
    );
  });
export type Receipt = z.infer<typeof receipt> & { relapsed: boolean };

export function readIncident(cwd: string, id: string): LocalReport {
  if (!incidentId.safeParse(id).success) throw Error('Identificador de incidente inválido.');
  return { id, text: readLocalFile(join(archiveDirectory(cwd), id + '.md')) };
}

// Índice de observaciones, nunca de permisos. Los informes locales de Docker
// del 19.4 conservan su formato, su posición en el Markdown y su huella.
export function healthFooter(incident: Incident) {
  const end = incident.entries.at(-1);
  if (!end || !['close', 'inconclusive'].includes(end.action)) return '';
  const resources = new Map<string, Item>();
  const ambiguous = new Set<string>();
  const failedServices = new Set(incident.entries.flatMap((e) => e.evidence?.serviceFailure ?? []));
  for (const { evidence: e } of incident.entries) {
    if (!e) continue;
    const mark = e.health;
    const d = e.facts?.docker;
    let record: Item;
    if (mark) {
      if (
        e.facts?.invalidTime ||
        (mark.state !== 'failure' &&
          !(mark.kind === 'service' && mark.state === 'running' && failedServices.has(mark.scope)))
      ) {
        ambiguous.add(mark.scope);
        continue;
      }
      record = {
        kind: mark.kind,
        scope: mark.scope,
        instance: mark.instance,
        evidence: e.id,
        lastCheck: mark.kind === 'docker' && d?.lastCheck ? d.lastCheck : e.at,
      };
    } else {
      if (
        e.tool !== 'container_inspect' ||
        e.target !== 'local' ||
        !e.workload?.startsWith('docker/') ||
        !e.facts?.resource ||
        e.facts.containerRead !== 'inspect'
      )
        continue;
      const key = dockerScope(e.workload, e.facts.resource);
      if (
        !d?.instance ||
        !d.lastCheck ||
        d.state !== 'running' ||
        d.health !== 'unhealthy' ||
        e.facts.invalidTime
      ) {
        ambiguous.add(key);
        continue;
      }
      record = { scope: key, instance: d.instance, evidence: e.id, lastCheck: d.lastCheck };
    }
    const prior = resources.get(record.scope);
    if (prior && prior.instance !== record.instance) ambiguous.add(record.scope);
    if (!prior || record.lastCheck > prior.lastCheck) resources.set(record.scope, record);
  }
  for (const key of ambiguous) resources.delete(key);
  const base = { id: incident.id, at: end.at };
  const rows = [...resources.values()];
  if (rows.some((r) => r.kind)) {
    const index = schema2.safeParse({ ...base, resources: rows });
    return index.success ? marker2 + JSON.stringify(index.data) + ' -->' : '';
  }
  const index = schema.safeParse({ ...base, containers: rows });
  return index.success ? marker + JSON.stringify(index.data) + ' -->' : '';
}

function healthIndex(report: LocalReport) {
  const lines = report.text.trimEnd().split(/\r?\n/);
  const indices = lines.filter((line) => line.startsWith(marker) || line.startsWith(marker2));
  const line = indices[0];
  if (
    lines[0] !== '# Incidente ' + report.id ||
    !/^\*\*(?:Cerrado con evidencia|Inconcluso)\*\*/.test(lines[2] ?? '') ||
    indices.length !== 1 ||
    !line?.endsWith(' -->') ||
    !lines.slice(-3).includes(line)
  )
    return;
  try {
    const v2 = line.startsWith(marker2);
    const raw = JSON.parse(line.slice(v2 ? marker2.length : marker.length, -4));
    const index = v2 ? schema2.parse(raw) : schema.parse(raw);
    const rows = 'resources' in index ? index.resources : index.containers;
    if (
      index.id !== report.id ||
      Date.parse(index.at) > Date.now() ||
      new Set(rows.map((r) => r.scope)).size !== rows.length ||
      (!v2 && rows.some((r) => r.kind))
    )
      return;
    return { rows, at: index.at, digest: hash(report.text) };
  } catch {
    return;
  }
}

/** Los comprobantes se asocian al contenido y a una lectura concreta. Un
 * documento parcial, modificado o ajeno al informe no altera la secuencia. */
export function checkHistory(cwd: string, reports: LocalReport[]): Receipt[] {
  const indices = new Map(reports.map((r) => [r.id, healthIndex(r)]));
  if (!reports.length) return [];
  let folder: string, names: string[];
  try {
    folder = archiveDirectory(cwd);
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const files = names
    .flatMap((name) => {
      const id = name.split('.')[0]!;
      if (
        !indices.has(id) ||
        !/^inc_\d{8}_[a-f0-9]{16}\.[0-9a-f-]{36}\.verification\.json$/.test(name)
      )
        return [];
      const path = join(folder, name);
      try {
        return [{ id, path, time: lstatSync(path).mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.time - a.time)
    .slice(0, 160);
  const valid: z.infer<typeof receipt>[] = [];
  for (const file of files) {
    try {
      const index = indices.get(file.id);
      if (!index) continue;
      const row = receipt.parse(JSON.parse(readLocalFile(file.path, 16384)));
      if (
        row.id !== file.id ||
        row.digest !== index.digest ||
        Date.parse(row.checkedAt) > Date.now() ||
        Date.parse(row.startedAt) < Date.parse(index.at) ||
        Date.parse(row.startedAt) > Date.parse(row.checkedAt) ||
        !index.rows.some(
          (b) =>
            b.scope === row.baseline.scope &&
            b.instance === row.baseline.instance &&
            b.evidence === row.baseline.evidence &&
            b.lastCheck === row.baseline.lastCheck &&
            b.kind === row.baseline.kind,
        )
      )
        continue;
      valid.push(row);
    } catch {
      /* Un comprobante no legible no invalida otros. */
    }
  }
  const prior = new Map<string, z.infer<typeof receipt>>();
  return valid
    .sort((a, b) => a.checkedAt.localeCompare(b.checkedAt))
    .map((row) => {
      const key = row.id + '/' + row.baseline.scope;
      const last = prior.get(key);
      const relapsed =
        row.status === 'not_recovered' &&
        last?.status === 'recovered' &&
        Date.parse(last.checkedAt) <= Date.parse(row.startedAt);
      if (row.status !== 'inconclusive') prior.set(key, row);
      return { ...row, relapsed };
    });
}

export function latestChecks(cwd: string, reports: LocalReport[]) {
  const latest = new Map<string, Map<string, Receipt>>();
  for (const row of checkHistory(cwd, reports)) {
    const checks = latest.get(row.id) ?? new Map<string, Receipt>();
    checks.set(row.baseline.scope, row);
    latest.set(row.id, checks);
  }
  return latest;
}

export function healthBaseline(cwd: string, id: string, name: string, context: string) {
  return matchingBaseline(cwd, id, dockerScope('docker/' + context, name), 'docker');
}

export function matchingBaseline(
  cwd: string,
  id: string,
  scope: string,
  kind: NonNullable<Item['kind']>,
) {
  const report = readIncident(cwd, id);
  const folder = archiveDirectory(cwd);
  const index = healthIndex(report);
  if (!index)
    throw Error('Se necesita un post mortem final con una lectura de estado válida y fechada.');
  const baseline = index.rows.find((r) => r.scope === scope && (r.kind ?? 'docker') === kind);
  if (!baseline)
    throw Error(
      'El destino, el recurso y el contexto deben coincidir con una lectura inequívoca del informe.',
    );
  if (Date.parse(baseline.lastCheck) > Date.now())
    throw Error('La lectura del incidente tiene fecha futura. Comprueba los relojes.');
  const unchanged = () => {
    if (archiveDirectory(cwd) !== folder || readIncident(cwd, id).text !== report.text)
      throw Error('El informe ha cambiado durante la verificación.');
  };
  return {
    baseline,
    report,
    unchanged,
    save(data: Record<string, unknown>) {
      unchanged();
      const path = join(folder, id + '.' + randomUUID() + '.verification.json');
      const record = { ...data, id, digest: index.digest, baseline };
      receipt.parse(record);
      writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      return path;
    },
  };
}
