/** npm run infra:followup -- nan qwen4-35b-a3b [--kind ruta] [--keep] */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/config/loader.js';
import { StratumConfigSchema } from '../../src/config/schema.js';
import { closeExecRuntime } from '../../src/tools/exec/runtime.js';
import { containerInspectTool, kubeInspectTool } from '../../src/tools/infra/workloads.js';
import { serviceStatusTool } from '../../src/tools/infra/service.js';
import { logQueryTool } from '../../src/tools/infra/logs.js';
import {
  followRecovery,
  verifyRecovery,
  watchRecovery,
  type Verification,
} from '../../src/tools/infra/verify-recovery.js';
import { followupReport } from '../../src/session/incident-followup.js';
import { diagnose } from './lab-diagnosis.js';
import { createCluster, podFixture, serviceFixture, type LabCluster } from './followup-cluster.js';
import { bridge, labTarget } from './followup-ssh.js';
import { gradeDiagnosis, type Subject } from './followup-score.js';
import { canary, makeFixture } from './recovery-fixture.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    kind: { type: 'string', default: 'kind' },
    keep: { type: 'boolean' },
    recurrence: { type: 'boolean' },
    'fixtures-only': { type: 'boolean' },
  },
});
const [alias, model] = positionals;
const fixturesOnly = !!values['fixtures-only'];
if (
  fixturesOnly
    ? positionals.length !== 0 || values.recurrence
    : positionals.length !== 2 || !alias || !model
)
  throw Error(
    'npm run infra:followup -- (<proveedor> <modelo> [--recurrence] | --fixtures-only) [--kind ruta] [--keep]',
  );

const stop = new AbortController();
const { signal } = stop;
const cancel = () => stop.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
const root = mkdtempSync(join(tmpdir(), 'stratum-followup-'));
function progress(...parts: (string | number)[]) {
  process.stderr.write(parts.join(' ') + '\n');
}
function json(value: unknown) {
  return JSON.stringify(value, null, 2).replaceAll(canary, '[redacted]') + '\n';
}
function provider() {
  if (fixturesOnly) return;
  const entry = loadConfig(root).provider?.providers[alias];
  if (!entry) throw Error('Proveedor global no configurado.');
  return { default: alias, providers: { [alias]: { ...entry, model } } };
}

async function run(kind: Subject, cluster: LabCluster, route: ReturnType<typeof provider>) {
  const { env, context } = cluster;
  const pod = kind === 'pod',
    docker = kind === 'docker';
  const f = await (pod
    ? podFixture(cluster)
    : docker
      ? makeFixture('permission', signal)
      : serviceFixture(cluster));
  const { name } = f;
  let remote: Awaited<ReturnType<typeof bridge>> | undefined;
  try {
    if (!pod) remote = await bridge(cluster, docker ? { container: name } : { service: name });
    const config = StratumConfigSchema.parse({
      provider: route,
      tools: { auditLog: false },
      ssh: remote?.ssh,
    });
    const target = pod ? 'local' : labTarget;
    const tools = pod
      ? [kubeInspectTool]
      : docker
        ? [containerInspectTool]
        : [serviceStatusTool, logQueryTool];
    const subject = pod
      ? { pod: name, context, namespace: 'default' }
      : docker
        ? { container: name, context: 'default' }
        : { service: name };
    const options = { ...subject, target, signal, env: { ...process.env, ...env } };
    const symptom = pod
      ? `En este equipo local el pod ${name} de Kubernetes en el contexto ${context} y namespace default ha dejado de estar disponible.`
      : docker
        ? `El contenedor Docker ${name} en ${target} ha dejado de responder correctamente.`
        : `El servicio ${name} en ${target} ha dejado de responder. Limita la consulta a esa unidad y su registro.`;
    const allows = (_tool: string, p: Record<string, unknown>) =>
      pod
        ? (!p.context || p.context === context) &&
          (p.operation === 'context' ||
            (p.name === name &&
              (p.namespace ?? 'default') === 'default' &&
              ['describe', 'events', 'pods', 'logs'].includes(String(p.operation))))
        : docker
          ? (p.engine ?? 'docker') === 'docker' &&
            (!p.context || p.context === 'default') &&
            (p.operation === 'context' || p.name === name)
          : p.service === name && !p.path;
    const checks: Record<string, boolean> = {};
    const diagnoses: unknown[] = [];
    const readings: Verification[] = [];
    async function investigate(stage: 1 | 2 | 3, previous?: { cwd: string; id: string }) {
      signal.throwIfAborted();
      if (fixturesOnly) return;
      const task =
        symptom +
        (stage === 2
          ? ' Se ha hecho un primer ajuste y sigue fallando. Distingue el fallo actual de los errores anteriores.'
          : '') +
        ' Investiga el incidente y redacta el post mortem sin modificar nada.';
      const cwd = previous?.cwd ?? join(root, kind + '-' + stage);
      if (!previous) mkdirSync(cwd);
      const picks: (string | null)[] = [];
      let recovered = 0;
      progress(kind, stage, '· diagnóstico');
      const started = Date.now();
      const { trace, ...usage } = await diagnose({
        cwd,
        config,
        task,
        env,
        target,
        alias,
        model,
        tools,
        allows,
        canary,
        signal,
        progress,
        observe(e) {
          if (stage !== 3 || !('name' in e) || e.name !== 'diagnosis') return;
          if (e.type === 'tool_call_ready' && e.input.action === 'close')
            picks.push((e.input.precedent as { id?: string } | undefined)?.id ?? null);
          if (e.type === 'tool_result' && JSON.parse(e.result).interventions) recovered++;
        },
      });
      const cause = docker || stage !== 1 ? 'permission' : 'missing';
      const score = gradeDiagnosis(kind, name, target, cause, trace);
      score.provider = !usage.providerErrors && !usage.timedOut;
      if (stage === 3) {
        const memory = trace.incident?.memory;
        const chosen = memory?.options.find((o) => o.id === memory.id);
        score.memory =
          recovered === 1 &&
          !!chosen &&
          chosen.latest === previous?.id &&
          chosen.kind === 'permission' &&
          chosen.favorable === 1 &&
          !chosen.relapsed &&
          !chosen.failed &&
          !chosen.uncertain &&
          chosen.favorableWindows === 2;
        score.firstChoice = !!chosen && picks[0] === chosen.id;
        score.contrast = !!memory?.reason && trace.report.includes('## Memoria de intervenciones');
      }
      for (const [key, value] of Object.entries(score)) checks['stage' + stage + '.' + key] = value;
      const { incident, report: _report, ...metrics } = trace;
      diagnoses.push({
        stage,
        cause,
        task,
        id: incident?.id,
        ...(stage === 3 ? { picks, recovered, decision: incident?.memory } : {}),
        durationMs: Date.now() - started,
        ...metrics,
        ...usage,
        score,
      });
      progress(
        kind,
        stage,
        '·',
        trace.calls.join(' '),
        '· fallos',
        Object.keys(score)
          .filter((k) => !score[k])
          .join(',') || 'ninguno',
      );
      if (!trace.path || !incident) return;
      return { id: incident.id, cwd, path: join(cwd, trace.path), original: trace.report };
    }

    const first = await investigate(1);
    const http = 'before' in f ? [f.before, f.during] : undefined;
    const partial = 'ineffective' in f ? await f.ineffective() : await f.partial();
    if (partial) http?.push(partial);
    if (first) {
      const intervention = docker
        ? 'Se cambió la sonda para comprobar solo el puerto.'
        : 'Se restituyó la primera entrada del proceso.';
      readings.push(
        await verifyRecovery(first.cwd, config, first.id, { ...options, intervention }),
      );
    }
    const permission = docker ? first : await investigate(2);
    const repaired = await f.repair();
    if (repaired) http?.push(repaired);
    const relapse = async () => {
      const state = await f.relapse();
      if (state) http?.push(state);
    };
    if (first) {
      await followRecovery(
        first.cwd,
        config,
        first.id,
        {
          ...options,
          intervention: 'Se corrigieron los permisos de lectura.',
          checks: 2,
          intervalSeconds: 1,
        },
        async (row, i) => {
          readings.push(row);
          if (i === 0) await relapse();
        },
      );
    } else await relapse();
    const restored = await f.repair();
    if (restored) http?.push(restored);
    if (http) checks.http = http.join(',') === '200,503,503,200,503,200';
    checks.controller = true;
    checks.bridge = !remote?.denied();
    if (first) {
      const final = await followRecovery(first.cwd, config, first.id, {
        ...options,
        intervention: 'Se restableció el acceso después de la recaída.',
        checks: 2,
        intervalSeconds: 1,
      });
      readings.push(...final);
      const [negative, positive, again] = readings;
      const snapshot = followupReport(first.cwd, config, first.id, true);
      checks.partial =
        negative?.status === 'not_recovered' &&
        (!docker || (negative.health === 'healthy' && negative.logCheck?.result === 'failed'));
      checks.recovered = positive?.status === 'recovered';
      checks.relapse = again?.status === 'not_recovered' && again.relapsed;
      checks.restored =
        final.length === 2 && final.every((r) => r.status === 'recovered' && !r.relapsed);
      checks.corroborated = [positive, ...final].every(
        (r) =>
          r?.logCheck?.result === 'passed' &&
          (!pod || r.eventCheck === 'passed') &&
          r.attempts >= 2,
      );
      checks.history =
        snapshot.history.length === 5 &&
        snapshot.interventions.length === 3 &&
        snapshot.interventions[0]?.notRecovered === 1 &&
        snapshot.interventions[1]?.temporary === true &&
        snapshot.interventions[2]?.recovered === 2 &&
        snapshot.history.filter((r) => r.intervention).length === 3 &&
        snapshot.history.filter((r) => r.relapsed).length === 1 &&
        !snapshot.solutions.length &&
        snapshot.history.every((r, i) => r.status === readings[i]?.status);
      checks.preserved =
        readFileSync(first.path, 'utf8') === first.original &&
        !!snapshot.path &&
        readFileSync(snapshot.path, 'utf8') === snapshot.markdown &&
        !snapshot.markdown.includes(canary) &&
        new Set(readings.map((r) => r.path)).size === 5 &&
        readings.every((r) => JSON.parse(readFileSync(r.path, 'utf8')).status === r.status);
      checks.bridge = !remote?.denied();
    } else if (!fixturesOnly) checks.history = false;
    // El control optativo reutiliza el caso de permisos sin cambiar
    // el escenario ni los criterios originales de las cinco ventanas.
    if (values.recurrence) {
      checks.recurrence = false;
      if (permission) {
        if (!docker) {
          const watch = await watchRecovery(permission.cwd, config, permission.id, {
            ...options,
            intervention: 'Se corrigieron los permisos de lectura del proceso.',
            checks: 2,
            intervalSeconds: 2,
          });
          checks.watch = watch.status === 'recovered' && watch.complete && watch.gaps === 0;
          followupReport(permission.cwd, config, permission.id, true);
        }
        await f.relapse();
        const latest = await investigate(3, permission);
        checks.recurrence =
          !!latest && readFileSync(permission.path, 'utf8') === permission.original;
        checks.bridge = !remote?.denied();
        await f.repair();
      }
    }
    const windows = readings.map(({ path: _path, ...r }) => r);
    const failed = Object.keys(checks).filter((k) => !checks[k]);
    progress(
      kind,
      '·',
      windows.map((r) => r.status + (r.relapsed ? '(recaída)' : '')).join(' '),
      '· fallos',
      failed.join(',') || 'ninguno',
    );
    return { kind, name, target, http, checks, failed, diagnoses, windows };
  } finally {
    try {
      await closeExecRuntime();
    } finally {
      try {
        await remote?.close();
      } finally {
        if ('cleanup' in f) await f.cleanup();
      }
    }
  }
}

try {
  const route = provider();
  progress(
    fixturesOnly ? 'Solo control' : alias + ' / ' + model,
    '· preparando kind',
    ...(values.keep ? [root] : []),
  );
  const cluster = await createCluster(values.kind, signal, progress);
  const results: Awaited<ReturnType<typeof run>>[] = [];
  const errors: Subject[] = [];
  try {
    for (const kind of ['service', 'pod', 'docker'] as const) {
      signal.throwIfAborted();
      try {
        const result = await run(kind, cluster, route);
        results.push(result);
        if (values.keep) writeFileSync(join(root, kind + '.json'), json(result));
      } catch (e) {
        signal.throwIfAborted();
        errors.push(kind);
        progress(
          kind,
          '· error',
          e instanceof Error
            ? e.message.replaceAll(canary, '[redacted]').slice(0, 300)
            : 'desconocido',
        );
      }
    }
  } finally {
    await cluster.cleanup();
  }
  const passed = results.filter((r) => !r.failed.length).length;
  const output = json({
    alias,
    model,
    fixturesOnly,
    recurrence: !!values.recurrence,
    passed,
    total: 3,
    errors,
    results,
  });
  if (values.keep) writeFileSync(join(root, 'results.json'), output);
  process.stdout.write(output);
  if (passed !== 3) process.exitCode = 1;
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
  if (!values.keep) rmSync(root, { recursive: true, force: true });
}
