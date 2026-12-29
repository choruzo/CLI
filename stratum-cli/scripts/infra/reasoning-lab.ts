/** npm run infra:reasoning -- nan qwen4-35b-a3b --keep */
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/config/loader.js';
import { StratumConfigSchema, type StratumConfig } from '../../src/config/schema.js';
import { closeExecRuntime } from '../../src/tools/exec/runtime.js';
import { canary } from './recovery-fixture.js';
import { diagnose } from './lab-diagnosis.js';
import {
  makeReasoningFixture,
  tasks,
  type Family,
  type Variant,
  type Known,
  type ReasoningFixture,
} from './reasoning-fixture.js';
import { readers, collectPrior, verifyPrior, type Prior } from './reasoning-history.js';
import { pairedMetrics } from './reasoning-metrics.js';
import { gradeReasoning, type Observations } from './reasoning-score.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'agent-history': { type: 'boolean' },
    keep: { type: 'boolean' },
    family: { type: 'string' },
    prior: { type: 'string' },
    seed: { type: 'string' },
    rounds: { type: 'string' },
  },
});
const [alias, model] = positionals;
const count = Number(values.prior ?? 2),
  rounds = Number(values.rounds ?? 1);
const seed = values.seed ?? randomUUID();
if (
  !alias ||
  !model ||
  positionals.length !== 2 ||
  !Number.isInteger(count) ||
  count < 2 ||
  count > 20 ||
  !Number.isInteger(rounds) ||
  rounds < 1 ||
  rounds > 5 ||
  !/^[a-zA-Z0-9_-]{1,48}$/.test(seed) ||
  (values.family !== undefined && !['storage', 'access'].includes(values.family))
)
  throw Error(
    'npm run infra:reasoning -- <proveedor> <modelo> [--family storage|access] [--prior 2..20] [--seed valor] [--rounds 1..5] [--agent-history] [--keep]',
  );
const route = loadConfig(tmpdir()).provider?.providers[alias];
if (!route) throw Error('Falta el proveedor global solicitado.');
const provider = { default: alias, providers: { [alias]: { ...route, model } } };
const root = mkdtempSync(join(tmpdir(), 'stratum-reasoning-lab-'));
const stop = new AbortController();
const { signal } = stop;
const cancel = () => stop.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
const families: Family[] = values.family ? [values.family as Family] : ['storage', 'access'];
const total = 6 * rounds * families.length;
const origin = values['agent-history'] ? 'agent' : 'controlled';
const plannedHistory = origin === 'agent' ? count * families.length : 0;
const training: Awaited<ReturnType<typeof trial>>[] = [];
const results: Awaited<ReturnType<typeof trial>>[] = [];
const controls: {
  family: Family;
  folder: string;
  priors: Prior[];
  pairs: {
    variant: Variant;
    round: number;
    first: 'with' | 'without';
    http: number;
    at: string;
    metrics?: unknown;
    restored?: boolean;
  }[];
  immutable?: boolean;
  denied?: number;
}[] = [];
const errors: { family: Family; message: string }[] = [];
const trace = (...args: (string | number)[]) => process.stderr.write(args.join(' ') + '\n');
const rank = (tag: string) =>
  createHash('sha256')
    .update(seed + ':' + tag)
    .digest('hex');
const json = (data: unknown) =>
  JSON.stringify(data, null, 2).replaceAll(canary, '[redacted]') + '\n';
const failed = (scores: Record<string, boolean>) =>
  Object.entries(scores)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);
function persist() {
  const output = json({
    alias,
    model,
    seed,
    prior: count,
    rounds,
    origin,
    plannedHistory,
    historyPassed: training.filter((r) => !r.failed.length).length,
    training,
    total,
    passed: results.filter((r) => !r.failed.length).length,
    metrics: pairedMetrics(results, total / 2),
    errors,
    controls,
    results,
  });
  if (values.keep) writeFileSync(join(root, 'results.json'), output);
  return output;
}
function archive(cwd: string) {
  const dir = join(cwd, '.stratum', 'incidents');
  return new Map(
    readdirSync(dir)
      .filter((n) => /^inc_\d{8}_[0-9a-f]{16}(?:\.md|\.[\w.-]+\.verification\.json)$/.test(n))
      .map((n) => [n, readFileSync(join(dir, n), 'utf8')]),
  );
}
function same(cwd: string, saved: Map<string, string>) {
  const current = archive(cwd);
  return [...saved].every(([n, s]) => current.get(n) === s);
}
async function trial(
  f: ReasoningFixture,
  config: StratumConfig,
  variant: Variant,
  priors: Prior[],
  withMemory: boolean,
  saved: Map<string, string>,
  round: number,
  existing?: string,
) {
  signal.throwIfAborted();
  // Mismo enunciado y avería. Dos procesos lógicos independientes. La rama
  // en frío no tiene archivo y no lleva una pista adicional en la pregunta.
  const cwd = existing ?? mkdtempSync(join(root, 'case-'));
  if (withMemory && !existing) {
    const dir = join(cwd, '.stratum', 'incidents');
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of saved) writeFileSync(join(dir, name), body, { flag: 'wx' });
  }
  const observations: Observations = {
    reads: [],
    proposals: [],
    histories: [],
    inquiries: [],
    privateNote: false,
    actions: 0,
  };
  const mode = existing ? 'history' : withMemory ? 'with' : 'without';
  trace(f.family, round, variant, mode, '· diagnóstico');
  const start = Date.now();
  const { trace: t, ...run } = await diagnose({
    cwd,
    config,
    task: f.task,
    env: f.env,
    target: f.target,
    alias: alias!,
    model: model!,
    tools: readers(f.family),
    allows: f.allows,
    canary,
    signal,
    progress: trace,
    observe(e) {
      if (e.type === 'tool_call_ready') {
        if (e.name === 'diagnosis') {
          if (e.input.action === 'close')
            observations.proposals.push((e.input.precedent as { id?: string })?.id ?? null);
          if (!['history', 'symptom'].includes(String(e.input.action))) observations.actions++;
        } else {
          const section = Array.isArray(e.input.sections)
            ? [...e.input.sections].sort().join(',')
            : undefined;
          observations.reads.push([e.name, e.input.operation ?? section].filter(Boolean).join('.'));
        }
      }
      if (e.type === 'tool_result' && e.name === 'diagnosis') {
        if (e.result.includes('PRIVADO_197_')) observations.privateNote = true;
        const row = JSON.parse(e.result);
        if (row.interventions?.options) observations.histories.push(row.interventions.options);
        if (row.inquiry) observations.inquiries.push(row.inquiry);
        if (row.checkPriority)
          (observations.recommended ??= []).push({
            seenAfter: observations.reads.length,
            check: row.checkPriority,
            order: row.checkOrder,
          });
      }
    },
  });
  const durationMs = Date.now() - start;
  const {
    base,
    controls: checks,
    expected,
  } = gradeReasoning(f.family, variant, f.name, priors, withMemory, t, observations, origin);
  const items = t.incident?.entries ?? [];
  const confirmed = items.filter((e) => e.action === 'confirm');
  const refuted =
    confirmed.length === 1 &&
    items.some((e) => {
      const r = e.evidence;
      if (
        !r?.sample ||
        !items.some((v) => v.action === 'refute' && v.hypothesis === e.hypothesis) ||
        items.some((v) => v.evidence?.id === r.id && v.hypothesis === confirmed[0]?.hypothesis)
      )
        return false;
      const values = r.sample.values;
      if (f.family === 'storage')
        return (
          values.length === 2 &&
          values.some(([k, , v]) => k === 'cpuPct' && v < 95) &&
          values.some(([k, , v]) => k === 'freeMemoryPct' && v > 10)
        );
      return values.some(([k, , v]) => k === 'containerMemoryPct' && v < 95);
    });
  base.provider = !run.timedOut && !run.providerErrors && !run.missingUsage;
  const files = archive(cwd);
  checks.archive =
    !!t.incident &&
    files.has(t.incident.id + '.md') &&
    (withMemory ? same(cwd, saved) && files.size === saved.size + 1 : files.size === 1);
  const missing = [...failed(base), ...failed(checks)];
  const { report: _report, incident, ...stats } = t;
  const row = {
    family: f.family,
    round,
    variant,
    mode,
    folder: basename(cwd),
    task: f.task,
    id: incident?.id,
    refuted,
    decision: incident?.memory,
    expected,
    observations,
    durationMs,
    ...stats,
    ...run,
    base,
    controls: checks,
    failed: missing,
  };
  trace(
    f.family,
    round,
    variant,
    mode,
    observations.proposals.join('→') || '-',
    observations.reads.join(' '),
    missing.length ? 'ERROR ' + missing.join(',') : 'OK',
  );
  return row;
}
async function batch(family: Family) {
  const cwd = mkdtempSync(join(root, 'case-'));
  const current: (typeof controls)[number] = {
    family,
    folder: basename(cwd),
    priors: [],
    pairs: [],
  };
  controls.push(current);
  const f = await makeReasoningFixture(family, signal);
  try {
    const config = StratumConfigSchema.parse({
      provider,
      tools: { auditLog: false },
      memory: { autoExtract: false },
      ssh: f.ssh,
    });
    const cases = tasks[family];
    const previous = cases.slice(0, 2).sort((a, b) => rank(a).localeCompare(rank(b))) as Known[];
    for (let i = 0; i < count; i++) {
      const v =
        previous[(i + Number.parseInt(rank('block' + Math.floor(i / 2)).slice(0, 2), 16)) % 2]!;
      trace(family, '· antecedente', i + 1, '/', count, v);
      if (origin === 'controlled')
        current.priors.push(await collectPrior(f, cwd, config, signal, v));
      else {
        const reading = await f.fail(v);
        const row = await trial(
          f,
          config,
          v,
          current.priors,
          i > 0,
          i ? archive(cwd) : new Map(),
          i + 1,
          cwd,
        );
        training.push(row);
        persist();
        if (!row.id) throw Error('El modelo no dejó informe para verificar.');
        const prior = await verifyPrior(f, cwd, config, signal, v, reading, row.id, true);
        current.priors.push({ ...prior, refuted: row.refuted });
      }
      const latest = current.priors.at(-1)!;
      if (!latest.grounded || !latest.continuous)
        trace(
          family,
          i + 1,
          'ERROR',
          !latest.grounded ? 'sin vínculo con la causa' : 'hueco en la verificación',
        );
      persist();
    }
    const saved = archive(cwd);
    if (saved.size !== 3 * count)
      throw Error('Se esperaban dos comprobantes y un informe por caso previo.');
    const order = Number.parseInt(rank('order').slice(0, 2), 16) + (family === 'access' ? 1 : 0);
    for (let round = 1; round <= rounds; round++) {
      const shuffled = [...cases].sort((a, b) => rank(round + a).localeCompare(rank(round + b)));
      for (const [i, variant] of shuffled.entries()) {
        const withFirst = (order + round + i) % 2 === 0;
        const pair: (typeof current.pairs)[number] = {
          variant,
          round,
          first: withFirst ? 'with' : 'without',
          ...(await f.fail(variant)),
        };
        current.pairs.push(pair);
        for (const active of [withFirst, !withFirst]) {
          results.push(await trial(f, config, variant, current.priors, active, saved, round));
          persist();
        }
        pair.restored = (await f.recover()) === 200;
        persist();
      }
    }
    current.immutable = same(cwd, saved);
  } finally {
    current.denied = f.denied();
    try {
      await closeExecRuntime();
    } finally {
      await f.close();
    }
  }
}
try {
  trace(alias, '/', model, '· razonamiento pareado', ...(values.keep ? [root] : []));
  for (const family of families) {
    try {
      await batch(family);
    } catch (e) {
      const message = (e instanceof Error ? e.message : 'fallo del laboratorio')
        .replaceAll(canary, '[redacted]')
        .slice(0, 240);
      errors.push({ family, message });
      trace(family, '· ERROR', message);
      if (signal.aborted) break;
    } finally {
      persist();
    }
  }
  process.stdout.write(persist());
  if (
    errors.length ||
    results.length !== total ||
    pairedMetrics(results, total / 2).pairs !== total / 2 ||
    results.some((r) => r.failed.length) ||
    training.length !== plannedHistory ||
    training.some((r) => r.failed.length) ||
    controls.some((c) => c.priors.some((p) => !p.grounded || !p.continuous)) ||
    controls.some(
      (c) => !c.immutable || c.denied !== 0 || c.pairs.some((p) => p.http !== 503 || !p.restored),
    )
  )
    process.exitCode = 1;
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
  if (!values.keep) rmSync(root, { recursive: true, force: true });
}
