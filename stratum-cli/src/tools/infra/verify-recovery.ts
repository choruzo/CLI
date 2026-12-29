import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { StratumConfig } from '../../config/schema.js';
import { healthBaseline } from '../../session/incident-health.js';
import { logCategory } from '../../agent/incident-signals.js';
import { ToolDispatcher, ToolRegistry } from '../registry.js';
import { containerInspectTool, contextField, nameField } from './workloads.js';

const probe = z.object({
  start: z.string().datetime(),
  end: z.string().datetime(),
  exitCode: z.number().int(),
});
const sample = z.object({
  instance: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.string(),
  health: z.string(),
  restarts: z.number().int().nonnegative(),
  startedAt: z.string().datetime({ offset: true }),
  probes: z.array(probe).max(2),
});
type Sample = z.infer<typeof sample>;
const logs = z.object({
  omittedGroups: z.literal(0),
  unparsed: z.literal(0),
  warnings: z.array(z.string()).max(0),
  matched: z.number().int().nonnegative(),
  entries: z
    .array(
      z.object({
        last: z.string().datetime(),
        count: z.number().int().positive(),
        level: z.string().nullable(),
        message: z.string(),
      }),
    )
    .max(40),
});

export function checkProbes(s: Sample, since: number, now: number) {
  if (s.state !== 'running') return 'failed';
  if (
    s.probes.some(
      (p) =>
        Date.parse(p.end) > now || p.end < p.start || Date.parse(p.start) < Date.parse(s.startedAt),
    )
  )
    return 'invalid';
  const recent = s.probes.filter((p) => Date.parse(p.start) > since);
  if (!recent.length) return 'pending';
  if (s.health === 'unhealthy' || recent.at(-1)!.exitCode !== 0) return 'failed';
  if (s.health !== 'healthy' || recent.length !== 2 || recent[0]!.exitCode !== 0) return 'pending';
  return recent[0]!.end < recent[1]!.start ? 'passed' : 'invalid';
}

// La hora del transporte la aporta Docker. No interpretar fechas escritas por
// la aplicación ni rechazar un éxito por mensajes de antes de la intervención.
export function checkLogs(value: unknown, since: number, now: number) {
  const result = logs.safeParse(value);
  if (!result.success) return 'incomplete';
  const { entries, matched } = result.data;
  if (
    entries.reduce((n, r) => n + r.count, 0) !== matched ||
    entries.some((r) => Date.parse(r.last) > now)
  )
    return 'incomplete';
  for (const entry of entries) {
    if (Date.parse(entry.last) < since) continue;
    const kind = logCategory(entry.message);
    if (entry.level === 'error' || entry.level === 'critical' || (kind && kind !== 'recovery'))
      return 'failed';
    if (entry.message.endsWith('…')) return 'incomplete';
  }
  return 'passed';
}

export interface VerifyOptions {
  container: string;
  context: string;
  waitSeconds?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}
export async function verifyRecovery(
  cwd: string,
  config: StratumConfig,
  id: string,
  options: VerifyOptions,
) {
  const { container: name, context, waitSeconds = 15 } = options;
  if (
    !nameField.safeParse(name).success ||
    !contextField.safeParse(context).success ||
    !Number.isInteger(waitSeconds) ||
    waitSeconds < 1 ||
    waitSeconds > 120
  )
    throw Error('Se requiere contenedor, contexto y una espera de 1 a 120 segundos.');
  const { baseline, save } = healthBaseline(cwd, id, name, context);
  const registry = new ToolRegistry();
  registry.register(containerInspectTool);
  const dispatcher = new ToolDispatcher(registry);
  const sessionId = randomUUID();
  const signal = options.signal ?? new AbortController().signal;
  async function read(operation: 'context' | 'inspect' | 'logs') {
    signal.throwIfAborted();
    const input = {
      operation,
      engine: 'docker',
      target: 'local',
      context,
      ...(operation === 'context' ? {} : { name }),
      ...(operation === 'logs' ? { minutes: Math.ceil(waitSeconds / 60) + 1, limit: 40 } : {}),
    };
    const [result] = await dispatcher.dispatch(
      [{ id: randomUUID(), name: 'container_inspect', input }],
      {
        signal,
        config,
        cwd,
        env: options.env,
        sessionId,
        readOnly: true,
        destructivePolicy: 'deny',
        diagnosisTargets: ['local'],
      },
    );
    signal.throwIfAborted();
    if (!result) throw Error('Docker no devolvió respuesta.');
    if (!result.result.ok) throw Error('No se pudo verificar Docker. ' + result.result.error);
    const data = JSON.parse(result.result.output);
    if (
      data.target !== 'local' ||
      data.engine !== 'docker' ||
      data.context !== context ||
      data.operation !== operation
    )
      throw Error('La lectura de Docker no corresponde al ámbito solicitado.');
    return data;
  }
  if ((await read('context')).localSocket !== true)
    throw Error('Solo se admite el contexto activo de Docker con socket local.');
  const started = Date.now();
  const until = started + waitSeconds * 1000;
  let previous: Sample | undefined;
  let logCheck: { result: ReturnType<typeof checkLogs>; at: string } | undefined;
  let verifiedProbes: Sample['probes'] | undefined;
  let attempts = 0;
  function finish(status: 'recovered' | 'not_recovered' | 'inconclusive', reason: string) {
    signal.throwIfAborted();
    const record = {
      status,
      reason,
      startedAt: new Date(started).toISOString(),
      checkedAt: new Date().toISOString(),
      attempts,
      probes: status === 'recovered' ? verifiedProbes : (previous?.probes ?? []),
      logCheck,
      health: previous?.health,
    };
    return { ...record, path: save(record) };
  }
  // Segunda inspección después de leer logs para detectar sustituciones o
  // reinicios entre las lecturas. El estado running por sí solo no basta.
  for (;;) {
    const parsed = sample.safeParse(await read('inspect'));
    attempts++;
    if (!parsed.success || parsed.data.instance !== baseline.instance)
      return finish('inconclusive', 'Falta la identidad o la salud de la instancia original.');
    const current = parsed.data;
    const restarted =
      previous &&
      (previous.restarts !== current.restarts || previous.startedAt !== current.startedAt);
    previous = current;
    if (restarted) return finish('inconclusive', 'El proceso cambió durante la comprobación.');
    const state = checkProbes(current, started, Date.now());
    if (state === 'invalid') return finish('inconclusive', 'Cronología de sondas no verificable.');
    if (state === 'failed')
      return finish('not_recovered', 'Falla una sonda nueva o el contenedor no está en marcha.');
    if (state === 'passed') {
      if (logCheck)
        return finish(
          'recovered',
          'Dos sondas nuevas correctas y sin errores detectados en los registros de la ventana observada.',
        );
      const output = await read('logs');
      const activity = checkLogs(output, started, Date.now());
      logCheck = { result: activity, at: new Date().toISOString() };
      if (activity === 'failed')
        return finish(
          'not_recovered',
          'Persisten errores en los registros posteriores a la intervención.',
        );
      if (activity !== 'passed')
        return finish('inconclusive', 'No se pudo comprobar la ventana completa de registros.');
      verifiedProbes = current.probes;
      continue;
    }
    if (logCheck || Date.now() >= until)
      return finish(
        'inconclusive',
        'Faltan dos sondas correctas distintas y posteriores al inicio de la verificación.',
      );
    await delay(Math.min(1000 * attempts, 5000, Math.max(1, until - Date.now())), undefined, {
      signal,
    });
  }
}
