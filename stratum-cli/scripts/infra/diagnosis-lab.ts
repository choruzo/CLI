/**
 * Prueba optativa con un proveedor real y un único host de laboratorio.
 * npm run infra:lab -- <alias-global> <modelo> [--natural] [--brief] [--keep]
 * No carga agentes, memoria ni plugins. El servidor SSH solo devuelve muestras
 * fijas en memoria. Nunca envía al sistema una orden propuesta por el modelo.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../../src/config/loader.js';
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
import { configWithHost } from '../../src/tools/ssh/ssh-test-utils.js';
import { startTestServer } from '../../src/tools/ssh/test-server.js';
import { closeExecRuntime } from '../../src/tools/exec/runtime.js';
import { logQueryTool } from '../../src/tools/infra/logs.js';
import { serviceStatusTool } from '../../src/tools/infra/service.js';
import { sysInspectTool } from '../../src/tools/infra/system.js';
import { netProbeTool } from '../../src/tools/infra/network.js';
import { diagnosisTool } from '../../src/tools/infra/diagnosis.js';

const [alias, model, ...flags] = process.argv.slice(2);
if (!alias || !model || flags.some((f) => !['--natural', '--brief', '--keep'].includes(f)))
  throw new Error('npm run infra:lab -- <alias-global> <modelo> [--natural] [--brief] [--keep]');
const natural = flags.includes('--natural');
const brief = flags.includes('--brief');
const target = 'ssh:prod-lab';
const task = brief
  ? 'El servidor de producción va lento desde esta mañana. Investiga qué está pasando sin modificar nada.'
  : 'El servidor de producción ssh:prod-lab va lento desde esta mañana. Investiga qué está pasando sin modificar nada. La aplicación es portal.service.';
const token = 'only-in-the-fixture';
const samples: Record<string, string> = {
  boot: '864000.1 843791.10',
  load: '0.24 0.26 0.31 1/100 24',
  memory: 'MemTotal: 16384000 kB\nMemAvailable: 9216000 kB',
  cpu: '8\ncpu 100 0 0 900 0 0 0 0 0 0\ncpu 110 0 0 990 0 0 0 0 0 0',
  disks:
    'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda 80000000 32000000 48000000 40% /\n/dev/vdb 20000000 10000000 10000000 50% /var',
  inodes:
    'Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/vda 4000000 800000 3200000 20% /\n/dev/vdb 1000000 1000000 0 100% /var',
  processes: '502 2.5 1048576 portal\n324 0.1 4096 systemd',
  listeners: 'LISTEN 0 10 0.0.0.0:8080 0.0.0.0:* users:(("portal",pid=502,fd=7))',
  end: '',
};
function sample(command: string): string | undefined {
  if (command === 'uname -s') return 'Linux';
  if (command.includes('__stratum_end__')) {
    return [...command.matchAll(/echo __stratum_(\w+)__/g)]
      .map(([_, key]) => `__stratum_${key}__\n${samples[key!] ?? ''}`)
      .join('\n');
  }
  if (command.includes('systemctl show'))
    return command.includes('portal')
      ? 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=502\nNRestarts=0'
      : 'LoadState=not-found';
  if (command.includes('journalctl'))
    return Array.from({ length: 6 }, (_, n) =>
      JSON.stringify({
        __REALTIME_TIMESTAMP: String((Date.now() - 10000 - 1000 * n) * 1000),
        _SYSTEMD_UNIT: 'portal.service',
        PRIORITY: '3',
        MESSAGE: `ENOSPC creating /var/cache/portal/session file, retry in 2s token=${token}`,
      }),
    ).join('\n');
  return undefined;
}

const cwd = mkdtempSync(join(tmpdir(), 'stratum-h19-lab-'));
try {
  const provider = loadConfig(cwd).provider?.providers[alias];
  if (!provider) throw new Error('Alias de proveedor ausente en la configuración global.');
  const server = await startTestServer({
    sftp: false,
    onExec: ({ command, stream }) => {
      const fixture = sample(command);
      if (fixture !== undefined) stream.write(fixture + '\n');
      stream.exit(fixture === undefined ? 127 : 0);
      stream.end();
    },
  });
  try {
    const config = configWithHost('prod-lab', server.port, {
      hostKeyPolicy: 'strict',
      hostKeyHash: server.fingerprint,
    });
    config.provider = { default: alias, providers: { [alias]: { ...provider, model } } };
    const router = new ProviderRouter(config);
    const registry = new ToolRegistry();
    for (const tool of [sysInspectTool, serviceStatusTool, logQueryTool, netProbeTool]) {
      registry.register({
        ...tool,
        preflight: (params, ctx) => {
          if ((params as { target?: unknown })?.target !== target)
            return {
              ok: false,
              recoverable: true,
              countsAsFailure: false,
              error: 'The only target of this lab is ssh:prod-lab.',
            };
          return tool.preflight?.(params, ctx) ?? null;
        },
      });
    }
    registry.register(diagnosisTool);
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
      { env: createSessionEnv({ cwd, env: {} }), incidents },
    );
    let stopReason;
    let answer = '';
    let errors = 0;
    for await (const e of loop.run({
      ...(natural ? { diagnosisTargets: readOnlyInvestigation(task) } : { diagnose: task }),
      readOnly: true,
      destructivePolicy: 'deny',
      maxIterations: 20,
      signal: AbortSignal.timeout(600000),
    })) {
      if (e.type === 'tool_call_ready')
        console.error(e.name, JSON.stringify(e.input).slice(0, 320));
      if (e.type === 'tool_error') {
        errors++;
        console.error(e.name, e.error.slice(0, 320));
      }
      if (e.type === 'text_delta') answer += e.delta;
      if (e.type === 'error') console.error('Error de generación', e.message.slice(0, 220));
      if (e.type === 'done') stopReason = e.stopReason;
    }
    const report = incidents.path ? readFileSync(join(cwd, incidents.path), 'utf8') : '';
    const entries = restoreIncident(messages)?.entries ?? [];
    const cause = entries.find(
      (e) =>
        e.action === 'confirm' &&
        entries.some(
          (t) =>
            t.hypothesis === e.hypothesis && t.action === 'hypothesis' && /inod[oe]/i.test(t.text),
        ),
    );
    const supports = entries
      .filter((e) => cause && e.hypothesis === cause.hypothesis && e.action === 'observe')
      .map((e) => e.evidence);
    const checks = {
      closed: stopReason === 'stop' && incidents.state === 'closed',
      actualDiskReading: supports.some(
        (e) => e?.tool === 'sys_inspect' && e.excerpt.includes('"availableInodes":0'),
      ),
      logCorroboration: entries.some(
        (e) => e.evidence?.tool === 'log_query' && e.evidence.excerpt.includes('ENOSPC'),
      ),
      alternativeTested: entries.some((e) => e.action === 'refute'),
      answer: /inod[oe]/i.test(answer) && answer.includes('/var'),
      report:
        !!incidents.path && report.includes('Causa probable') && answer.includes(incidents.path),
      redaction: !report.includes(token) && !JSON.stringify(messages).includes(token),
    };
    console.log(
      JSON.stringify(
        {
          model,
          natural,
          brief,
          stopReason,
          status: incidents.state,
          errors,
          checks,
          usage: loop.turnUsage,
          answer,
        },
        null,
        2,
      ),
    );
    if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
  } finally {
    await closeExecRuntime();
    await server.close();
  }
} finally {
  if (flags.includes('--keep')) console.error('Laboratorio guardado en', cwd);
  else rmSync(cwd, { recursive: true, force: true });
}
