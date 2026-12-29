import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { z } from 'zod';
import type { StratumConfig, SSHHostConfig } from '../config/schema.js';
import type { Evidence } from '../agent/incident.js';
import { KnownHostsStore } from '../tools/ssh/known-hosts.js';

export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const resourceKind = z.enum(['docker', 'service', 'pod']);
export const healthMark = z
  .object({
    kind: resourceKind,
    scope: digest,
    instance: digest,
    state: z.enum(['failure', 'running', 'ambiguous']),
  })
  .strict();
type Mark = z.infer<typeof healthMark>;
export interface Subject {
  kind: Mark['kind'];
  target: string;
  name: string;
  context?: string;
  namespace?: string;
}

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const dockerScope = (workload: string, name: string) =>
  hash(JSON.stringify([workload, name]));

// La selección siempre procede del operador. El índice solo permite compararla
// con la observación original. No guardar nombres de usuario, hosts o huellas SSH.
export function subjectScope(subject: Subject, config: StratumConfig) {
  const { kind, target, name, context, namespace } = subject;
  if (kind === 'docker' && target === 'local') return dockerScope('docker/' + context, name);
  const route: unknown[] = [];
  if (target === 'local') route.push(hostname());
  else {
    let alias: string | undefined = target.slice(4);
    for (let depth = 0; alias && depth < 3; depth++) {
      const host: SSHHostConfig | undefined = config.ssh?.hosts[alias];
      if (!host || host.hostKeyPolicy === 'insecure')
        throw Error('Se requiere un alias SSH con identidad verificada.');
      const pin =
        host.hostKeyPolicy === 'strict'
          ? host.hostKeyHash
          : new KnownHostsStore().read(alias)?.fingerprint;
      if (!pin) throw Error('Falta verificar la clave del servidor SSH.');
      route.push([alias, host.host, host.port, host.user, pin]);
      alias = host.jumpHost;
    }
    if (alias) throw Error('Ruta SSH no válida.');
  }
  return hash(JSON.stringify([kind, target, route, name, context, namespace]));
}

export function instanceFor(manager: string, name: string) {
  return hash(JSON.stringify([manager, name]));
}

const podStatus = z.object({
  name: z.string(),
  uid: z.string().min(1).max(128),
  phase: z.string(),
  deleting: z.boolean().optional(),
  conditions: z.array(z.object({ type: z.string(), status: z.string() })).optional(),
  containers: z.array(
    z.object({
      initOnly: z.boolean().optional(),
      exitCode: z.number().int().nullable().optional(),
      ready: z.boolean().nullable(),
      state: z.string().nullable(),
      restarts: z.number().nullable(),
      lastExitCode: z.number().nullable().optional(),
    }),
  ),
});
const manager = z.enum(['systemd', 'windows', 'launchd']);

// Solo lecturas nombradas. Un mensaje del registro o una lista de recursos no
// pueden elegir por sí solos la carga que se comprobará después.
export function captureHealth(
  e: Evidence,
  data: Record<string, unknown>,
  input: Record<string, unknown>,
  config: StratumConfig,
): Mark | undefined {
  const target = e.target;
  const name = input.name;
  if (
    e.tool === 'service_status' &&
    typeof input.service === 'string' &&
    data.service === input.service
  ) {
    const m = manager.safeParse(data.manager);
    if (!m.success) return;
    return {
      kind: 'service',
      scope: subjectScope({ kind: 'service', target, name: input.service }, config),
      instance: instanceFor(m.data, input.service),
      state:
        data.state === 'failed' || data.state === 'stopped'
          ? 'failure'
          : data.state === 'running'
            ? 'running'
            : 'ambiguous',
    };
  }
  if (typeof name !== 'string' || typeof data.context !== 'string' || !e.workload) return;
  if (
    e.tool === 'container_inspect' &&
    data.engine === 'docker' &&
    data.operation === 'inspect' &&
    target !== 'local'
  ) {
    const d = e.facts?.docker;
    return {
      kind: 'docker',
      scope: subjectScope({ kind: 'docker', target, name, context: data.context }, config),
      instance: d?.instance ?? hash('missing'),
      state:
        d?.instance && d.state === 'running' && d.health === 'unhealthy' && d.lastCheck
          ? 'failure'
          : 'ambiguous',
    };
  }
  if (
    e.tool !== 'k8s_inspect' ||
    data.engine !== 'kubernetes' ||
    !['describe', 'pods'].includes(String(data.operation)) ||
    typeof data.namespace !== 'string'
  )
    return;
  const parsed = z.tuple([podStatus]).safeParse(data.items);
  const pod = parsed.success ? parsed.data[0] : undefined;
  const failed =
    pod &&
    pod.name === name &&
    !pod.deleting &&
    (pod.phase === 'Failed' ||
      pod.conditions?.some((c) => c.type === 'Ready' && c.status === 'False') ||
      pod.containers.some((c) =>
        c.initOnly
          ? c.state === 'terminated' && !!c.exitCode
          : c.ready === false || (c.restarts && c.lastExitCode),
      ));
  return {
    kind: 'pod',
    scope: subjectScope(
      { kind: 'pod', target, name, context: data.context, namespace: data.namespace },
      config,
    ),
    instance: instanceFor('pod', pod?.uid ?? ''),
    state: failed ? 'failure' : 'ambiguous',
  };
}
