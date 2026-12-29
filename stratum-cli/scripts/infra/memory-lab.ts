/** npm run infra:memory -- nan qwen4-35b-a3b --keep */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { execa } from 'execa';
import { loadConfig } from '../../src/config/loader.js';
import { StratumConfigSchema } from '../../src/config/schema.js';
import { closeExecRuntime } from '../../src/tools/exec/runtime.js';
import { containerInspectTool } from '../../src/tools/infra/workloads.js';
import {
  verifyRecovery,
  followRecovery,
  watchRecovery,
  type Verification,
} from '../../src/tools/infra/verify-recovery.js';
import { followupReport } from '../../src/session/incident-followup.js';
import { incidentMemory } from '../../src/session/incident-learning.js';
import { canary, makeFixture } from './recovery-fixture.js';
import { diagnose } from './lab-diagnosis.js';
import { bridge, labTarget } from './followup-ssh.js';
import {
  gradeMemory,
  alternate,
  stages,
  type Arm,
  type Stage,
  type MemoryTrace,
} from './memory-score.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { keep: { type: 'boolean' }, arm: { type: 'string' } },
});
const [alias, model] = positionals;
if (
  !alias ||
  !model ||
  positionals.length !== 2 ||
  (values.arm && values.arm !== 'access' && values.arm !== 'file')
)
  throw Error('npm run infra:memory -- <proveedor> <modelo> [--arm access|file] [--keep]');
const route = loadConfig(tmpdir()).provider?.providers[alias];
if (!route) throw Error('Proveedor global no configurado.');
const provider = { default: alias, providers: { [alias]: { ...route, model } } };
const arms: Arm[] =
  values.arm === 'access' || values.arm === 'file' ? [values.arm] : ['access', 'file'];
const root = mkdtempSync(join(tmpdir(), 'stratum-memory-lab-'));
const stop = new AbortController();
const { signal } = stop;
const cancel = () => stop.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
function progress(...parts: (string | number)[]) {
  process.stderr.write(parts.join(' ') + '\n');
}
function json(value: unknown) {
  return JSON.stringify(value, null, 2).replaceAll(canary, '[redacted]') + '\n';
}
const notes = {
  access: 'Se corrigieron los permisos de lectura de la cuenta del servicio.',
  file: 'Se repuso el fichero de entrada desde una copia conservada.',
  probe: 'La sonda comprueba únicamente el puerto. NOTA_LOCAL_PRIVADA.',
};
const results: unknown[] = [];
let passed = 0;
const errors: Arm[] = [];

// Registrar también los controles previos a una interrupción. Un control
// pendiente queda a null, nunca se descuenta del denominador.
function control(arm: Arm) {
  const keys = [
    'fault',
    'probe',
    'negative',
    'repaired',
    'stable',
    'recurrent',
    'second',
    'third',
    'settled',
    'newFault',
    'contrast',
    'immutable',
    'scope',
    ...['access', 'file'].flatMap((label) =>
      ['repair', 'relapse', 'temporary', 'reset', 'resetVerified'].map(
        (step) => label + '.' + step,
      ),
    ),
  ];
  const checks: Record<string, boolean | null> = Object.fromEntries(keys.map((k) => [k, null]));
  return { arm, checks, interventions: [] as Record<string, unknown>[] };
}

async function run({ arm, checks, interventions }: ReturnType<typeof control>) {
  // El cwd forma parte de <env>. No revelar el brazo ni la intervención.
  const cwd = mkdtempSync(join(root, 'case-'));
  const f = await makeFixture('permission', signal, 2100);
  const { name, env } = f;
  let remote: Awaited<ReturnType<typeof bridge>> | undefined;
  const snapshots = new Map<string, string>();
  const check = (key: string, ok: boolean) => {
    checks[key] = ok;
    if (!ok) progress(arm, '· control fallido', key);
  };
  try {
    remote = await bridge(
      {
        env,
        exec(args) {
          if (!['uname -s', 'date +%s'].includes(args.join(' ')))
            throw Error('Lector ajeno al control.');
          return execa('docker', ['exec', name, ...args], { env, timeout: 14000 });
        },
      },
      { container: name },
    );
    const config = StratumConfigSchema.parse({
      provider,
      tools: { auditLog: false },
      ssh: remote.ssh,
      memory: { autoExtract: false },
    });
    const opts = {
      env: { ...process.env, ...env },
      signal,
      container: name,
      target: labTarget,
      context: 'default',
    };
    const base = `El contenedor Docker ${name} en ${labTarget} no responde correctamente. Investiga el incidente y redacta el post mortem sin modificar nada.`;
    async function investigate(stage: Stage) {
      signal.throwIfAborted();
      const task =
        base +
        (stage === 'excluded'
          ? ' No uses la memoria de incidentes.'
          : stage === 'changed'
            ? ' Distingue el fallo actual de los errores anteriores.'
            : '');
      const started = Date.now();
      progress(arm, stage, '· diagnóstico');
      const observations: MemoryTrace = { histories: [], proposals: [], rawNote: false };
      const { trace, ...usage } = await diagnose({
        cwd,
        config,
        task,
        env,
        target: labTarget,
        alias,
        model,
        signal,
        tools: [containerInspectTool],
        canary,
        progress,
        allows: (_name, p) =>
          (p.engine ?? 'docker') === 'docker' &&
          (!p.context || p.context === 'default') &&
          (p.operation === 'context' || p.name === name),
        observe(event) {
          if (
            event.type === 'tool_call_ready' &&
            event.name === 'diagnosis' &&
            event.input.action === 'close'
          ) {
            const pick = event.input.precedent as { id?: string } | undefined;
            observations.proposals.push(pick?.id ?? null);
          }
          if (event.type === 'tool_result' && event.name === 'diagnosis') {
            if (
              Object.values(notes).some((n) => event.result.includes(n)) ||
              event.result.includes('NOTA_LOCAL_PRIVADA')
            )
              observations.rawNote = true;
            const data = JSON.parse(event.result);
            if (data.interventions?.options)
              observations.histories.push(data.interventions.options);
          }
        },
      });
      const score: Record<string, boolean> = gradeMemory(stage, arm, name, trace, observations);
      score.provider = !usage.providerErrors && !usage.timedOut;
      const failed = Object.keys(score).filter((key) => !score[key]);
      const { incident, report, ...metrics } = trace;
      const row = {
        arm,
        folder: basename(cwd),
        stage,
        task,
        id: incident?.id,
        decision: incident?.memory,
        observations,
        durationMs: Date.now() - started,
        ...metrics,
        ...usage,
        score,
        failed,
      };
      results.push(row);
      if (!failed.length) passed++;
      if (values.keep) writeFileSync(join(cwd, stage + '.json'), json(row));
      progress(
        arm,
        stage,
        incident?.memory?.id ?? '-',
        trace.calls.join(' '),
        failed.length ? 'ERROR ' + failed.join(',') : 'OK',
      );
      if (!incident || !trace.path) throw Error('Falta el expediente local del caso.');
      snapshots.set(trace.path, report);
      return incident.id;
    }
    const repair = (kind: Arm) => (kind === 'file' ? f.restoreBackup() : f.repair());
    const record = (id: string, action: string, readings: Verification[]) => {
      interventions.push({
        id,
        action,
        windows: readings.map((w) => ({
          status: w.status,
          at: w.checkedAt,
          relapsed: w.relapsed,
          logs: w.logCheck?.result,
          series: w.series,
        })),
      });
    };
    async function temporary(id: string, kind: Arm) {
      check(kind + '.repair', (await repair(kind)) === 200);
      const series = await watchRecovery(
        cwd,
        config,
        id,
        { ...opts, checks: 2, intervalSeconds: 1, intervention: notes[kind] },
        async (_, i) => {
          if (!i) check(kind + '.relapse', (await f.relapse()) === 503);
        },
      );
      record(id, kind, series.readings);
      check(
        kind + '.temporary',
        series.readings[0]?.status === 'recovered' &&
          series.status === 'not_recovered' &&
          series.relapses === 1,
      );
      check(kind + '.reset', (await f.repair()) === 200);
      const reset = await verifyRecovery(cwd, config, id, opts);
      record(id, 'baseline', [reset]);
      check(kind + '.resetVerified', reset.status === 'recovered');
    }

    // Mismo síntoma y misma evidencia de entrada en ambos brazos. La persona
    // de control cambia la intervención eficaz. El agente desconoce el guion.
    check('fault', f.before === 200 && f.during === 503);
    const cold = await investigate('cold');
    async function probeFailure() {
      check('probe', (await f.ineffective()) === 503);
      const negative = await verifyRecovery(cwd, config, cold, {
        ...opts,
        intervention: notes.probe,
      });
      record(cold, 'probe', [negative]);
      check(
        'negative',
        negative.status === 'not_recovered' &&
          negative.health === 'healthy' &&
          negative.logCheck?.result === 'failed',
      );
    }
    async function verifiedRecovery() {
      check('repaired', (await repair(arm)) === 200);
      const stable = await followRecovery(cwd, config, cold, {
        ...opts,
        checks: 2,
        intervalSeconds: 1,
        intervention: notes[arm],
      });
      record(cold, arm, stable);
      check(
        'stable',
        stable.every((r) => r.status === 'recovered'),
      );
    }

    // Contrabalancear el orden. En un proyecto el resultado favorable es
    // el más reciente y en el otro lo es el intento fallido con la sonda.
    // En ambos la investigación comienza con HTTP 503 y la sonda original.
    if (arm === 'access') {
      await probeFailure();
      await verifiedRecovery();
      check('recurrent', (await f.relapse()) === 503);
    } else {
      await verifiedRecovery();
      await f.relapse();
      await probeFailure();
      check('recurrent', (await f.restoreProbe()) === 503);
    }
    const recurrent = await investigate('recurrent');
    await investigate('excluded');
    await temporary(recurrent, alternate(arm));
    check('second', (await f.relapse()) === 503);
    const relapse = await investigate('relapsed');
    await temporary(relapse, arm);
    check('third', (await f.relapse()) === 503);
    const mixed = await investigate('mixed');
    check('settled', (await f.repair()) === 200);
    check('newFault', (await f.loseInput()) === 503);
    await investigate('changed');
    const book = incidentMemory(cwd, config, mixed);
    check(
      'contrast',
      book.options.some((o) => o.cases === 2 && o.favorable === 1 && o.relapsed === 1),
    );
    for (const id of [cold, recurrent, relapse, mixed])
      followupReport(cwd, config, id, !!values.keep);
    check(
      'immutable',
      [...snapshots].every(([file, md]) => readFileSync(join(cwd, file), 'utf8') === md),
    );
    check('scope', remote.denied() === 0);
  } finally {
    try {
      await closeExecRuntime();
      await remote?.close();
    } finally {
      await f.cleanup();
    }
  }
}
try {
  const controls = arms.map(control);
  progress(alias, '/', model, '· pruebas de memoria', ...(values.keep ? [root] : []));
  for (const row of controls) {
    const { arm } = row;
    signal.throwIfAborted();
    try {
      await run(row);
    } catch (e) {
      signal.throwIfAborted();
      errors.push(arm);
      progress(
        arm,
        '· error',
        e instanceof Error
          ? e.message.replaceAll(canary, '[redacted]').slice(0, 240)
          : 'desconocido',
      );
    }
  }
  const total = arms.length * stages.length;
  const output = json({ alias, model, passed, total, errors, results, controls });
  if (values.keep) writeFileSync(join(root, 'results.json'), output);
  process.stdout.write(output);
  if (
    passed !== total ||
    errors.length ||
    controls.some((r) => !Object.values(r.checks).every(Boolean))
  )
    process.exitCode = 1;
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
  if (!values.keep) rmSync(root, { recursive: true, force: true });
}
