import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { StratumConfigSchema } from '../../config/schema.js';
import { registerBuiltinTools } from '../index.js';
import { ToolRegistry, ToolDispatcher, describeCall } from '../registry.js';
import { callEffects, targetOfCall } from '../environments.js';
import { READ_ONLY_TOOLSET } from '../call-policy.js';
import { closeExecRuntime } from '../exec/runtime.js';
import { toolContext, configWithHost } from '../ssh/ssh-test-utils.js';
import { startTestServer } from '../ssh/test-server.js';
import { logQueryTool, parseFiles, parseJournal, summarizeLogs } from './logs.js';
import { sysInspectTool, parseUnixSystem } from './system.js';
import { serviceStatusTool, parseLaunchd, parseSystemd } from './service.js';
import { OBSERVATION_TOOLS } from './names.js';
import { cleanText } from './observation.js';
import { netProbeTool } from './network.js';
import type { ToolContext, ToolResult } from '../../agent/types.js';

const dirs: string[] = [];
function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'stratum-observe-'));
  dirs.push(cwd);
  return toolContext(
    StratumConfigSchema.parse({
      tools: {
        auditLog: join(cwd, 'audit.jsonl'),
        redaction: { extraPatterns: [{ value: 'shhh-evidence', reason: 'local' }] },
      },
    }),
    { cwd, sessionId: 'session-test', readOnly: true },
  );
}
afterEach(async () => {
  await closeExecRuntime();
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

function output(result: ToolResult) {
  if (!result.ok) throw new Error(result.error);
  return JSON.parse(result.output);
}
function dispatch(ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const registry = new ToolRegistry();
  registerBuiltinTools(registry, ctx.config);
  return new ToolDispatcher(registry)
    .dispatch([{ id: 'c', name, input }], ctx)
    .then((r) => r[0]!.result);
}

describe('observaciones de infraestructura (§12.27)', () => {
  it('el target de las cuatro lecturas es el del entorno, la tarjeta y la confirmación', () => {
    const ctx = setup();
    const registry = new ToolRegistry();
    registerBuiltinTools(registry, ctx.config);
    const visible = registry.toToolSchemas('plan', READ_ONLY_TOOLSET).map((t) => t.function.name);
    for (const name of OBSERVATION_TOOLS) {
      const input = { target: 'ssh:production' };
      expect(visible).toContain(name);
      expect(callEffects(name, input)).toEqual({
        known: true,
        mutating: false,
        targets: [{ ...input, mutating: false }],
      });
      expect(targetOfCall(name, JSON.stringify(input))).toBe('ssh:production');
      expect(targetOfCall(name, '{}')).toBe('local');
      expect(describeCall({ name, id: 'a', input })).toContain('[ssh:production]');
      expect(registry.get(name)?.preflight?.(input, ctx)).toMatchObject({ ok: false });
    }
  });
  it('no admite destinos inventados, cajas ni espacios confinados', async () => {
    const ctx = setup();
    for (const target of ['pod:x', 'ssh:missing', 'container:box']) {
      expect(await dispatch(ctx, 'sys_inspect', { target })).toMatchObject({
        ok: false,
        blocked: 'preflight',
      });
    }
    const confined = { ...ctx, workspace: { root: ctx.cwd } } as ToolContext;
    expect(await dispatch(confined, 'sys_inspect', {})).toMatchObject({
      ok: false,
      blocked: 'preflight',
    });
  });
  it('rechaza parámetros no declarados, nombres de usuario, rutas y operadores de shell', () => {
    for (const obj of [
      { service: 'a;whoami' },
      { service: '-u' },
      { service: 'x*' },
      { service: 'a', command: 'whoami' },
    ])
      expect(serviceStatusTool.schema.safeParse(obj).success).toBe(false);
    for (const path of [
      '.env',
      '../a.log',
      '/dev/null',
      'a.log | wc',
      '\\\\host\\share\\app.log',
      '$(x).log',
      '/tmp/.ssh/id_rsa',
    ])
      expect(logQueryTool.schema.safeParse({ path }).success).toBe(false);
    expect(logQueryTool.schema.safeParse({ minutes: 0 }).success).toBe(false);
    expect(sysInspectTool.schema.safeParse({ sections: ['secrets'] }).success).toBe(false);
    for (const input of [
      { operation: 'tcp', host: 'a', port: [80, 81] },
      { operation: 'trace', host: '-p' },
      { operation: 'dns', host: 'a;cat' },
      { operation: 'http', url: 'file:///etc/hosts' },
      { operation: 'http', url: 'http://u:p@localhost/' },
      { operation: 'http', url: 'http://localhost/?token=abc' },
      { operation: 'dns', host: 'a', server: '169.254.169.254' },
    ])
      expect(netProbeTool.schema.safeParse(input).success).toBe(false);
  });
  it('normaliza CPU, memoria, inodos agotados, procesos y escuchas de Linux', () => {
    const data = parseUnixSystem(
      `__stratum_boot__
112.10 22.00
__stratum_load__
1.2 1.4 0.8 1/300 4
__stratum_memory__
MemTotal: 2048 kB
MemAvailable: 100 kB
__stratum_cpu__
2
cpu 100 0 0 900 0 0 0 0 0 0
cpu 175 0 0 925 0 0 0 0 0 0
__stratum_disks__
Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/a 4000 3000 1000 75% /home test
__stratum_inodes__
Filesystem Inodes IUsed IFree IUse% Mounted on
/dev/a 10 10 0 100% /home test
__stratum_processes__
110 50.1 12 worker
111 20.1 45 large process
__stratum_listeners__
LISTEN 0 5 [::1]:1234 [::]:* users:(("svc",pid=123,fd=7))
__stratum_end__`,
      'linux',
      1,
    );
    expect(data).toMatchObject({
      resources: {
        memoryBytes: 2097152,
        availableMemoryBytes: 102400,
        cpuPercent: 75,
        uptimeSeconds: 112,
      },
      disks: [{ mount: '/home test', inodes: 10, availableInodes: 0, availableBytes: 1024000 }],
      processes: { byCpu: [{ pid: 110 }], byRss: [{ pid: 111, name: 'large process' }] },
      listeners: [{ address: '::1', port: 1234, pid: 123 }],
      warnings: [],
    });
  });
  it('normaliza macOS conservando los valores desconocidos', () => {
    const out = parseUnixSystem(
      `__stratum_cpu__
8
__stratum_memory__
16777216
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: 24.
__stratum_load__
{ 1.10 2.20 3.30 }
__stratum_boot__
{ sec = 123, usec = 345 }
245
__stratum_disks__
Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on
/dev/disk3 4096 3072 1024 75% 1000 12 99% /
__stratum_listeners__
daemon 71 root 5u IPv4 0x 0t0 TCP *:8443 (LISTEN)
__stratum_end__`,
      'darwin',
      5,
    );
    expect(out).toMatchObject({
      resources: {
        uptimeSeconds: 122,
        loadAverage: [1.1, 2.2, 3.3],
        availableMemoryBytes: null,
        freeMemoryBytes: 393216,
      },
      disks: [{ availableInodes: 12, inodes: 1012 }],
      listeners: [{ port: 8443, pid: 71 }],
    });
    expect(parseLaunchd('state = running\n pid = 123\n last exit code = 0')).toMatchObject({
      pid: 123,
      state: 'running',
    });
  });
  it('systemd distingue servicio parado, fallo y unidad ausente', () => {
    expect(
      parseSystemd('ActiveState=failed\nSubState=failed\nMainPID=0\nNRestarts=3'),
    ).toMatchObject({ state: 'failed', pid: null, restarts: 3 });
    expect(parseSystemd('ActiveState=inactive')).toMatchObject({ state: 'stopped' });
    expect(parseSystemd('LoadState=not-found\nActiveState=inactive')).toMatchObject({
      state: 'not_found',
    });
    expect(() => parseSystemd('Access denied')).toThrow();
  });
  it('deduplica antes de limitar y cuenta las líneas imposibles de fechar o clasificar', () => {
    const t = '2026-06-08T08:18:00Z';
    const batch = parseFiles(
      [
        [
          `${t} WARN A`,
          `${t} ERROR B`,
          `${t} WARN A`,
          'bad',
          `${t} C`,
          '2026-06-08T03:12:34Z ERROR old',
          '2026-06-08T08:21:00Z ERROR future',
        ].join('\n'),
      ],
      Date.parse(t),
      15,
    );
    expect(summarizeLogs(batch, 'warning', 1, (s) => s)).toMatchObject({
      matched: 3,
      distinct: 2,
      unparsed: 1,
      unclassified: 1,
      omittedGroups: 1,
      entries: [{ count: 2, message: 'WARN A' }],
    });
    const journal = parseJournal(
      '{"__REALTIME_TIMESTAMP":"123000","MESSAGE":"oom","PRIORITY":"2","_SYSTEMD_UNIT":"api"}\ninvalid',
    );
    expect(journal).toMatchObject({
      events: [{ time: 123, level: 'critical', message: 'oom', source: 'api' }],
      unparsed: 1,
    });
  });
  it('consulta un fichero auténtico con rotaciones, redacta antes de truncar y audita sin copiar la salida', async () => {
    const ctx = setup();
    const now = new Date(Date.now() - 1000).toISOString();
    const line = `${now} ERROR disk full token=some-value shhh-evidence\n`;
    writeFileSync(join(ctx.cwd, 'app.log'), line.repeat(1300));
    writeFileSync(join(ctx.cwd, 'app.log.1'), line + `${now} DEBUG irrelevant\n`);
    writeFileSync(join(ctx.cwd, 'app.log.2.gz'), gzipSync(line));
    const data = output(
      await dispatch(ctx, 'log_query', {
        path: 'app.log',
        rotations: 2,
        minutes: 1,
        severity: 'error',
      }),
    );
    expect(data).toMatchObject({
      matched: 1302,
      distinct: 1,
      entries: [{ count: 1302, level: 'error' }],
    });
    expect(JSON.stringify(data)).not.toMatch(/some-value|shhh-evidence/);
    await closeExecRuntime();
    const row = readFileSync(join(ctx.cwd, 'audit.jsonl'), 'utf8');
    expect(JSON.parse(row)).toMatchObject({
      sessionId: 'session-test',
      target: 'local',
      exitCode: 0,
    });
    expect(row).not.toContain('disk full');
  });
  it('conserva JSONL y oculta cabeceras completas, credenciales cortas y valores con comillas', async () => {
    const ctx = setup();
    const rows = [
      'Authorization: Bearer lab-short',
      'Cookie: id=abc-secret; second=other-secret',
      'access_token=lab-token',
      'client_secret="x y secret-value"',
      JSON.stringify({ password: 'abc"def' }),
    ];
    const json = rows
      .map((message) =>
        JSON.stringify({ time: Date.now() - 1000, level: 'error', message, token: 'root-token' }),
      )
      .join('\n');
    writeFileSync(join(ctx.cwd, 'app.log'), json);
    const data = output(await dispatch(ctx, 'log_query', { path: 'app.log', minutes: 1 }));
    expect(data).toMatchObject({ matched: rows.length, unparsed: 0 });
    expect(JSON.stringify(data)).not.toMatch(
      /lab-short|abc-secret|other-secret|lab-token|secret-value|abc|def|root-token/,
    );
    const masked = cleanText(rows.join('\n'), ctx.config);
    expect(cleanText(masked, ctx.config)).toBe(masked);
    expect(JSON.parse(masked.split('\n').at(-1)!)).toMatchObject({
      password: '[redacted: credential]',
    });
    expect(
      cleanText(
        'secret=-----BEGIN PRIVATE KEY-----\nunsafe\n-----END PRIVATE KEY-----',
        ctx.config,
      ),
    ).not.toContain('unsafe');
  });
  it('consulta rotaciones comprimidas por SSH y no sigue enlaces del servidor', async () => {
    const now = Date.now() - 1000;
    const line = `${new Date(now).toISOString()} ERROR timeout token=lab-token\n`;
    const server = await startTestServer({
      sftp: false,
      onExec: ({ command, stream }) => {
        let code = 0;
        if (command === 'uname -s') stream.write('Linux\n');
        else if (command === 'date +%s') stream.write(Math.floor((now + 1000) / 1000) + '\n');
        else if (command.includes('linked.log')) code = 45;
        else if (
          command.includes("app.log.1.gz'") &&
          command.includes('base64 <') &&
          command.includes('stat -c %h')
        )
          stream.write(gzipSync(line).toString('base64') + '\n');
        else if (command.includes("app.log.1'")) code = 44;
        else if (command.includes("app.log'")) stream.write(line);
        else code = 1;
        stream.exit(code);
        stream.end();
      },
    });
    try {
      const ctx = toolContext(
        configWithHost('lab', server.port, {
          hostKeyPolicy: 'strict',
          hostKeyHash: server.fingerprint,
        }),
        { readOnly: true },
      );
      const params = { target: 'ssh:lab', path: '/var/log/app.log' };
      const data = output(await dispatch(ctx, 'log_query', params));
      expect(data).toMatchObject({ matched: 2, distinct: 1, entries: [{ count: 2 }] });
      expect(JSON.stringify(data)).not.toContain('lab-token');
      expect(
        (await dispatch(ctx, 'log_query', { ...params, path: '/var/log/linked.log' })).ok,
      ).toBe(false);
    } finally {
      await closeExecRuntime();
      await server.close();
    }
  }, 15000);
  it('no abre un log enlazado aunque se llame app.log', async () => {
    const ctx = setup();
    writeFileSync(join(ctx.cwd, 'private'), new Date().toISOString() + ' hidden');
    linkSync(join(ctx.cwd, 'private'), join(ctx.cwd, 'app.log'));
    const res = await dispatch(ctx, 'log_query', { path: 'app.log' });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain('hidden');
  });
  it('reutiliza SSH real, mantiene confirmAll y atribuye la observación al host correcto', async () => {
    const commands: string[] = [];
    const server = await startTestServer({
      onExec: ({ command, stream }) => {
        commands.push(command);
        stream.write(
          command === 'uname -s'
            ? 'Linux\n'
            : 'ActiveState=running\nMainPID=77\nLoadState=loaded\n',
        );
        stream.exit(0);
        stream.end();
      },
    });
    try {
      const ctx = toolContext(
        configWithHost('lab', server.port, {
          hostKeyPolicy: 'strict',
          hostKeyHash: server.fingerprint,
          confirmAll: true,
        }),
        {
          readOnly: true,
          destructivePolicy: 'ask',
          confirmDestructive: vi.fn(async () => 'deny' as const),
        },
      );
      const input = { service: 'test-api', target: 'ssh:lab' };
      expect((await dispatch(ctx, 'service_status', input)).ok).toBe(false);
      expect(commands).toHaveLength(0);
      ctx.confirmDestructive = vi.fn(async () => 'approve' as const);
      const data = output(await dispatch(ctx, 'service_status', input));
      expect(data).toMatchObject({ target: input.target, state: 'running', pid: 77 });
      expect(commands).toHaveLength(2);
      expect(commands[1]).toContain('systemctl show');
      expect(server.connectionCount()).toBe(1);
    } finally {
      await closeExecRuntime();
      await server.close();
    }
  }, 15000);
});
