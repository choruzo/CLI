import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Incident } from '../agent/incident.js';
import { archiveDirectory, readLocalFile, type LocalReport } from './incident-archive.js';

const marker = '<!-- stratum-health-v1 ';
const idSchema = z.string().regex(/^inc_\d{8}_[a-f0-9]{16}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const item = z
  .object({
    scope: digest,
    instance: digest,
    evidence: z.string().regex(/^E[1-9]\d{0,8}$/),
    lastCheck: z.string().datetime(),
  })
  .strict();
const schema = z
  .object({
    id: idSchema,
    at: z.string().datetime(),
    containers: z.array(item).min(1).max(4),
  })
  .strict();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const scope = (workload: string, name: string) => hash(JSON.stringify([workload, name]));
const receipt = z.object({
  id: idSchema,
  digest,
  baseline: item,
  checkedAt: z.string().datetime(),
  status: z.enum(['recovered', 'not_recovered', 'inconclusive']),
});
type Receipt = z.infer<typeof receipt>;

/** Un barrido acotado y solo datos tipados. Los recibos locales no se
 * convierten en soluciones ni en órdenes para el agente. */
export function latestChecks(cwd: string, reports: LocalReport[]) {
  const latest = new Map<string, Map<string, Receipt>>();
  if (!reports.length) return latest;
  const hashes = new Map(reports.map((r) => [r.id, hash(r.text)]));
  let folder: string, names: string[];
  try {
    folder = archiveDirectory(cwd);
    names = readdirSync(folder);
  } catch {
    return latest;
  }
  const files = names
    .flatMap((name) => {
      const id = name.split('.')[0]!;
      if (
        !hashes.has(id) ||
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
  for (const file of files) {
    try {
      const row = receipt.parse(JSON.parse(readLocalFile(file.path, 16384)));
      if (
        row.id !== file.id ||
        row.digest !== hashes.get(file.id) ||
        Date.parse(row.checkedAt) > Date.now()
      )
        continue;
      const checks = latest.get(file.id) ?? new Map<string, Receipt>();
      const prior = checks.get(row.baseline.scope);
      if (!prior || row.checkedAt > prior.checkedAt) checks.set(row.baseline.scope, row);
      latest.set(file.id, checks);
    } catch {
      /* Un recibo parcial, incompatible o enlazado no invalida otros. */
    }
  }
  return latest;
}

// Índice de observaciones, no de permisos. El operador selecciona la carga y
// el contexto. Ningún texto del informe se usa para formar una orden.
export function healthFooter(incident: Incident) {
  const end = incident.entries.at(-1);
  if (!end || !['close', 'inconclusive'].includes(end.action)) return '';
  const containers = new Map<string, z.infer<typeof item>>();
  const ambiguous = new Set<string>();
  for (const { evidence: e } of incident.entries) {
    if (
      e?.tool !== 'container_inspect' ||
      e.target !== 'local' ||
      !e.workload?.startsWith('docker/') ||
      !e.facts?.resource ||
      e.facts.containerRead !== 'inspect'
    )
      continue;
    const key = scope(e.workload, e.facts.resource);
    const d = e.facts.docker;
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
    const prior = containers.get(key);
    if (prior && prior.instance !== d.instance) ambiguous.add(key);
    if (!prior || d.lastCheck > prior.lastCheck)
      containers.set(key, {
        scope: key,
        instance: d.instance,
        evidence: e.id,
        lastCheck: d.lastCheck,
      });
  }
  for (const key of ambiguous) containers.delete(key);
  const index = schema.safeParse({
    id: incident.id,
    at: end.at,
    containers: [...containers.values()],
  });
  return index.success ? marker + JSON.stringify(index.data) + ' -->' : '';
}

export function healthBaseline(cwd: string, id: string, name: string, context: string) {
  if (!idSchema.safeParse(id).success) throw Error('Identificador de incidente inválido.');
  const folder = archiveDirectory(cwd);
  const file = join(folder, id + '.md');
  const text = readLocalFile(file);
  const lines = text.trimEnd().split(/\r?\n/);
  const indices = lines.filter((line) => line.startsWith(marker));
  if (
    lines[0] !== '# Incidente ' + id ||
    !/^\*\*(?:Cerrado con evidencia|Inconcluso)\*\*/.test(lines[2] ?? '') ||
    indices.length !== 1 ||
    !indices[0]!.endsWith(' -->') ||
    !lines.slice(-3).includes(indices[0]!)
  )
    throw Error(
      'Se necesita un informe final con una lectura Docker local unhealthy y una sonda fechada.',
    );
  let index: z.infer<typeof schema>;
  try {
    index = schema.parse(JSON.parse(indices[0]!.slice(marker.length, -4)));
  } catch {
    throw Error('Índice de salud ilegible.');
  }
  const matches = index.containers.filter((c) => c.scope === scope('docker/' + context, name));
  if (index.id !== id || matches.length !== 1)
    throw Error(
      'El contenedor y el contexto deben coincidir con una lectura inequívoca del informe.',
    );
  const baseline = matches[0]!;
  if (Math.max(Date.parse(index.at), Date.parse(baseline.lastCheck)) > Date.now())
    throw Error('Las fechas del incidente son futuras. Comprueba los relojes.');
  return {
    baseline,
    save(data: Record<string, unknown>) {
      if (archiveDirectory(cwd) !== folder || readLocalFile(file) !== text)
        throw Error('El informe ha cambiado durante la verificación.');
      const path = join(folder, id + '.' + randomUUID() + '.verification.json');
      const record = { ...data, id, digest: hash(text), baseline };
      writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      return path;
    },
  };
}
