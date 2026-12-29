import { createHash } from 'node:crypto';
import { z } from 'zod';
import { cleanText, observation, targetField, type Data, type Reader } from './observation.js';
import { parseFiles, summarizeLogs } from './logs.js';

export const contextField = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_./:@-]*$/);
export const nameField = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
export const dnsLabel = z
  .string()
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const common = {
  target: targetField,
  context: contextField
    .optional()
    .describe('Expected active context. A mismatch stops the read. Never switches contexts.'),
  limit: z.number().int().min(1).max(40).default(15),
  minutes: z
    .number()
    .int()
    .min(1)
    .max(10080)
    .optional()
    .describe('Log window in minutes, default 30.'),
};

const containerSchema = z
  .object({
    ...common,
    engine: z.enum(['docker', 'podman']).default('docker'),
    operation: z.enum(['context', 'list', 'inspect', 'stats', 'logs']),
    name: nameField
      .optional()
      .describe('Container name or ID. Required for inspect, stats and logs.'),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (!!p.name !== ['inspect', 'stats', 'logs'].includes(p.operation))
      ctx.addIssue({ code: 'custom', message: 'Specify name for inspect, stats and logs only.' });
    if (p.minutes && p.operation !== 'logs')
      ctx.addIssue({ code: 'custom', message: 'minutes is for logs only.' });
  });

export const kubeSchema = z
  .object({
    ...common,
    operation: z.enum(['context', 'pods', 'deployments', 'services', 'events', 'describe', 'logs']),
    namespace: dnsLabel.optional().describe('Defaults to the namespace of the active context.'),
    name: z
      .string()
      .max(253)
      .regex(/^[a-z0-9][a-z0-9.-]*$/)
      .optional()
      .describe('Pod for describe/logs. Optional object name for events or get.'),
    container: dnsLabel.optional(),
    previous: z
      .boolean()
      .optional()
      .describe('Previous instance of a restarted container, logs only.'),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (
      (['describe', 'logs'].includes(p.operation) && !p.name) ||
      (p.operation === 'context' && (p.namespace || p.name))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Use a pod name for describe/logs. Omit name and namespace for context.',
      });
    if (p.operation !== 'logs' && (p.minutes || p.container || p.previous !== undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'minutes, container and previous are only for logs.',
      });
  });

// No se interpolan cadenas de logs ni nombres libres. El binario y las opciones
// son internos. Cada valor variable pasa antes por una lista positiva cerrada.
async function run(reader: Reader, command: string) {
  const windows = (await reader.platform()) === 'win32';
  const suffix = windows && !reader.local ? '; if (-not $?) { exit 1 }' : '';
  const result = await reader.command(command + suffix, { windows });
  return result;
}

function checkContext(raw: string, expected?: string) {
  const actual = raw.trim();
  if (!contextField.safeParse(actual).success)
    throw new Error('No supported active context. Check the CLI configuration.');
  if (expected && expected !== actual)
    throw new Error(
      'Active context mismatch. No workload was queried. Verify with operation=context.',
    );
  return actual;
}

function logs(stdout: string, stderr: string, minutes: number, limit: number, reader: Reader) {
  const batch = parseFiles([stdout, stderr], Date.now(), minutes, reader.verifying);
  if (!batch.events.length && batch.unparsed) throw new Error('No usable timestamped logs.');
  if (batch.events.length >= 500) batch.warnings.push('Only the last 500 lines were read.');
  return { minutes, ...summarizeLogs(batch, undefined, limit, (s) => cleanText(s, reader.config)) };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Invalid or incomplete CLI JSON. Narrow the request.');
  }
}
function rows(value: unknown): Data[] {
  return Array.isArray(value)
    ? value.filter((v): v is Data => !!v && typeof v === 'object' && !Array.isArray(v))
    : [];
}
function obj(value: unknown): Data {
  return rows([value])[0] ?? {};
}
function short(value: unknown, length = 160) {
  return typeof value === 'string' ? value.slice(0, length) : null;
}
function numeric(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return typeof value === 'string' && /^\d+(\.\d+)?%?$/.test(value)
    ? Number.parseFloat(value)
    : null;
}

export function localDockerEndpoint(endpoint: string) {
  return (
    /^unix:\/\/\/(?!\/)\S+$/.test(endpoint) || /^npipe:\/\/\/\/\.\/pipe\/[\w.-]+$/i.test(endpoint)
  );
}

// Docker mantiene un historial corto. Proyectar exclusivamente las fechas
// y el resultado de las dos últimas sondas, nunca su texto ni su comando.
function probes(rows: string[]) {
  return rows.slice(-2).flatMap((row) => {
    const [start, end, exit] = row.split('=');
    if (
      !start ||
      !end ||
      !/^-?\d+$/.test(exit ?? '') ||
      !Number.isFinite(Date.parse(start)) ||
      !Number.isFinite(Date.parse(end)) ||
      Date.parse(start) > Date.parse(end)
    )
      return [];
    return [
      {
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        exitCode: Number(exit),
      },
    ];
  });
}

// El puente SSH del laboratorio solo admite esta proyección exacta.
const stateFields =
  '{{.Id}}|{{.Name}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.RestartCount}}|{{.State.StartedAt}}|{{.State.FinishedAt}}';
export const dockerStateFields =
  stateFields +
  '|{{with index .State "Health"}}{{.Status}}{{range .Log}}|{{.Start}}={{.End}}={{.ExitCode}}{{end}}{{end}}';

export const containerInspectTool = observation(
  'container_inspect',
  'Read Docker or Podman on the target. List containers, inspect state/exit/OOM/restarts, get a stats snapshot or grouped timestamped logs. Use the same name and engine for corroboration. No changes.',
  containerSchema,
  async ({ engine, operation, context: expected, name, minutes = 30, limit }, reader) => {
    const docker = engine === 'docker';
    const current = await run(
      reader,
      docker ? 'docker context show' : "podman info --format '{{.Host.Hostname}}'",
    );
    const context = checkContext(current.stdout, expected);
    const meta = { engine, context, operation, ...(name ? { name } : {}) };
    if (operation === 'context') {
      if (!docker || (!reader.local && !reader.verifying)) return meta;
      const { stdout } = await run(
        reader,
        `docker context inspect '${context}' --format '{{.Endpoints.docker.Host}}'`,
      );
      return { ...meta, localSocket: localDockerEndpoint(stdout.trim()) };
    }
    // Docker permite fijar un contexto nombrado sin mutar el del usuario.
    // El contexto default puede venir de DOCKER_HOST y forzarlo cambiaría el daemon.
    const cli = docker && context !== 'default' ? `docker --context '${context}'` : engine;
    if (operation === 'logs') {
      const result = await run(
        reader,
        `${cli} logs --timestamps --tail 500 --since ${minutes}m ${name}`,
      );
      return { ...meta, ...logs(result.stdout, result.stderr, minutes, limit, reader) };
    }
    if (operation === 'inspect') {
      // La salida no incluye Env, Cmd, Mounts, etiquetas ni el texto de Health.Log.
      const fields = docker ? dockerStateFields : stateFields;
      const result = await run(reader, `${cli} container inspect --format '${fields}' ${name}`);
      const [id, container, state, exit, oom, count, started, finished, health, ...checks] =
        result.stdout.trim().split('|');
      if (!id || !state || !container || !finished) throw new Error('Incomplete container state.');
      return {
        ...meta,
        id: id.slice(0, 12),
        name: container.replace(/^\//, ''),
        state,
        exitCode: numeric(exit),
        oomKilled: oom === 'true' ? true : oom === 'false' ? false : null,
        restarts: numeric(count),
        health: health || null,
        ...(docker && /^[a-f0-9]{64}$/.test(id) && health
          ? {
              instance: createHash('sha256').update(id).digest('hex'),
              probes: probes(checks),
            }
          : {}),
        startedAt: started,
        finishedAt: finished.startsWith('0001-') ? null : finished,
      };
    }
    if (operation === 'stats') {
      const raw = parseJson(
        (await run(reader, `${cli} stats --no-stream --format json ${name}`)).stdout,
      );
      const row = obj(Array.isArray(raw) ? raw[0] : raw);
      if (!Object.keys(row).length) throw new Error('No container statistics available.');
      return {
        ...meta,
        id: short(row.ID ?? row.id ?? row.container_id, 12),
        cpuPct: numeric(row.CPUPerc ?? row.cpu_percent),
        memoryPct: numeric(row.MemPerc ?? row.mem_percent),
        memory: short(row.MemUsage ?? row.mem_usage),
        pids: numeric(row.PIDs ?? row.pids),
      };
    }
    const result = await run(reader, `${cli} ps --all --format json`);
    const raw = result.stdout.trim();
    const items = rows(
      raw.startsWith('[') ? parseJson(raw) : raw.split(/\r?\n/).filter(Boolean).map(parseJson),
    );
    return {
      ...meta,
      total: items.length,
      items: items.slice(0, limit).map((r) => ({
        id: short(r.ID ?? r.Id, 12),
        name: short(Array.isArray(r.Names) ? r.Names[0] : r.Names),
        image: short(r.Image),
        state: short(r.State),
        status: short(r.Status),
      })),
    };
  },
);

function podContainer(value: Data, spec: Data) {
  const state = obj(value.state);
  const last = obj(obj(value.lastState).terminated);
  const current = obj(state.waiting ?? state.terminated ?? state.running);
  const init = rows(spec.initContainers).find((c) => c.name === value.name);
  const resources = obj(
    [...rows(spec.initContainers), ...rows(spec.containers)].find((c) => c.name === value.name)
      ?.resources,
  );
  const limits = obj(resources.limits);
  const requests = obj(resources.requests);
  // Solo cantidades de CPU y RAM. Ningún campo de entorno, volumen o imagen.
  const quantity = (v: unknown) =>
    typeof v === 'string' && /^[\d.]+[A-Za-z]{0,2}$/.test(v) ? short(v, 30) : null;
  return {
    name: short(value.name),
    ...(init && init.restartPolicy !== 'Always' ? { initOnly: true } : {}),
    ...(state.running && typeof current.startedAt === 'string'
      ? { startedAt: short(current.startedAt, 40) }
      : {}),
    ready: typeof value.ready === 'boolean' ? value.ready : null,
    memoryLimit: quantity(limits.memory),
    memoryRequest: quantity(requests.memory),
    cpuLimit: quantity(limits.cpu),
    cpuRequest: quantity(requests.cpu),
    restarts: numeric(value.restartCount),
    state: state.waiting
      ? 'waiting'
      : state.terminated
        ? 'terminated'
        : state.running
          ? 'running'
          : null,
    reason: short(current.reason),
    exitCode: numeric(current.exitCode),
    lastReason: short(last.reason),
    lastExitCode: numeric(last.exitCode),
    ...(typeof last.finishedAt === 'string' ? { lastFinishedAt: short(last.finishedAt, 40) } : {}),
  };
}

/** Proyección explícita. Ni spec.containers.env ni anotaciones o Secret se devuelven. */
export function projectKube(operation: string, raw: string, limit: number): Data {
  const result = obj(parseJson(raw));
  const items = Array.isArray(result.items)
    ? rows(result.items)
    : obj(result.metadata).name
      ? [result]
      : null;
  if (!items) throw new Error('Incomplete Kubernetes response.');
  if (operation === 'events') items.sort((a, b) => eventTime(b).localeCompare(eventTime(a)));
  return {
    total: items.length,
    items: items.slice(0, limit).map((row) => {
      const meta = obj(row.metadata),
        status = obj(row.status),
        spec = obj(row.spec);
      const name = short(meta.name);
      if (operation === 'events')
        return {
          object: short(obj(row.involvedObject ?? row.regarding).name),
          uid: short(obj(row.involvedObject ?? row.regarding).uid, 128),
          objectKind: short(obj(row.involvedObject ?? row.regarding).kind, 80),
          type: short(row.type),
          reason: short(row.reason),
          count: numeric(row.count ?? obj(row.series).count) ?? 1,
          last: eventTime(row),
          message: short(row.message ?? row.note, 360),
        };
      if (operation === 'deployments')
        return {
          name,
          desired: numeric(spec.replicas),
          ready: numeric(status.readyReplicas),
          available: numeric(status.availableReplicas),
          updated: numeric(status.updatedReplicas),
        };
      if (operation === 'services')
        return {
          name,
          type: short(spec.type),
          ports: rows(spec.ports)
            .slice(0, 10)
            .map((p) => ({ port: numeric(p.port), protocol: short(p.protocol) })),
        };
      const containers = [...rows(status.initContainerStatuses), ...rows(status.containerStatuses)];
      // Los sidecars nativos figuran entre los initContainers, pero permanecen
      // activos y deben tener su propia comprobación de disponibilidad y logs.
      const active = [
        ...rows(spec.containers),
        ...rows(spec.initContainers).filter((c) => c.restartPolicy === 'Always'),
      ];
      // Solo la referencia marcada como controladora. Un nombre de pod no
      // identifica un StatefulSet ni el propietario de un ReplicaSet.
      const owner = rows(meta.ownerReferences).find((o) => o.controller === true);
      return {
        name,
        uid: short(meta.uid, 128),
        deleting: !!meta.deletionTimestamp,
        phase: short(status.phase),
        reason: short(status.reason),
        node: short(spec.nodeName),
        controller:
          owner && typeof owner.kind === 'string' && typeof owner.name === 'string'
            ? { kind: short(owner.kind, 63), name: short(owner.name, 253) }
            : null,
        containers: containers.slice(0, 10).map((c) => podContainer(c, spec)),
        omittedContainers: Math.max(0, containers.length - 10),
        ...(operation === 'describe'
          ? {
              names: active.slice(0, 10).map((c) => short(c.name, 63)),
              declared: active.length,
              conditions: rows(status.conditions)
                .slice(0, 12)
                .map((c) => ({
                  type: short(c.type),
                  status: short(c.status),
                  reason: short(c.reason),
                  changed: short(c.lastTransitionTime),
                })),
            }
          : {}),
      };
    }),
  };
}
function eventTime(row: Data) {
  return (
    short(
      obj(row.series).lastObservedTime ??
        row.lastTimestamp ??
        row.eventTime ??
        obj(row.metadata).creationTimestamp,
    ) ?? ''
  );
}

export const kubeInspectTool = observation(
  'k8s_inspect',
  'Read Kubernetes in the active context only. Inspect pods, deployments, services, events, describe a pod or read bounded logs (previous=true for a crash). Verify context and namespace. Never changes the cluster.',
  kubeSchema,
  async (
    { operation, context: expected, namespace: ns, name, minutes = 30, container, previous, limit },
    reader,
  ) => {
    const context = checkContext(
      (await run(reader, 'kubectl config current-context')).stdout,
      expected,
    );
    const prefix = `kubectl --context '${context}'`;
    const configured =
      ns ??
      (
        await run(
          reader,
          `${prefix} config view --minify -o 'jsonpath={.contexts[0].context.namespace}'`,
        )
      ).stdout.trim();
    const namespace = dnsLabel.parse(configured || 'default');
    const meta = { engine: 'kubernetes', context, namespace, operation, ...(name ? { name } : {}) };
    if (operation === 'context') return meta;
    const cmd = `${prefix} --namespace ${namespace} --request-timeout=12s`;
    if (operation === 'logs') {
      const args = `${name}${container ? ' -c ' + container : ''}${previous ? ' --previous' : ''} --timestamps --tail=500 --since=${minutes}m`;
      const result = await run(reader, `${cmd} logs ${args}`);
      if (reader.verifying && result.stderr.trim()) throw Error('Incomplete Kubernetes log read.');
      return {
        ...meta,
        container,
        previous: !!previous,
        ...logs(result.stdout, '', minutes, limit, reader),
      };
    }
    const resource = operation === 'describe' ? 'pods' : operation;
    const selector = name
      ? operation === 'events'
        ? ` --field-selector involvedObject.name=${name}`
        : ` ${name}`
      : '';
    const result = await run(reader, `${cmd} get ${resource}${selector} -o json`);
    return { ...meta, ...projectKube(operation, result.stdout, limit) };
  },
);
