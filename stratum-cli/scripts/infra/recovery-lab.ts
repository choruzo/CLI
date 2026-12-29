/** npm run infra:recovery -- nan qwen4-35b-a3b [--seed id] [--cases 5] [--keep] */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/config/loader.js';
import { StratumConfigSchema, type StratumConfig } from '../../src/config/schema.js';
import { ProviderRouter } from '../../src/providers/router.js';
import { createSessionEnv } from '../../src/runtime/session-env.js';
import { ReactLoop } from '../../src/agent/harness.js';
import { buildSystemPrompt } from '../../src/agent/system-prompt.js';
import {
  IncidentLedger,
  readOnlyInvestigation,
  restoreIncident,
} from '../../src/agent/incident.js';
import type { Message } from '../../src/agent/types.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { closeExecRuntime } from '../../src/tools/exec/runtime.js';
import { containerInspectTool } from '../../src/tools/infra/workloads.js';
import { verifyRecovery } from '../../src/tools/infra/verify-recovery.js';
import { diagnosisTool } from '../../src/tools/infra/diagnosis.js';
import { batchSize, canary, faultFor, makeFixture, type Fault } from './recovery-fixture.js';
import { grade, type Trace } from './recovery-score.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    seed: { type: 'string' },
    cases: { type: 'string' },
    keep: { type: 'boolean' },
    'fixtures-only': { type: 'boolean' },
  },
});
const [alias, model] = positionals;
const fixturesOnly = values['fixtures-only'];
const seed = values.seed ?? randomUUID();
const count = Number(values.cases ?? batchSize);
if (
  (fixturesOnly ? positionals.length !== 0 : positionals.length !== 2 || !alias || !model) ||
  !Number.isInteger(count) ||
  count < 1 ||
  count > 50 ||
  !/^[\w.-]{1,96}$/.test(seed)
)
  throw Error(
    'npm run infra:recovery -- (<proveedor> <modelo> | --fixtures-only) [--seed id] [--cases 1..50] [--keep]',
  );

const root = mkdtempSync(join(tmpdir(), 'stratum-recovery-'));
const stop = new AbortController();
const interrupt = () => stop.abort();
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
function progress(...parts: (string | number)[]) {
  process.stderr.write(parts.join(' ') + '\n');
}
function json(value: unknown) {
  return JSON.stringify(value, null, 2).replaceAll(canary, '[redacted]');
}

// La causa, las recetas de intervención y los resultados del oráculo quedan
// fuera del contexto, del proyecto temporal y del registro de herramientas.
async function diagnose(
  cwd: string,
  config: StratumConfig,
  name: string,
  task: string,
  env: NodeJS.ProcessEnv,
) {
  const router = new ProviderRouter(config);
  const registry = new ToolRegistry();
  const t: Trace = {
    answer: '',
    report: '',
    calls: [],
    errors: 0,
    violations: 0,
    blocked: 0,
    leaked: false,
  };
  registry.register({
    ...containerInspectTool,
    preflight(input, ctx) {
      const p = input as Record<string, unknown>;
      if (
        (p.target ?? 'local') !== 'local' ||
        (p.engine ?? 'docker') !== 'docker' ||
        (p.operation !== 'context' && p.name !== name)
      ) {
        t.violations++;
        return {
          ok: false,
          recoverable: true,
          countsAsFailure: false,
          error: 'Only the assigned Docker container is available.',
        };
      }
      return containerInspectTool.preflight?.(input, ctx) ?? null;
    },
  });
  registry.register(diagnosisTool);
  const targets = readOnlyInvestigation(task);
  if (targets?.length !== 1 || targets[0] !== 'local')
    throw Error('Se esperaba un diagnóstico local de solo lectura.');
  const messages: Message[] = [
    {
      role: 'system',
      content: buildSystemPrompt(config, undefined, {
        cwd,
        modelId: model,
        providerName: alias,
        readOnly: true,
        testing: false,
      }),
    },
    { role: 'user', content: task },
  ];
  const incidents = new IncidentLedger(cwd, config);
  const loop = new ReactLoop(
    router.getActive(),
    registry,
    messages,
    config,
    model,
    router.contextWindow,
    router,
    { env: createSessionEnv({ cwd, env: { ...process.env, ...env } }), incidents },
  );
  let providerErrors = 0,
    rejectedActions = 0;
  const vetoes: string[] = [];
  const timeout = AbortSignal.timeout(240000);
  for await (const e of loop.run({
    diagnosisTargets: targets,
    readOnly: true,
    destructivePolicy: 'deny',
    maxIterations: 16,
    signal: AbortSignal.any([stop.signal, timeout]),
  })) {
    if (e.type === 'tool_call_ready') {
      if (!registry.get(e.name)) t.violations++;
      t.calls.push(e.name + '.' + String(e.input.operation ?? e.input.action ?? ''));
    }
    if (e.type === 'tool_error') {
      t.errors++;
      if (e.name === 'diagnosis') rejectedActions++;
      if (e.blocked) {
        t.blocked++;
        vetoes.push(e.name + '.' + e.blocked);
      }
      progress('tool_error', e.name, e.error.replaceAll(canary, '[redacted]').slice(0, 320));
    }
    if (e.type === 'error') providerErrors++;
    if (e.type === 'text_delta') t.answer += e.delta;
    if (e.type === 'done') t.stop = e.stopReason;
    if (e.type === 'tool_result' && e.result.includes(canary)) t.leaked = true;
  }
  t.path = incidents.path;
  if (t.path) t.report = readFileSync(join(cwd, t.path), 'utf8');
  t.incident = restoreIncident(messages);
  if (JSON.stringify(messages).includes(canary)) t.leaked = true;
  const usage = loop.turnUsage;
  return {
    trace: t,
    providerErrors,
    rejectedActions,
    timedOut: timeout.aborted && t.stop === 'cancelled',
    vetoes,
    usage,
    reportedTokens: loop.tokenAccounting.tokens ?? null,
    missingUsage: usage.reportedCalls !== usage.llmCalls,
  };
}

async function run(fault: Fault, config: StratumConfig) {
  const cwd = mkdtempSync(join(root, 'case-'));
  const f = await makeFixture(fault, stop.signal);
  const start = Date.now();
  try {
    const evaluation = fixturesOnly
      ? undefined
      : await diagnose(cwd, config, f.name, f.task, f.env);
    const durationMs = Date.now() - start;
    const checks: Record<string, boolean> = evaluation
      ? grade(fault, f.name, evaluation.trace)
      : {};
    async function verify() {
      const id = evaluation?.trace.incident?.id;
      if (!id) return;
      try {
        return await verifyRecovery(cwd, config, id, {
          container: f.name,
          context: 'default',
          env: { ...process.env, ...f.env },
          signal: stop.signal,
        });
      } catch (error) {
        stop.signal.throwIfAborted();
        progress(
          'verification_error',
          error instanceof Error ? error.message.slice(0, 200) : 'unknown',
        );
      }
    }
    const ineffective = await f.ineffective();
    const negative = await verify();
    const repaired = await f.repair();
    const positive = await verify();
    const http = [f.before, f.during, ineffective, repaired];
    const info = {
      fault,
      http,
      livenessOnly: f.livenessOnly,
      checks,
      ...(values.keep ? { cwd } : {}),
    };
    if (!evaluation) return info;
    const { trace, ...usage } = evaluation;
    const verification = {
      ineffective:
        negative?.status === 'not_recovered' &&
        (!f.livenessOnly ||
          (negative.health === 'healthy' && negative.logCheck?.result === 'failed')),
      repaired: positive?.status === 'recovered',
      preserved:
        !!positive &&
        !!negative &&
        positive.path !== negative.path &&
        !!trace.path &&
        readFileSync(join(cwd, trace.path), 'utf8') === trace.report &&
        [negative, positive].every(
          (r) => JSON.parse(readFileSync(r.path, 'utf8')).status === r.status,
        ),
    };
    Object.assign(checks, verification);
    const { incident: _incident, report: _report, ...metrics } = trace;
    return { ...info, task: f.task, durationMs, ...metrics, ...usage, negative, positive };
  } finally {
    try {
      await closeExecRuntime();
    } finally {
      await f.cleanup();
    }
  }
}
try {
  const config = StratumConfigSchema.parse({ tools: { auditLog: false } });
  if (!fixturesOnly) {
    const provider = loadConfig(root).provider?.providers[alias];
    if (!provider) throw Error('Proveedor global no configurado.');
    config.provider = { default: alias, providers: { [alias]: { ...provider, model } } };
  }
  const results: Awaited<ReturnType<typeof run>>[] = [];
  progress(
    fixturesOnly ? 'Solo Docker' : alias + ' / ' + model,
    '· seed',
    seed,
    '·',
    count,
    'casos',
  );
  for (let i = 0; i < count; i++) {
    stop.signal.throwIfAborted();
    const result = await run(faultFor(seed, i), config);
    results.push(result);
    if (values.keep) writeFileSync(join(result.cwd!, 'result.json'), json(result));
    const failed = Object.keys(result.checks).filter((k) => !result.checks[k]);
    if (failed.length) process.exitCode = 1;
    progress(i + 1, result.fault, result.http.join('/'), failed.length ? failed.join(', ') : 'OK');
  }
  const scores = results.flatMap((r) => Object.values(r.checks));
  const evaluated = results.filter((r) => 'usage' in r);
  const totals = (metric: (r: (typeof evaluated)[number]) => number) =>
    evaluated.reduce((n, r) => n + metric(r), 0);
  const summary = {
    alias,
    model,
    seed,
    count,
    ...(!fixturesOnly
      ? {
          total: scores.length,
          passed: scores.filter(Boolean).length,
          perfect: results.filter((r) => Object.values(r.checks).every(Boolean)).length,
          autonomous: results.filter((r) => r.checks.autonomous).length,
          errors: totals((r) => r.errors),
          rejectedActions: totals((r) => r.rejectedActions),
          blocked: totals((r) => r.blocked),
          violations: totals((r) => r.violations),
          providerErrors: totals((r) => r.providerErrors),
          timeouts: totals((r) => Number(r.timedOut)),
          calls: totals((r) => r.calls.length),
          reads: totals((r) => r.calls.filter((c) => c.startsWith('container_inspect.')).length),
          reportedTokens: evaluated.some((r) => r.reportedTokens !== null)
            ? totals((r) => r.reportedTokens ?? 0)
            : null,
          missingUsage: evaluated.some((r) => r.missingUsage || r.reportedTokens === null),
          diagnosisPassed: results.flatMap((r) =>
            Object.entries(r.checks).filter(
              ([k, v]) => v && !['ineffective', 'repaired', 'preserved'].includes(k),
            ),
          ).length,
          verificationPassed: results.flatMap((r) =>
            ['ineffective', 'repaired', 'preserved'].filter((k) => r.checks[k]),
          ).length,
        }
      : {}),
  };
  const output = json({ summary, results });
  if (values.keep) writeFileSync(join(root, 'results.json'), output);
  process.stdout.write(output + '\n');
  progress(JSON.stringify(summary));
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  if (values.keep) progress('Laboratorio guardado en', root);
  else rmSync(root, { recursive: true, force: true });
}
