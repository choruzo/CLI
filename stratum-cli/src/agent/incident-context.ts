import { z } from 'zod';
import type { Evidence, Incident } from './incident.js';
import type { IncidentSignal } from './incident-signals.js';
import type { SignalAnchor } from '../session/incident-knowledge.js';

export const condition = z.enum(['read', 'write', 'execute', 'bytes', 'inodes']);
export type Condition = z.infer<typeof condition>;
export const conditionName = {
  read: 'lectura denegada',
  write: 'escritura denegada',
  execute: 'ejecución denegada',
  bytes: 'sin bytes disponibles y con inodos libres',
  inodes: 'sin inodos disponibles y con bytes libres',
} as const;
export const distinction = z
  .object({
    value: condition,
    evidence: z.string().regex(/^E[1-9]\d{0,8}$/),
    volume: z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .optional(),
  })
  .strict();
export type Distinction = z.infer<typeof distinction>;

export const check = z.enum(['disks', 'resources', 'gpu', 'stats']);
export type Check = z.infer<typeof check>;
export const checkNames: Record<Check, string> = {
  disks: 'sys_inspect · discos e inodos',
  resources: 'sys_inspect · CPU y RAM',
  gpu: 'sys_inspect · GPU',
  stats: 'container_inspect · estadísticas',
};
export const checksSchema = z
  .object({
    used: z.array(check).max(4),
    ruledOut: z.array(check).max(4),
  })
  .strict()
  .refine((c) => new Set([...c.used, ...c.ruledOut]).size === c.used.length + c.ruledOut.length);
export type Checks = z.infer<typeof checksSchema>;

function nearby(r: Evidence, log: Evidence, observedAt: string) {
  return (
    r.target === log.target &&
    !!log.facts?.host &&
    r.facts?.host === log.facts.host &&
    Math.abs(Date.parse(r.at) - Date.parse(observedAt)) <= 300000
  );
}

/** Una medición parcial también puede justificar una abstención. No
 * confundir un cero observado en bytes con inodos disponibles. */
export function diskReading(event: IncidentSignal, log: Evidence, reads: Evidence[]) {
  if (event.kind !== 'enospc' || !event.parents || log.tool !== 'log_query' || !log.serviceFailure)
    return;
  return reads
    .filter(
      (r) =>
        r.tool === 'sys_inspect' &&
        nearby(r, log, event.last ?? event.at) &&
        r.facts?.volumes?.some(([mount]) => event.parents!.includes(mount)),
    )
    .at(-1)?.id;
}

/** Dos señales con el mismo mecanismo y la misma ruta pueden corresponder
 * a operaciones o recursos distintos. Conservar la E que lo distingue. */
export function distinguish(
  event: IncidentSignal,
  log: Evidence,
  reads: Evidence[],
): Distinction | undefined {
  if (event.kind === 'permission' && event.access && event.fileKey)
    return { value: event.access, evidence: log.id };
  if (
    event.kind !== 'enospc' ||
    !event.parents ||
    !event.fileKey ||
    log.tool !== 'log_query' ||
    !log.serviceFailure
  )
    return;
  // Los montajes del propio host no describen el sistema de archivos de
  // un contenedor. Elegir el montaje más específico, nunca el más lleno.
  let found: Distinction | undefined;
  for (const r of reads) {
    if (r.tool !== 'sys_inspect' || !r.facts?.volumes || !nearby(r, log, event.last ?? event.at))
      continue;
    const volumes = new Map(r.facts.volumes);
    const volume = event.parents.find((p) => volumes.has(p));
    if (!volume) return;
    const value = volumes.get(volume);
    if (
      !value ||
      value === 'unknown' ||
      (found && (found.volume !== volume || found.value !== value))
    )
      return;
    found = { value, evidence: r.id, volume };
  }
  return found;
}

function measured(r: Evidence, log: Evidence) {
  const keys = new Set(r.sample?.values.map(([k]) => k));
  const result: Check[] = [];
  if (r.tool === 'sys_inspect' && log.tool === 'log_query' && log.serviceFailure) {
    if (keys.has('freeMemoryPct') && keys.has('cpuPct')) result.push('resources');
    if (keys.has('vramPct')) result.push('gpu');
    if (keys.has('freeDiskPct') && keys.has('freeInodesPct')) result.push('disks');
  }
  if (
    log.facts?.containerRead === 'logs' &&
    r.facts?.containerRead === 'stats' &&
    r.facts.origin === log.facts?.origin &&
    keys.has('containerMemoryPct')
  )
    result.push('stats');
  return result;
}

const pressure = { resources: 'ram', gpu: 'vram' } as const;
function supports(check: Check, r: Evidence, anchor: SignalAnchor) {
  if (check === 'disks') return anchor.context?.evidence === r.id;
  if (check === 'stats') return false;
  const mechanism = check === 'resources' ? 'oom' : 'gpuMemory';
  return (
    anchor.kind === mechanism &&
    r.facts?.signals.some((s) => s.sample && s.kind === pressure[check])
  );
}

/** Atribuir una comprobación solo por su lectura tipada y su vínculo con
 * una hipótesis. No memorizar órdenes, argumentos ni conclusiones libres. */
export function checkHistory(
  incident: Incident,
  anchor: SignalAnchor,
  hypothesis: string,
): Checks | undefined {
  const log = incident.entries.find((e) => e.evidence?.id === anchor.reading)?.evidence;
  if (!log) return;
  const used = new Set<Check>(),
    ruledOut = new Set<Check>();
  const refuted = new Set(
    incident.entries.filter((e) => e.action === 'refute').map((e) => e.hypothesis),
  );
  const confirmed = new Set(
    incident.entries.filter((e) => e.action === 'confirm').map((e) => e.hypothesis),
  );
  const assigned = new Set(
    incident.entries.filter((e) => confirmed.has(e.hypothesis)).map((e) => e.evidence?.id),
  );
  for (const e of incident.entries) {
    const r = e.evidence;
    if (!r || !nearby(r, log, anchor.observedAt) || r.facts?.invalidTime || r.facts?.omitted)
      continue;
    const checks = measured(r, log);
    for (const key of checks) {
      if (e.hypothesis === hypothesis && supports(key, r, anchor)) used.add(key);
      // Descartar una hipótesis no implica que la lectura sea prescindible.
      // Solo señalar comprobaciones aisladas, repetidas y sin presión observada.
      if (
        confirmed.size === 1 &&
        refuted.has(e.hypothesis) &&
        !assigned.has(r.id) &&
        checks.length === 1 &&
        !r.facts?.signals.length &&
        r.sample?.values.every(([k, , v]) =>
          k.startsWith('free') ? v > 10 : k.endsWith('Pct') ? v < 95 : false,
        )
      )
        ruledOut.add(key);
    }
  }
  for (const key of used) ruledOut.delete(key);
  if (used.size || ruledOut.size) return { used: [...used], ruledOut: [...ruledOut] };
}
