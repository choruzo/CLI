import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { StratumConfig } from '../../config/schema.js';
import {
  checkHistory,
  matchingBaseline,
  readVerifications,
  seriesId,
  type SeriesStep,
} from '../../session/incident-health.js';
import { hash, subjectScope, type Subject } from '../../session/incident-identity.js';
import { missedWindow, validSequence, watchSummaries } from '../../session/incident-series.js';
import { cleanIntervention } from '../../session/incident-followup.js';
import { sshTargetSchema } from '../../agent/incident-topology.js';
import { serviceField } from './observation.js';
import { logQueryTool } from './logs.js';
import { serviceStatusTool } from './service.js';
import { checkEvents, podState, serviceState, type State } from './recovery-state.js';
import { logCategory } from '../../agent/incident-signals.js';
import { ToolDispatcher, ToolRegistry } from '../registry.js';
import {
  containerInspectTool,
  contextField,
  nameField,
  kubeInspectTool,
  kubeSchema,
} from './workloads.js';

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
    if (
      entry.level === 'error' ||
      entry.level === 'critical' ||
      (kind && kind !== 'recovery') ||
      /\b(?:request failed|HTTP(?:\/\d(?:\.\d)?)?\s+5\d\d|CrashLoopBackOff)\b/i.test(entry.message)
    )
      return 'failed';
    if (entry.message.endsWith('…')) return 'incomplete';
  }
  return 'passed';
}

export interface VerifyOptions {
  container?: string;
  service?: string;
  pod?: string;
  target?: string;
  context?: string;
  namespace?: string;
  waitSeconds?: number;
  intervention?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

function selectSubject(options: VerifyOptions): Subject {
  const { container, service, pod, context, namespace, target = 'local' } = options;
  if (target !== 'local' && !sshTargetSchema.safeParse(target).success)
    throw Error('Usa local o un único destino ssh:<alias> del inventario.');
  if ([container, service, pod].filter((x) => x !== undefined).length !== 1)
    throw Error('Indica exactamente uno de --container, --service o --pod.');
  if (service !== undefined) {
    if (
      !serviceField.safeParse(service).success ||
      context !== undefined ||
      namespace !== undefined
    )
      throw Error('Un servicio requiere su nombre exacto sin contexto ni namespace.');
    return { kind: 'service', name: service, target };
  }
  if (!contextField.safeParse(context).success)
    throw Error('Indica el contexto activo con --context.');
  if (pod !== undefined) {
    if (
      !namespace ||
      !kubeSchema.safeParse({ name: pod, operation: 'describe', context, namespace }).success
    )
      throw Error('Un pod requiere nombre, contexto y namespace exactos.');
    return { kind: 'pod', name: pod, context, namespace, target };
  }
  if (!container || !nameField.safeParse(container).success || namespace !== undefined)
    throw Error('Un contenedor Docker requiere nombre y contexto exactos sin namespace.');
  return { kind: 'docker', name: container, context, target };
}

// Siempre se despachan los lectores de infraestructura originales. No se
// ejecuta ninguna orden derivada del informe, ni se solicita elevación.
function verifier(
  cwd: string,
  config: StratumConfig,
  subject: Subject,
  options: VerifyOptions,
  signal: AbortSignal,
  since: number,
) {
  const { kind, name, context, namespace, target } = subject;
  const registry = new ToolRegistry();
  for (const tool of kind === 'docker'
    ? [containerInspectTool]
    : kind === 'pod'
      ? [kubeInspectTool]
      : [serviceStatusTool, logQueryTool])
    registry.register(tool);
  const dispatcher = new ToolDispatcher(registry);
  const sessionId = randomUUID();
  return async (
    operation: 'context' | 'inspect' | 'logs' | 'describe' | 'events' | 'status',
    container?: string,
  ) => {
    signal.throwIfAborted();
    const tool =
      kind === 'docker'
        ? 'container_inspect'
        : kind === 'pod'
          ? 'k8s_inspect'
          : operation === 'status'
            ? 'service_status'
            : 'log_query';
    const input = {
      target,
      ...(kind === 'service'
        ? { service: name, ...(operation === 'logs' ? { source: 'system' } : {}) }
        : {
            operation,
            context,
            ...(kind === 'docker' ? { engine: 'docker' } : { namespace }),
            ...(operation === 'context' ? {} : { name }),
            ...(container ? { container } : {}),
          }),
      ...(operation === 'logs'
        ? { minutes: Math.max(1, Math.ceil((Date.now() - since) / 60000)) + 1, limit: 40 }
        : {}),
      ...(operation === 'events' ? { limit: 40 } : {}),
    };
    const [result] = await dispatcher.dispatch([{ id: randomUUID(), name: tool, input }], {
      signal,
      config,
      cwd,
      env: options.env,
      sessionId,
      readOnly: true,
      destructivePolicy: 'deny',
      diagnosisTargets: [target],
      verifyObservation: true,
    });
    signal.throwIfAborted();
    if (!result) throw Error('Sin respuesta de ' + tool + '.');
    if (!result.result.ok) throw Error('No se pudo verificar ' + tool + '. ' + result.result.error);
    const data = JSON.parse(result.result.output);
    if (
      data.tool !== tool ||
      data.target !== target ||
      (kind === 'service'
        ? data.service !== name || (operation === 'logs' && data.source !== 'system')
        : data.engine !== (kind === 'docker' ? 'docker' : 'kubernetes') ||
          data.context !== context ||
          data.operation !== operation ||
          (kind === 'pod' &&
            (data.namespace !== namespace ||
              data.name !== name ||
              (operation === 'logs' && (data.container !== container || data.previous !== false)))))
    )
      throw Error('La lectura no corresponde al ámbito solicitado.');
    return data;
  };
}

// Las lecturas de registros se solapan para cubrir la pausa entre ventanas.
// Solo se persiste una huella del proceso para poder retomar la continuidad.
interface Continuity {
  series?: string;
  since?: number;
  process?: string;
  ended?: number;
  plan?: Omit<SeriesStep, 'nextSince' | 'process' | 'gap'>;
}

export function verifyRecovery(
  cwd: string,
  config: StratumConfig,
  id: string,
  options: VerifyOptions,
) {
  return verifyWindow(cwd, config, id, options, {});
}

async function verifyWindow(
  cwd: string,
  config: StratumConfig,
  id: string,
  options: VerifyOptions,
  continuity: Continuity,
) {
  const subject = selectSubject(options);
  const { kind, name } = subject;
  const { waitSeconds = 15 } = options;
  if (!Number.isInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 120)
    throw Error('La espera debe ser de 1 a 120 segundos.');
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const intervention =
    options.intervention === undefined
      ? undefined
      : cleanIntervention(options.intervention, config);
  const { baseline, report, save } = matchingBaseline(cwd, id, subjectScope(subject, config), kind);
  const late = (now: number) =>
    continuity.plan &&
    continuity.ended !== undefined &&
    missedWindow(continuity.ended, continuity.plan.intervalSeconds, now);
  const read = verifier(
    cwd,
    config,
    subject,
    options,
    signal,
    late(Date.now()) ? Date.now() : (continuity.since ?? Date.now()),
  );
  if (kind === 'docker' && (await read('context')).localSocket !== true)
    throw Error('Solo se admite el contexto activo de Docker con socket local en el destino.');
  const started = Date.now();
  const gap = late(started) === true;
  const logStart = gap ? started : (continuity.since ?? started);
  let nextStart = started;
  const until = started + waitSeconds * 1000;
  let previous: Sample | undefined;
  let logCheck: { result: ReturnType<typeof checkLogs>; at: string } | undefined;
  let eventCheck: ReturnType<typeof checkEvents> | undefined;
  let observed: State | undefined;
  let verifiedProbes: Sample['probes'] | undefined;
  let attempts = 0;
  function finish(status: 'recovered' | 'not_recovered' | 'inconclusive', reason: string) {
    signal.throwIfAborted();
    if (subjectScope(subject, config) !== baseline.scope)
      throw Error('El destino ha cambiado durante la verificación.');
    const processKey =
      observed?.process ??
      (previous ? JSON.stringify([previous.restarts, previous.startedAt]) : undefined);
    const processHash = processKey ? hash(processKey) : undefined;
    if (
      status === 'recovered' &&
      (!processHash || (continuity.process && continuity.process !== processHash))
    ) {
      status = 'inconclusive';
      reason = 'El proceso o la disponibilidad cambió entre dos ventanas de seguimiento.';
    }
    continuity.process = status === 'recovered' ? processHash : undefined;
    continuity.since = nextStart;
    continuity.ended = Date.now();
    const record = {
      status,
      reason,
      series: continuity.series,
      step: continuity.plan
        ? {
            ...continuity.plan,
            process: continuity.process,
            nextSince: new Date(nextStart).toISOString(),
            gap: gap || undefined,
          }
        : undefined,
      logsSince: new Date(logStart).toISOString(),
      startedAt: new Date(started).toISOString(),
      checkedAt: new Date(continuity.ended).toISOString(),
      attempts,
      intervention,
      probes: status === 'recovered' ? verifiedProbes : (previous?.probes ?? []),
      logCheck,
      eventCheck,
      health: observed?.health ?? previous?.health,
      restarts: observed?.restarts ?? previous?.restarts,
    };
    // Solo un fallo nuevo obliga a buscar si hubo una recuperación previa.
    // Evita releer la serie completa en cada una de las 145 ventanas.
    const last =
      status === 'not_recovered'
        ? checkHistory(cwd, [report])
            .filter((r) => r.baseline.scope === baseline.scope && r.status !== 'inconclusive')
            .at(-1)
        : undefined;
    const relapsed = last?.status === 'recovered' && Date.parse(last.checkedAt) <= started;
    const { path, fingerprint } = save(record);
    if (continuity.plan) continuity.plan.previous = fingerprint;
    return { ...record, relapsed, path };
  }

  if (kind !== 'docker') {
    const state = async () => {
      const output = await read(kind === 'service' ? 'status' : 'describe');
      attempts++;
      return (kind === 'service' ? serviceState : podState)(output, name, baseline.instance);
    };
    const first = await state();
    observed = first;
    if (!first)
      return finish(
        'inconclusive',
        'Falta la identidad o el estado verificable del recurso inicial.',
      );
    if (!first.up)
      return finish(
        'not_recovered',
        kind === 'pod' ? 'El pod no está listo.' : 'El servicio no está en ejecución.',
      );
    // Separar las muestras. La segunda debe pertenecer al mismo proceso.
    await delay(Math.min(waitSeconds, 2) * 1000, undefined, { signal });
    nextStart = Date.now();
    if (first.uid) {
      eventCheck = checkEvents(await read('events'), name, first.uid, logStart, Date.now());
    }
    for (const container of first.containers ?? [undefined]) {
      const result = checkLogs(await read('logs', container), logStart, Date.now());
      logCheck = { result, at: new Date().toISOString() };
      if (result !== 'passed') break;
    }
    const last = await state();
    if (!last)
      return finish('inconclusive', 'La identidad o el estado cambiaron durante la comprobación.');
    observed = last;
    if (!last.up)
      return finish(
        'not_recovered',
        'El recurso dejó de estar disponible durante la comprobación.',
      );
    if (last.process !== first.process)
      return finish(
        'inconclusive',
        'El proceso, el estado de disponibilidad o los reinicios cambiaron durante la comprobación.',
      );
    if (logCheck?.result === 'failed' || eventCheck === 'failed')
      return finish(
        'not_recovered',
        'Persisten errores en los registros o en los eventos recientes.',
      );
    if (logCheck?.result !== 'passed' || (kind === 'pod' && eventCheck !== 'passed'))
      return finish(
        'inconclusive',
        'No se pudo comprobar la ventana completa de registros o eventos.',
      );
    return finish(
      'recovered',
      kind === 'pod'
        ? 'Mismo pod listo en dos lecturas, sin reinicios intermedios ni errores nuevos detectados en eventos o registros.'
        : 'Servicio activo en dos lecturas, con proceso estable y sin errores nuevos detectados en sus registros.',
    );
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
      nextStart = Date.now();
      const output = await read('logs');
      const activity = checkLogs(output, logStart, Date.now());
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

export interface FollowOptions extends VerifyOptions {
  checks?: number;
  intervalSeconds?: number;
}
export type Verification = Awaited<ReturnType<typeof verifyRecovery>>;

/** Seguimiento de primer plano. Cada ventana vuelve a validar el alcance y
 * persiste su resultado antes de esperar. No deja un job ni un agente activo. */
export async function followRecovery(
  cwd: string,
  config: StratumConfig,
  id: string,
  options: FollowOptions,
  onCheck?: (check: Verification, index: number) => void | Promise<void>,
) {
  const { checks = 1, intervalSeconds = 5 } = options;
  if (
    !Number.isInteger(checks) ||
    checks < 1 ||
    checks > 12 ||
    !Number.isInteger(intervalSeconds) ||
    intervalSeconds < 1 ||
    intervalSeconds > 300
  )
    throw Error('Se admiten de 1 a 12 comprobaciones separadas entre 1 y 300 segundos.');
  const continuity: Continuity =
    checks > 1
      ? {
          series: randomUUID(),
          plan: {
            mode: 'verify',
            total: checks,
            index: 1,
            intervalSeconds,
            waitSeconds: options.waitSeconds ?? 15,
          },
        }
      : {};
  return runWindows(cwd, config, id, options, continuity, onCheck);
}

export interface WatchOptions extends FollowOptions {
  resume?: string;
}

/** Una vigilancia solo se ejecuta en primer plano. Reanudar vuelve a exigir
 * destino y recurso de la persona. El historial jamás selecciona el lector. */
export async function watchRecovery(
  cwd: string,
  config: StratumConfig,
  id: string,
  options: WatchOptions,
  onCheck?: (check: Verification, index: number) => void | Promise<void>,
) {
  const subject = selectSubject(options);
  const scope = subjectScope(subject, config);
  const { report } = matchingBaseline(cwd, id, scope, subject.kind);
  const series = options.resume ?? randomUUID();
  if (!seriesId.safeParse(series).success || series !== series.toLowerCase())
    throw Error('Indica el identificador de serie de seguimiento.');
  const continuity: Continuity = { series };
  if (options.resume !== undefined) {
    if (options.intervention !== undefined)
      throw Error('Después de otra intervención inicia una serie nueva.');
    const { rows, partial } = readVerifications(cwd, [report], 145, series);
    const last = rows.at(-1);
    if (
      partial.size ||
      !last?.step ||
      last.step.mode !== 'watch' ||
      last.baseline.scope !== scope ||
      !validSequence(rows)
    )
      throw Error('Serie ausente, alterada, con huecos o de otro recurso. No se puede reanudar.');
    const { total, index, intervalSeconds, waitSeconds } = last.step;
    if (index >= total) throw Error('La serie ya ha terminado.');
    if (
      (options.checks !== undefined && options.checks !== total) ||
      (options.intervalSeconds !== undefined && options.intervalSeconds !== intervalSeconds) ||
      (options.waitSeconds !== undefined && options.waitSeconds !== waitSeconds)
    )
      throw Error('No se puede cambiar el plan al reanudar la serie.');
    continuity.plan = {
      mode: 'watch',
      total,
      index: index + 1,
      intervalSeconds,
      waitSeconds,
      previous: last.fingerprint,
    };
    continuity.ended = Date.parse(last.checkedAt);
    continuity.since = Date.parse(last.step.nextSince);
    continuity.process = last.step.process;
  } else {
    const { checks = 13, intervalSeconds = 300, waitSeconds = 15 } = options;
    if (
      !Number.isInteger(checks) ||
      checks < 2 ||
      checks > 145 ||
      !Number.isInteger(intervalSeconds) ||
      intervalSeconds < 1 ||
      intervalSeconds > 3600
    )
      throw Error('Se admiten de 2 a 145 comprobaciones separadas entre 1 y 3600 segundos.');
    continuity.plan = { mode: 'watch', total: checks, index: 1, intervalSeconds, waitSeconds };
  }
  const readings = await runWindows(
    cwd,
    config,
    id,
    {
      ...options,
      waitSeconds: continuity.plan.waitSeconds,
    },
    continuity,
    onCheck,
  );
  const saved = readVerifications(cwd, [report], 145, series);
  const summary = watchSummaries(saved.rows)[0];
  if (saved.partial.size || !summary?.complete)
    throw Error('La cadena de comprobantes ha cambiado durante el seguimiento.');
  return { ...summary, readings };
}

async function runWindows(
  cwd: string,
  config: StratumConfig,
  id: string,
  options: VerifyOptions,
  continuity: Continuity,
  onCheck?: (check: Verification, index: number) => void | Promise<void>,
) {
  const { signal } = options;
  const subject = selectSubject(options);
  const scope = subjectScope(subject, config);
  const initial = matchingBaseline(cwd, id, scope, subject.kind);
  const readings: Verification[] = [];
  const plan = continuity.plan;
  for (let i = (plan?.index ?? 1) - 1; i < (plan?.total ?? 1); i++) {
    if (plan) plan.index = i + 1;
    if (plan && continuity.ended !== undefined) {
      const due = continuity.ended + plan.intervalSeconds * 1000;
      while (Date.now() < due) {
        signal?.throwIfAborted();
        if (Date.now() < continuity.ended)
          throw Error('El reloj local retrocedió durante el seguimiento. Comprueba las fechas.');
        await delay(due - Date.now(), undefined, { signal });
      }
    }
    signal?.throwIfAborted();
    initial.unchanged();
    if (subjectScope(subject, config) !== scope)
      throw Error('El destino ha cambiado durante el seguimiento.');
    const check = await verifyWindow(
      cwd,
      config,
      id,
      {
        ...options,
        intervention: i === 0 ? options.intervention : undefined,
      },
      continuity,
    );
    readings.push(check);
    await onCheck?.(check, i);
  }
  return readings;
}
