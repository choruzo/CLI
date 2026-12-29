import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Evidence } from './incident.js';
import type { Sample } from '../session/incident-metrics.js';
import { unitSchema } from './incident-topology.js';

// Vocabulario cerrado. Nunca se eleva una línea libre de un log a instrucción
// del sistema, ni se toma la hora escrita por el modelo como hora del fallo.
export const signalNames = {
  oom: 'terminación por falta de memoria',
  enospc: 'creación o escritura fallida por ENOSPC',
  gpuMemory: 'reserva de memoria de GPU fallida',
  missing: 'fichero o ruta ausente',
  readOnly: 'escritura rechazada por sistema de archivos de solo lectura',
  permission: 'acceso denegado en la aplicación',
  dns: 'fallo de resolución de nombres',
  timeout: 'espera agotada',
  recovery: 'mensaje de recuperación',
  failure: 'error registrado',
  probeFailure: 'última sonda de salud fallida del contenedor',
  start: 'arranque del contenedor',
  exit: 'fin del proceso del contenedor',
  podEvent: 'evento de Kubernetes',
  ram: 'RAM disponible al 10 % o menos',
  inodes: 'inodos libres al 10 % o menos',
  disk: 'espacio libre al 10 % o menos',
  cpu: 'CPU al 95 % o más',
  vram: 'VRAM al 95 % o más',
  restarts: 'aumento o acumulación de reinicios',
} as const;
export type SignalKind = keyof typeof signalNames;
export const signalKindSchema = z.enum(Object.keys(signalNames) as [SignalKind, ...SignalKind[]]);
const iso = z.string().datetime();
const withZone = z.string().datetime({ offset: true });
const signalSchema = z
  .object({
    kind: signalKindSchema,
    at: iso,
    last: iso.optional(),
    count: z.number().int().positive().max(1e9).optional(),
    sample: z.literal(true).optional(),
    peer: unitSchema.optional(),
    fileKey: z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .optional(),
    access: z.enum(['read', 'write', 'execute']).optional(),
    parents: z
      .array(z.string().regex(/^[a-f0-9]{24}$/))
      .min(1)
      .max(12)
      .optional(),
    recovered: z.literal('dns').optional(),
    source: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_@.-]{0,95}$/)
      .optional(),
  })
  .strict()
  .refine((e) => !e.last || e.last >= e.at);
export type IncidentSignal = z.infer<typeof signalSchema>;
const serviceStateSchema = z
  .object({
    unit: unitSchema,
    state: z.enum(['running', 'stopped', 'starting', 'stopping', 'failed', 'not_found', 'unknown']),
  })
  .strict();
const dockerSchema = z
  .object({
    state: z.enum(['created', 'restarting', 'running', 'removing', 'paused', 'exited', 'dead']),
    health: z.enum(['starting', 'healthy', 'unhealthy']),
    oomKilled: z.boolean().optional(),
    instance: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    lastCheck: iso.optional(),
  })
  .strict();
export const factsSchema = z
  .object({
    origin: z.string().regex(/^[a-f0-9]{24}$/),
    host: z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .optional(),
    resource: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/)
      .optional(),
    signals: z.array(signalSchema).max(10),
    // No deducir un cero de un porcentaje redondeado. Conservar solo
    // mediciones exactas y completas por montaje, sin rutas en el índice.
    volumes: z
      .array(z.tuple([z.string().regex(/^[a-f0-9]{24}$/), z.enum(['bytes', 'inodes', 'unknown'])]))
      .max(12)
      .optional(),
    service: serviceStateSchema.optional(),
    docker: dockerSchema.optional(),
    genericError: z.literal(true).optional(),
    emptyLog: z.literal(true).optional(),
    containerRead: z.enum(['inspect', 'stats', 'logs']).optional(),
    podNameDistinct: z.literal(true).optional(),
    workloadRead: z
      .enum([
        'exit',
        'unhealthy',
        'failureLog',
        'podExit',
        'notReady',
        'backoff',
        'previousFailure',
      ])
      .optional(),
    omitted: z.number().int().positive().optional(),
    invalidTime: z.literal(true).optional(),
  })
  .strict();
type Facts = z.infer<typeof factsSchema>;
type Row = Record<string, unknown>;
function rows(data: unknown): Row[] {
  return Array.isArray(data)
    ? data.filter((v) => v && typeof v === 'object' && !Array.isArray(v)).slice(0, 60)
    : [];
}

// Para los fallos de fichero, no reutilizar la experiencia de otra ruta
// explícita de la misma carga. Solo comparar lo visible en el mensaje ya
// filtrado, sin abrir ficheros ni resolver enlaces en la máquina analizada.
const shortHash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
function affectedFile(kind: SignalKind, message: unknown) {
  if (
    !['permission', 'readOnly', 'missing', 'enospc'].includes(kind) ||
    typeof message !== 'string'
  )
    return;
  const paths = Array.from(
    message.matchAll(
      /(?:^|[\s=(])(?:["']((?:\/|[a-z]:[\\/])[^"'<>|\n\r]{1,400})["']|((?:\/|[a-z]:[\\/])[\w./\\@+-]{1,400}))/gi,
    ),
    (match) => match[1] ?? match[2],
  );
  if (!paths.length) return;
  const fileKey = shortHash(JSON.stringify(paths));
  const path = paths[0];
  if (paths.length !== 1 || !path || path.length >= 400) return { fileKey };
  const index = message.indexOf(path);
  const suffix = message.slice(index + path.length);
  if (suffix && !/^["'\s:;,)]/.test(suffix)) return { fileKey };
  if (kind === 'permission') {
    // Solo una operación explícita junto a la ruta. «open» sin modo,
    // permisos declarados o sugerencias posteriores no identifican el acceso.
    const lead = message.slice(0, index).replace(/["']$/, '');
    const op =
      /(?:^|\b(?:cannot|can't|could not|failed to|unable to)\s+|\b(?:eacces|permission denied|access denied)[,:]\s+)(read|write|execute)(?: from| to)?\s+$/i
        .exec(lead)?.[1]
        ?.toLowerCase();
    if (op === 'read' || op === 'write' || op === 'execute')
      return { fileKey, access: op as 'read' | 'write' | 'execute' };
  }
  if (kind === 'enospc' && validPath(path)) {
    const parts = path.slice(1).split('/');
    if (parts.length <= 12) {
      const parents = parts.map((_, i) => shortHash('/' + parts.slice(0, i).join('/'))).reverse();
      return { fileKey, parents };
    }
  }
  return { fileKey };
}

function validPath(path: string) {
  return (
    /^\/[\w.+@-]+(?:\/[\w.+@-]+)*$/.test(path) &&
    !/(?:^|\/)\.{1,2}(?:\/|$)|^\/(?:proc|sys|dev|run)(?:\/|$)/.test(path)
  );
}

function volumes(data: Row): Facts['volumes'] {
  if (!Array.isArray(data.disks)) return;
  if (data.disks.length > 12 || data.disks.length !== rows(data.disks).length) return [];
  const result: NonNullable<Facts['volumes']> = [];
  for (const { mount, totalBytes, availableBytes, inodes, availableInodes } of rows(data.disks)) {
    // El lector de Linux puede incluir /run. Ninguna ruta admisible
    // tiene ese ancestro, así que no invalida el resto de la instantánea.
    if (mount === '/run') continue;
    if (typeof mount !== 'string' || (mount !== '/' && !validPath(mount)) || mount.length >= 200)
      return [];
    const key = shortHash(mount);
    if (result.some(([hash]) => hash === key)) return [];
    let value: 'bytes' | 'inodes' | 'unknown' = 'unknown';
    const valid = (n: unknown): n is number =>
      typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
    if (
      valid(totalBytes) &&
      valid(availableBytes) &&
      totalBytes > 0 &&
      availableBytes <= totalBytes &&
      valid(inodes) &&
      valid(availableInodes) &&
      inodes > 0 &&
      availableInodes <= inodes
    ) {
      if (availableBytes === 0 && availableInodes / inodes > 0.1) value = 'bytes';
      if (availableInodes === 0 && availableBytes / totalBytes > 0.1) value = 'inodes';
    }
    result.push([key, value]);
  }
  return result;
}

export function logCategory(message: string): SignalKind | undefined {
  if (
    /\b(?:recover(?:ed|y)|(?:has )?been restored|connection restored|timeout resolved|restablecid[oa]|recuperad[oa]|resolution OK|back to normal)\b/i.test(
      message,
    )
  )
    return 'recovery';
  if (
    /\b(?:CUDA out of memory|GPU out of memory|HIP out of memory|out of (?:device|GPU|video) memory)\b/i.test(
      message,
    )
  )
    return 'gpuMemory';
  if (
    /\b(?:oomkilled|out of memory: (?:kill|killed) process|oom-kill(?:er)?[^\n]{0,90}killed process)\b/i.test(
      message,
    )
  )
    return 'oom';
  if (/\b(?:ENOSPC|no space left on device)\b/i.test(message)) return 'enospc';
  if (/\b(?:EROFS|read-only file system)\b/i.test(message)) return 'readOnly';
  if (/\b(?:ENOENT|no such file|file not found)\b/i.test(message)) return 'missing';
  if (/\b(?:EACCES|permission denied|access denied)\b/i.test(message)) return 'permission';
  if (
    /\b(?:NXDOMAIN|DNS (?:lookup |resolution )?(?:failed|failure|timeout)|name or service not known)\b/i.test(
      message,
    )
  )
    return 'dns';
  if (/\b(?:ETIMEDOUT|timed? out|timeout)\b/i.test(message)) return 'timeout';
}

const affected: Partial<Record<Sample['values'][number][0], SignalKind>> = {
  cpuPct: 'cpu',
  freeMemoryPct: 'ram',
  freeDiskPct: 'disk',
  freeInodesPct: 'inodes',
  vramPct: 'vram',
  restarts: 'restarts',
};
function observed(sample?: Sample): IncidentSignal[] {
  const signs = new Set<SignalKind>();
  for (const [k, label, value] of sample?.values ?? []) {
    const key = affected[k];
    if (!key) continue;
    const before = sample?.previous?.values.find(([kind, l]) => kind === k && l === label)?.[2];
    if (
      k === 'restarts'
        ? before !== undefined
          ? value > before
          : value >= 3
        : k.startsWith('free')
          ? value <= 10
          : value >= 95
    )
      signs.add(key);
  }
  return sample ? [...signs].map((kind) => ({ kind, at: sample.at, sample: true })) : [];
}

/** No se infieren fechas de textos sin zona, de campos ausentes o de
 * relojes adelantados. Los intervalos de logs son primera/última ocurrencia. */
export function readSignals(
  data: Row,
  origin: string,
  resource: string | undefined,
  at: string,
  sample?: Sample,
  host?: string,
): Facts {
  const result: Facts = { origin, resource, host, signals: [] };
  if (data.tool === 'sys_inspect' && data.disks !== undefined) result.volumes = volumes(data);
  if (data.tool === 'service_status') {
    const service = serviceStateSchema.safeParse({ unit: data.service, state: data.state });
    if (service.success) result.service = service.data;
  }
  const events: IncidentSignal[] = [];
  const maxTime = Date.parse(at) + 60_000;
  function stamp(value: unknown) {
    if (typeof value !== 'string' || !value || value.startsWith('0001-')) return;
    if (
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !withZone.safeParse(value).success ||
      !Number.isFinite(Date.parse(value)) ||
      Date.parse(value) > maxTime
    ) {
      result.invalidTime = true;
      return;
    }
    return new Date(value).toISOString();
  }
  function add(kind: SignalKind, date: unknown, row?: Row) {
    const first = stamp(date);
    if (!first) return;
    const last = stamp(row?.last);
    if (row?.last && !last) return;
    if (last && last < first) {
      result.invalidTime = true;
      return;
    }
    const source =
      typeof row?.source === 'string' && /^[A-Za-z0-9][A-Za-z0-9_@.-]{0,95}$/.test(row.source)
        ? row.source
        : undefined;
    const count =
      typeof row?.count === 'number' &&
      Number.isInteger(row.count) &&
      row.count > 1 &&
      row.count <= 1e9
        ? row.count
        : undefined;
    // Solo una referencia inequívoca en un error de comunicación. No
    // convierte nombres del journal en destinos de la investigación.
    const peer =
      kind === 'timeout' && typeof row?.message === 'string'
        ? /\b(?:upstream|dependency|connecting to|waiting for|to)(?:\s*[:=]\s*|\s+)([A-Za-z0-9][A-Za-z0-9_@.-]{0,87}\.service)(?=$|[\s,;:])/i.exec(
            row.message,
          )?.[1]
        : undefined;
    const file = affectedFile(kind, row?.message);
    events.push({
      kind,
      at: first,
      ...file,
      ...(peer && unitSchema.safeParse(peer).success ? { peer } : {}),
      ...(kind === 'recovery' &&
      typeof row?.message === 'string' &&
      /\b(?:DNS|name resolution|resolution OK)\b/i.test(row.message)
        ? { recovered: 'dns' as const }
        : {}),
      ...(last && last !== first ? { last } : {}),
      ...(count ? { count } : {}),
      ...(source ? { source } : {}),
    });
  }
  if (
    data.tool === 'container_inspect' &&
    resource &&
    (data.operation === 'logs' || data.operation === 'inspect' || data.operation === 'stats')
  )
    result.containerRead = data.operation;
  if (data.tool === 'log_query' || data.operation === 'logs') {
    let generic = 0,
      failures = 0;
    for (const row of rows(data.entries)) {
      if (
        typeof row.message !== 'string' ||
        row.message.includes('[instruction-like log message withheld]')
      )
        continue;
      const kind =
        logCategory(row.message) ??
        (row.level === 'error' || row.level === 'critical' ? 'failure' : undefined);
      if (kind) add(kind, row.first, row);
      if (resource && kind && kind !== 'recovery') {
        failures++;
        if (
          kind === 'failure' &&
          /^(?:(?:error|critical|fatal|request failed|internal server error|service unavailable|health ?check failed|operation failed|[45]\d\d)\b[\s:.,-]*)+$/i.test(
            row.message.trim(),
          )
        )
          generic++;
        if (data.tool === 'container_inspect') result.workloadRead = 'failureLog';
        if (data.tool === 'k8s_inspect')
          result.workloadRead = data.previous === true ? 'previousFailure' : 'failureLog';
      }
    }
    if (result.containerRead === 'logs' && generic > 0 && failures === generic)
      result.genericError = true;
    if (result.containerRead === 'logs' && Array.isArray(data.entries) && !data.entries.length)
      result.emptyLog = true;
    if (
      typeof data.omittedGroups === 'number' &&
      Number.isSafeInteger(data.omittedGroups) &&
      data.omittedGroups > 0
    )
      result.omitted = data.omittedGroups;
  }
  if (data.tool === 'container_inspect' && data.operation === 'inspect') {
    if (resource && data.engine === 'docker' && data.health) {
      const last = rows(data.probes).at(-1);
      const docker = dockerSchema.safeParse({
        state: data.state,
        health: data.health,
        oomKilled: typeof data.oomKilled === 'boolean' ? data.oomKilled : undefined,
        instance: data.instance,
        lastCheck:
          typeof last?.exitCode === 'number' && last.exitCode !== 0 ? stamp(last.end) : undefined,
      });
      if (docker.success) {
        result.docker = docker.data;
        if (data.state === 'running' && data.health === 'unhealthy') {
          result.workloadRead = 'unhealthy';
          if (docker.data.lastCheck) add('probeFailure', docker.data.lastCheck);
        }
      }
    }
    if (
      resource &&
      data.state === 'exited' &&
      typeof data.exitCode === 'number' &&
      data.exitCode !== 0
    )
      result.workloadRead = 'exit';
    add('start', data.startedAt);
    add(data.oomKilled === true ? 'oom' : 'exit', data.finishedAt);
  }
  if (data.tool === 'k8s_inspect') {
    for (const row of rows(data.items)) {
      if (
        data.operation === 'describe' &&
        resource &&
        row.name === resource &&
        Array.isArray(row.names) &&
        row.names.length > 0 &&
        row.names.length === row.declared &&
        row.names.every((n) => typeof n === 'string' && n !== resource) &&
        row.omittedContainers === 0 &&
        rows(row.containers).every((c) => c.name !== resource)
      )
        result.podNameDistinct = true;
      if (
        resource &&
        row.name === resource &&
        rows(row.conditions).some((c) => c.type === 'Ready' && c.status === 'False')
      )
        result.workloadRead = 'notReady';
      if (data.operation === 'events') {
        if (resource && row.object === resource) {
          if (row.reason === 'BackOff') result.workloadRead = 'backoff';
          else if (row.reason === 'Unhealthy') result.workloadRead ??= 'unhealthy';
        }
        add(logCategory(String(row.reason ?? '')) ?? 'podEvent', row.last);
      }
      for (const c of rows(row.containers)) {
        if (
          resource &&
          row.name === resource &&
          (c.lastReason === 'OOMKilled' ||
            (typeof c.lastExitCode === 'number' && c.lastExitCode !== 0))
        )
          result.workloadRead = 'podExit';
        add(c.lastReason === 'OOMKilled' ? 'oom' : 'exit', c.lastFinishedAt);
      }
    }
  }
  const combined = [...observed(sample), ...events.sort((a, b) => b.at.localeCompare(a.at))];
  if (combined.length > 10) result.omitted = (result.omitted ?? 0) + combined.length - 10;
  result.signals = combined.slice(0, 10);
  return factsSchema.parse(result);
}

export interface TimelineItem extends IncidentSignal {
  id: string;
  target: string;
  workload?: string;
  resource?: string;
  host?: string;
  /** Distancia desde la primera ocurrencia anterior del mismo ámbito.
   * Nunca se resta una hora del host a una hora de muestreo local. */
  gapSeconds?: number;
}

export function timeline(reads: readonly Evidence[]): TimelineItem[] {
  const events = new Map<string, TimelineItem>();
  for (const e of reads) {
    for (const s of e.facts?.signals ?? []) {
      const resource = e.facts?.resource;
      const host = e.facts?.host;
      const key = JSON.stringify([
        e.target,
        host,
        e.workload,
        resource,
        s.kind,
        s.at,
        s.last,
        s.source,
        s.peer,
        s.fileKey,
        s.access,
        s.recovered,
        s.count,
        s.sample,
      ]);
      if (!events.has(key))
        events.set(key, { ...s, id: e.id, target: e.target, workload: e.workload, resource, host });
    }
  }
  const ordered = [...events.values()].sort(
    (a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id),
  );
  const previous = new Map<string, string>();
  for (const event of ordered) {
    if (event.sample) continue;
    const key = JSON.stringify([event.target, event.host, event.workload, event.resource]);
    const prior = previous.get(key);
    if (prior) event.gapSeconds = (Date.parse(event.at) - Date.parse(prior)) / 1000;
    previous.set(key, event.at);
  }
  return ordered;
}

export function formatSignal(s: TimelineItem) {
  const scope = [s.target, s.workload, s.resource, s.source].filter(Boolean).join(' / ');
  return [
    s.at,
    s.last ? 'última ' + s.last : undefined,
    s.count ? '×' + s.count : undefined,
    s.sample ? 'medición' : s.gapSeconds !== undefined ? '+' + s.gapSeconds + ' s' : 'evento',
    scope,
    signalNames[s.kind],
    s.id,
  ]
    .filter(Boolean)
    .join(' · ');
}
