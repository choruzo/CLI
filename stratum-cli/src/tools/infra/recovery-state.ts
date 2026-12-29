import { z } from 'zod';
import { instanceFor } from '../../session/incident-identity.js';
import { dnsLabel } from './workloads.js';

const service = z.object({
  service: z.string(),
  manager: z.enum(['systemd', 'windows', 'launchd']),
  state: z.string(),
  detail: z.string().nullable().optional(),
  pid: z.number().int().positive().nullable(),
  restarts: z.number().int().nonnegative().nullable().optional(),
  invocation: z.string().optional(),
});
const container = z.object({
  name: dnsLabel,
  initOnly: z.boolean().optional(),
  exitCode: z.number().int().nullable().optional(),
  startedAt: z.string().datetime({ offset: true }).optional(),
  ready: z.boolean().nullable(),
  state: z.string().nullable(),
  restarts: z.number().int().nonnegative(),
});
const pod = z.object({
  name: z.string(),
  uid: z.string().min(1).max(128),
  phase: z.string(),
  deleting: z.boolean(),
  conditions: z.array(
    z.object({ type: z.string(), status: z.string(), changed: z.string().nullable().optional() }),
  ),
  names: z.array(dnsLabel).min(1).max(10),
  declared: z.number().int().positive().max(10),
  containers: z.array(container).min(1).max(10),
  omittedContainers: z.literal(0),
});

export interface State {
  health: string;
  up: boolean;
  process: string;
  restarts?: number;
  containers?: string[];
  uid?: string;
}

/** Un cambio de proceso dentro de la ventana impide atribuir sus registros al
 * mismo servicio estable. Los reinicios anteriores los conserva el informe. */
export function serviceState(data: unknown, name: string, instance: string): State | undefined {
  const result = service.safeParse(data);
  if (!result.success) return;
  const s = result.data;
  if (
    s.service !== name ||
    instanceFor(s.manager, name) !== instance ||
    !['running', 'failed', 'stopped', 'starting', 'stopping'].includes(s.state)
  )
    return;
  const up = s.state === 'running';
  if (up && !s.pid) return;
  if (
    up &&
    s.manager === 'systemd' &&
    (s.restarts == null || !s.invocation?.match(/^[0-9a-f]{32}$/i))
  )
    return;
  return {
    health: s.state,
    up: up && (s.manager !== 'systemd' || s.detail === 'running'),
    process: JSON.stringify([s.manager, s.pid, s.invocation, s.restarts]),
    restarts: s.restarts ?? undefined,
  };
}

export function podState(data: unknown, name: string, instance: string): State | undefined {
  const result = z.object({ total: z.literal(1), items: z.tuple([pod]) }).safeParse(data);
  if (!result.success) return;
  const p = result.data.items[0];
  const ready = p.conditions.filter((c) => c.type === 'Ready');
  const byName = new Map(p.containers.filter((c) => !c.initOnly).map((c) => [c.name, c]));
  if (
    p.name !== name ||
    instanceFor('pod', p.uid) !== instance ||
    p.deleting ||
    p.declared !== p.names.length ||
    new Set(p.names).size !== p.declared ||
    byName.size !== p.declared ||
    new Set(p.containers.map((c) => c.name)).size !== p.containers.length ||
    p.containers.some((c) => c.startedAt && Date.parse(c.startedAt) > Date.now()) ||
    p.names.some((n) => !byName.has(n)) ||
    ready.length !== 1 ||
    !['True', 'False'].includes(ready[0]!.status) ||
    !['Pending', 'Running', 'Failed', 'Succeeded'].includes(p.phase)
  )
    return;
  const up =
    p.phase === 'Running' &&
    ready[0]!.status === 'True' &&
    p.containers.every((c) => !c.initOnly || (c.state === 'terminated' && c.exitCode === 0)) &&
    p.names.every((n) => byName.get(n)!.state === 'running' && byName.get(n)!.ready === true);
  const counters = p.containers.map((c) => [c.name, c.restarts, c.startedAt]).sort();
  return {
    health: up ? 'Ready' : 'NotReady',
    up,
    uid: p.uid,
    containers: p.names,
    restarts: p.containers.reduce((sum, c) => sum + c.restarts, 0),
    process: JSON.stringify([p.uid, ready[0]!.changed, counters]),
  };
}

const events = z.object({
  total: z.number().int().nonnegative(),
  items: z
    .array(
      z.object({
        object: z.string(),
        objectKind: z.string().nullable(),
        uid: z.string().nullable(),
        type: z.string(),
        reason: z.string().nullable(),
        last: z.string().datetime({ offset: true }),
      }),
    )
    .max(40),
});

// Un nombre puede haber pertenecido a otro pod. Un aviso sin UID en la
// ventana actual impide verificar, nunca se atribuye al pod por su nombre.
export function checkEvents(data: unknown, name: string, uid: string, since: number, now: number) {
  const result = events.safeParse(data);
  if (!result.success || result.data.total !== result.data.items.length) return 'incomplete';
  for (const event of result.data.items) {
    if (event.object !== name) return 'incomplete';
    const at = Date.parse(event.last);
    if (at > now) return 'incomplete';
    if (at < since || (event.objectKind && event.objectKind !== 'Pod')) continue;
    if (!event.uid || !event.objectKind) return 'incomplete';
    if (event.uid !== uid) continue;
    if (
      event.type === 'Warning' ||
      /^(?:BackOff|Unhealthy|Killing|Failed\w*|OOMKilled|Evicted)$/.test(event.reason ?? '')
    )
      return 'failed';
    if (event.type !== 'Normal') return 'incomplete';
  }
  return 'passed';
}
