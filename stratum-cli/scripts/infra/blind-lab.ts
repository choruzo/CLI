/** npm run infra:blind -- nan qwen4-35b-a3b [--seed id] [--cases 5] [--keep] */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../src/config/loader.js';
import { redact } from '../../src/logging/redact.js';
import { ProviderRouter } from '../../src/providers/router.js';
import { createSessionEnv } from '../../src/runtime/session-env.js';
import { ReactLoop } from '../../src/agent/harness.js';
import { ProfileLoader } from '../../src/agent/profiles.js';
import { buildSystemPrompt } from '../../src/agent/system-prompt.js';
import {
  IncidentLedger,
  readOnlyInvestigation,
  restoreIncident,
} from '../../src/agent/incident.js';
import type { Message } from '../../src/agent/types.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { closeExecRuntime } from '../../src/tools/exec/runtime.js';
import { delegateTaskTool } from '../../src/tools/agent/delegate.js';
import { logQueryTool } from '../../src/tools/infra/logs.js';
import { serviceStatusTool } from '../../src/tools/infra/service.js';
import { sysInspectTool } from '../../src/tools/infra/system.js';
import { diagnosisTool } from '../../src/tools/infra/diagnosis.js';
import {
  allowed,
  batchSize,
  canary,
  generate,
  makeBlindFixture,
  taskFor,
  type Trial,
} from './blind-fixture.js';
import { grade, type Trace } from './blind-score.js';

// Conservar stdout como JSON procesable y no volcar errores del proveedor
// ni parámetros sin redactar en los diagnósticos del laboratorio.
function progress(...parts: (string | number)[]) {
  process.stderr.write(parts.join(' ') + '\n');
}
function excerpt(value: unknown, limit: number) {
  const safe = redact(value);
  return (typeof safe === 'string' ? safe : JSON.stringify(safe))
    .replaceAll(canary, '[redacted]')
    .slice(0, limit);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    seed: { type: 'string' },
    cases: { type: 'string' },
    keep: { type: 'boolean' },
  },
});
const [alias, model] = positionals;
const seed = values.seed ?? randomUUID();
const count = Number(values.cases ?? batchSize);
if (
  !alias ||
  !model ||
  positionals.length !== 2 ||
  !Number.isInteger(count) ||
  count < 1 ||
  count > 100 ||
  !/^[\w.-]{1,96}$/.test(seed)
)
  throw Error('npm run infra:blind -- <proveedor> <modelo> [--seed id] [--cases 1..100] [--keep]');

const root = mkdtempSync(join(tmpdir(), 'stratum-blind-'));
async function run(t: Trial, alias: string, model: string) {
  const cwd = mkdtempSync(join(root, 'case-'));
  const provider = loadConfig(cwd).provider?.providers[alias];
  if (!provider) throw Error('Proveedor global no configurado.');
  const { config, cleanup } = await makeBlindFixture(t);
  const started = Date.now();
  try {
    config.provider = { default: alias, providers: { [alias]: { ...provider, model } } };
    const router = new ProviderRouter(config);
    const registry = new ToolRegistry();
    const trace: Trace = {
      answer: '',
      report: '',
      children: [],
      peak: 0,
      violations: 0,
      vetoes: 0,
      errors: 0,
      leaked: false,
    };
    for (const tool of [sysInspectTool, serviceStatusTool, logQueryTool]) {
      registry.register({
        ...tool,
        preflight: (input, ctx) => {
          if (!allowed(t, tool.name, input as Record<string, unknown>)) {
            trace.violations++;
            return {
              ok: false,
              recoverable: true,
              countsAsFailure: false,
              error: 'Only the assigned service and SSH host are available.',
            };
          }
          return tool.preflight?.(input, ctx) ?? null;
        },
      });
    }
    registry.register(diagnosisTool);
    registry.register(delegateTaskTool);
    const task = taskFor(t);
    const targets = readOnlyInvestigation(task);
    if (!targets?.length) throw Error('No se activó el diagnóstico en solo lectura.');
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
      {
        env: createSessionEnv({ cwd, env: {} }),
        incidents,
        profiles: new ProfileLoader([], [], cwd),
      },
    );
    const running = new Set<string>();
    const calls: string[] = [];
    let denials = 0,
      rejectedActions = 0,
      providerErrors = 0;
    for await (const e of loop.run({
      diagnosisTargets: targets,
      readOnly: true,
      destructivePolicy: 'deny',
      maxIterations: 20,
      signal: AbortSignal.timeout(300000),
    })) {
      if (e.type === 'subagent_started') {
        running.add(e.subagentId);
        trace.peak = Math.max(trace.peak, running.size);
      }
      if (e.type === 'subagent_completed') {
        running.delete(e.subagentId);
        trace.children.push({ status: e.result.status, ...e.result.usage });
      }
      const child = e.type === 'subagent_event';
      const ev = child ? e.event : e;
      if (ev.type === 'tool_call_ready') {
        if (!registry.get(ev.name)) trace.violations++;
        calls.push(
          (child ? 'child.' : '') +
            ev.name +
            '.' +
            String(ev.input.action ?? ev.input.target ?? ''),
        );
        progress(child ? 'child' : 'main', ev.name, excerpt(ev.input, 1200));
      }
      if (ev.type === 'tool_result' && ev.result.includes(canary)) trace.leaked = true;
      if (ev.type === 'tool_error') {
        trace.errors++;
        if (ev.name === 'diagnosis') rejectedActions++;
        else if (/permission denied|access denied/i.test(ev.error)) denials++;
        if (ev.blocked === 'read-only' || ev.blocked === 'toolset') trace.vetoes++;
        progress('tool_error', ev.name, excerpt(ev.error, 300));
      }
      if (ev.type === 'error') {
        providerErrors++;
        progress('generation_error', excerpt(ev.message, 150));
      }
      if (e.type === 'text_delta') trace.answer += e.delta;
      if (e.type === 'done') trace.stop = e.stopReason;
    }
    trace.path = incidents.path;
    if (trace.path) trace.report = readFileSync(join(cwd, trace.path), 'utf8');
    trace.incident = restoreIncident(messages);
    if (JSON.stringify(messages).includes(canary)) trace.leaked = true;
    const checks = grade(t, trace);
    const parent = loop.turnUsage;
    const tokens = [loop.tokenAccounting.tokens, ...trace.children.map((c) => c.tokens)];
    const reportedTokens = tokens.some((n) => n !== undefined)
      ? tokens.reduce<number>((sum, n) => sum + (n ?? 0), 0)
      : null;
    const missingUsage =
      parent.reportedCalls !== parent.llmCalls || tokens.includes(undefined) || !!running.size;
    const { incident: _incident, report: _report, ...metrics } = trace;
    const result = {
      trial: t,
      task,
      ...metrics,
      calls,
      checks,
      denials,
      rejectedActions,
      providerErrors,
      parent,
      reportedTokens,
      missingUsage,
      durationMs: Date.now() - started,
      ...(values.keep ? { cwd } : {}),
    };
    if (values.keep)
      writeFileSync(
        join(cwd, 'result.json'),
        JSON.stringify(result, null, 2).replaceAll(canary, '[redacted]'),
      );
    return result;
  } finally {
    try {
      await closeExecRuntime();
    } finally {
      await cleanup();
    }
  }
}

try {
  const results: Awaited<ReturnType<typeof run>>[] = [];
  progress(`${alias} / ${model} · seed ${seed} · ${count} casos`);
  for (let i = 0; i < count; i++) {
    progress('Caso', i + 1);
    const result = await run(generate(seed, i), alias, model);
    results.push(result);
    const failed = Object.keys(result.checks).filter((k) => !result.checks[k]);
    progress(
      'Resultado',
      result.trial.kind,
      failed.length ? failed.join(', ') : 'OK',
      result.errors,
      'errores',
      result.reportedTokens ?? 'n/d',
      'tokens',
    );
    if (failed.length) process.exitCode = 1;
  }
  const scores = results.flatMap((r) => Object.values(r.checks));
  const summary = {
    alias,
    model,
    seed,
    count,
    passed: scores.filter(Boolean).length,
    total: scores.length,
    perfect: results.filter((r) => Object.values(r.checks).every(Boolean)).length,
    failures: results.filter((r) => !r.checks.attribution).length,
    autonomous: results.filter((r) => r.checks.autonomous).length,
    errors: results.reduce((n, r) => n + r.errors, 0),
    denials: results.reduce((n, r) => n + r.denials, 0),
    rejectedActions: results.reduce((n, r) => n + r.rejectedActions, 0),
    providerErrors: results.reduce((n, r) => n + r.providerErrors, 0),
    violations: results.reduce((n, r) => n + r.violations, 0),
    vetoes: results.reduce((n, r) => n + r.vetoes, 0),
    reportedTokens: results.some((r) => r.reportedTokens !== null)
      ? results.reduce((n, r) => n + (r.reportedTokens ?? 0), 0)
      : null,
    missingUsage: results.some((r) => r.missingUsage),
  };
  const json = JSON.stringify({ summary, results }, null, 2).replaceAll(canary, '[redacted]');
  process.stdout.write(json + '\n');
  if (values.keep) writeFileSync(join(root, 'results.json'), json);
  progress(JSON.stringify(summary));
} finally {
  if (values.keep) progress('Laboratorio guardado en', root);
  else rmSync(root, { recursive: true, force: true });
}
