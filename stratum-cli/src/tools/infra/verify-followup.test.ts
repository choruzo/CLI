import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IncidentLedger } from '../../agent/incident.js';
import * as loader from '../../config/loader.js';
import { incidentsCommand } from '../../cli/commands/incidents.js';
import { StratumConfigSchema, type StratumConfig } from '../../config/schema.js';
import { checkHistory, readIncident } from '../../session/incident-health.js';
import { followupReport } from '../../session/incident-followup.js';
import { instanceFor } from '../../session/incident-identity.js';
import { closeExecRuntime } from '../exec/runtime.js';
import { startTestServer, type TestServer } from '../ssh/test-server.js';
import { followRecovery, verifyRecovery } from './verify-recovery.js';
import { checkEvents, podState, serviceState } from './recovery-state.js';
import { kubeInspectTool, projectKube } from './workloads.js';

const local = StratumConfigSchema.parse({ tools: { auditLog: false } });
const service = 'api.service';
const pod = 'app-0';
const target = 'ssh:lab';
const podOpts = { pod, context: 'dev', namespace: 'ops', waitSeconds: 1 };
const meta = {
  target: 'local',
  tool: 'k8s_inspect',
  engine: 'kubernetes',
  name: pod,
  context: 'dev',
  namespace: 'ops',
};
const c = { name: 'web', state: 'running', restarts: 3, ready: true };
function describePod(up: boolean, uid = 'abc') {
  return {
    ...meta,
    operation: 'describe',
    total: 1,
    items: [
      {
        name: pod,
        uid,
        phase: 'Running',
        deleting: false,
        declared: 1,
        names: ['web'],
        conditions: [
          { type: 'Ready', status: up ? 'True' : 'False', changed: '2026-01-01T10:00:00Z' },
        ],
        containers: [{ ...c, ready: up }],
        omittedContainers: 0,
      },
    ],
  };
}
const empty = { entries: [], matched: 0, unparsed: 0, omittedGroups: 0, warnings: [] };
let cwd: string, server: TestServer | undefined;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'stratum-195-checks-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeExecRuntime();
  await server?.close();
  server = undefined;
  rmSync(cwd, { recursive: true, force: true });
});

function diagnosis(
  config: StratumConfig,
  kind: 'service' | 'pod',
  ambiguous = false,
  podTarget = 'local',
) {
  const task =
    kind === 'pod'
      ? 'Investiga el pod Kubernetes app-0 del namespace ops en ' +
        podTarget +
        ' y redacta el post mortem.'
      : 'Investiga api.service en ssh:lab sin modificar nada y redacta el post mortem.';
  const ledger = new IncidentLedger(cwd, config);
  ledger.apply({ action: 'symptom', text: task }, task);
  const tool = kind === 'pod' ? 'k8s_inspect' : 'service_status';
  const ids: string[] = [];
  for (const uid of ambiguous ? ['abc', 'xyz'] : ['abc']) {
    const input =
      kind === 'pod'
        ? { name: pod, operation: 'describe', namespace: 'ops', target: podTarget }
        : { target, service };
    const output =
      kind === 'pod'
        ? { ...describePod(false, uid), target: podTarget }
        : { target, tool, service, state: 'failed', manager: 'systemd' };
    ids.push(ledger.capture({ name: tool, id: uid, input }, JSON.stringify(output))!);
  }
  ledger.apply({
    action: 'assess',
    check: tool,
    text: 'Problema de memoria',
    verdict: 'defer',
    reason: 'No medido',
    observations: ids.map((evidence) => ({ evidence, text: 'Servicio afectado' })),
  });
  ledger.apply({
    action: 'inconclusive',
    text: 'Faltan datos.',
    impact: 'Fallo observado.',
    prevention: 'Monitorizar el estado.',
    verification: 'Dos muestras sin errores.',
  });
  return ledger.path!.split('/').at(-1)!.slice(0, -3);
}

describe('seguimiento de pods', () => {
  it('solo considera el mismo pod disponible, con todos sus contenedores y datos completos', () => {
    const read = describePod(true),
      p = read.items[0]!;
    const state = (changes: object) =>
      podState({ ...read, items: [{ ...p, ...changes }] }, pod, instanceFor('pod', 'abc'));
    expect(state({})).toMatchObject({ up: true, restarts: 3, containers: ['web'] });
    for (const invalid of [
      { uid: 'xyz' },
      { name: 'otro' },
      { deleting: true },
      { declared: 2 },
      { omittedContainers: 1 },
      { conditions: [] },
      { containers: [] },
      { containers: [{ ...c, restarts: null }] },
    ])
      expect(state(invalid)).toBeUndefined();
    expect(state({ containers: [{ ...c, ready: false }] })).toMatchObject({ up: false });
    expect(state({ phase: 'Pending' })).toMatchObject({ up: false });
  });
  it('comprueba los sidecars nativos por separado y excluye los init ya completados de los logs activos', () => {
    const status = (ready: boolean) =>
      projectKube(
        'describe',
        JSON.stringify({
          metadata: { name: pod, uid: 'abc' },
          spec: {
            initContainers: [{ name: 'prepare' }, { name: 'proxy', restartPolicy: 'Always' }],
            containers: [{ name: 'web' }],
          },
          status: {
            phase: 'Running',
            conditions: [
              { type: 'Ready', status: 'True', lastTransitionTime: '2026-01-01T10:00:00Z' },
            ],
            initContainerStatuses: [
              {
                name: 'prepare',
                state: { terminated: { exitCode: 0 } },
                restartCount: 0,
                ready: false,
              },
              { name: 'proxy', state: { running: {} }, restartCount: 2, ready },
            ],
            containerStatuses: [
              { name: 'web', state: { running: {} }, restartCount: 1, ready: true },
            ],
          },
        }),
        10,
      );
    const instance = instanceFor('pod', 'abc');
    expect(podState(status(true), pod, instance)).toMatchObject({
      up: true,
      restarts: 3,
      containers: ['web', 'proxy'],
    });
    expect(podState(status(false), pod, instance)).toMatchObject({ up: false });
  });
  it('contrasta la serie de eventos con el UID y la ventana actual', () => {
    const now = Date.now();
    const event = {
      object: pod,
      objectKind: 'Pod',
      uid: 'abc',
      reason: 'BackOff',
      type: 'Warning',
      last: new Date(now - 1).toISOString(),
    };
    const test = (changes: object, total = 1) =>
      checkEvents({ total, items: [{ ...event, ...changes }] }, pod, 'abc', now - 2000, now);
    expect(test({})).toBe('failed');
    expect(test({ uid: 'old' })).toBe('passed');
    expect(test({ uid: null })).toBe('incomplete');
    expect(test({ last: new Date(now - 5000).toISOString() })).toBe('passed');
    expect(test({ last: new Date(now + 5).toISOString() })).toBe('incomplete');
    expect(test({}, 2)).toBe('incomplete');
  });
  it('rechaza cargas ambiguas y opciones de otro ámbito antes de cualquier consulta', async () => {
    const id = diagnosis(local, 'pod');
    const before = vi.spyOn(kubeInspectTool, 'execute');
    for (const invalid of [
      { pod: 'other' },
      { context: 'other' },
      { namespace: 'other' },
      { namespace: undefined },
      { pod: '--all' },
      { service },
      { container: 'other' },
      { target: 'ssh:lab' },
    ])
      await expect(verifyRecovery(cwd, local, id, { ...podOpts, ...invalid })).rejects.toThrow();
    for (const options of [
      { checks: 0 },
      { checks: 13 },
      { intervalSeconds: 301 },
      { checks: 2.5 },
      { intervention: ' ' },
    ])
      await expect(followRecovery(cwd, local, id, { ...podOpts, ...options })).rejects.toThrow();
    await expect(
      verifyRecovery(cwd, local, diagnosis(local, 'pod', true), podOpts),
    ).rejects.toThrow();
    expect(before).not.toHaveBeenCalled();
  });
  it('una sustitución no da acceso a eventos o registros del nuevo pod', async () => {
    const id = diagnosis(local, 'pod');
    const spy = vi
      .spyOn(kubeInspectTool, 'execute')
      .mockResolvedValue({ ok: true, output: JSON.stringify(describePod(true, 'new')) });
    expect((await verifyRecovery(cwd, local, id, podOpts)).status).toBe('inconclusive');
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it('vuelve a leer la identidad y no da por recuperado un pod que se reinició entre lecturas', async () => {
    const id = diagnosis(local, 'pod');
    let describes = 0;
    const spy = vi.spyOn(kubeInspectTool, 'execute').mockImplementation(async (input, ctx) => {
      const p = input as Record<string, unknown>;
      expect(ctx).toMatchObject({
        readOnly: true,
        verifyObservation: true,
        diagnosisTargets: ['local'],
      });
      expect(p).toMatchObject({ name: pod, context: 'dev', namespace: 'ops' });
      const data = describePod(true);
      if (p.operation === 'describe') data.items[0]!.containers[0]!.restarts += describes++;
      return {
        ok: true,
        output: JSON.stringify(
          p.operation === 'describe'
            ? data
            : p.operation === 'events'
              ? { ...meta, operation: 'events', total: 0, items: [] }
              : { ...meta, operation: 'logs', container: 'web', previous: false, ...empty },
        ),
      };
    });
    expect((await verifyRecovery(cwd, local, id, podOpts)).status).toBe('inconclusive');
    expect(spy).toHaveBeenCalledTimes(4);
  });
});

async function ssh(kube?: (command: string) => string | undefined) {
  let phase = 'up',
    clock = 0,
    transient = 0,
    pid = 201,
    unexpected = 0;
  server = await startTestServer({
    password: 'test-only',
    sftp: false,
    onExec({ command, stream }) {
      if (command === 'uname -s') stream.write('Linux\n');
      else if (command === 'date +%s') stream.write(Math.floor((Date.now() + clock) / 1000) + '\n');
      else if (command.includes('systemctl show') && command.endsWith(" -- 'api.service'"))
        stream.write(
          'LoadState=loaded\nActiveState=' +
            (phase === 'down' || phase === 'once' ? 'failed' : 'active') +
            '\nSubState=running\nMainPID=' +
            pid +
            '\nNRestarts=2\nInvocationID=' +
            'c'.repeat(32) +
            '\n',
        );
      else if (command.includes('journalctl') && command.endsWith(" --unit 'api.service'")) {
        if (phase === 'error' || transient)
          stream.write(
            JSON.stringify({
              __REALTIME_TIMESTAMP: (transient || Date.now()) * 1000,
              PRIORITY: '3',
              MESSAGE: 'request failed',
            }) + '\n',
          );
      } else if (command.startsWith('kubectl ') && kube) {
        const value = kube(command);
        if (value === undefined) {
          unexpected++;
          stream.exit(1);
          stream.end();
          return;
        }
        stream.write(value + '\n');
      } else {
        unexpected++;
        stream.exit(1);
        stream.end();
        return;
      }
      if (phase === 'once' && command.includes('systemctl show')) phase = 'up';
      stream.exit(0);
      stream.end();
    },
  });
  const config = StratumConfigSchema.parse({
    tools: { auditLog: false },
    ssh: {
      hosts: {
        lab: {
          host: '127.0.0.1',
          port: server.port,
          user: 'lab',
          password: 'test-only',
          hostKeyPolicy: 'strict',
          hostKeyHash: server.fingerprint,
        },
      },
    },
  });
  return {
    config,
    id: diagnosis(config, 'service'),
    set(v: string) {
      phase = v;
    },
    transient() {
      transient = Date.now();
    },
    restart() {
      pid++;
    },
    skew() {
      clock = 180000;
    },
    unexpected: () => unexpected,
  };
}
const opts = { target, service, waitSeconds: 1 };
describe('seguimiento SSH por el protocolo real', () => {
  it('mantiene el contexto en SSH y detecta el error del segundo contenedor aunque el pod siga listo', async () => {
    const seen: string[] = [];
    const cmd = "kubectl --context 'dev' --namespace ops --request-timeout=12s";
    let context = 'dev';
    const f = await ssh((command) => {
      if (command === 'kubectl config current-context') return context;
      seen.push(command);
      const names = ['web', 'proxy'];
      if (command === cmd + ' get pods app-0 -o json')
        return JSON.stringify({
          metadata: { name: pod, uid: 'abc' },
          spec: { containers: names.map((name) => ({ name })) },
          status: {
            phase: 'Running',
            conditions: [
              { type: 'Ready', status: 'True', lastTransitionTime: '2026-01-01T10:00:00Z' },
            ],
            containerStatuses: names.map((name) => ({
              name,
              ready: true,
              restartCount: 1,
              state: { running: {} },
            })),
          },
        });
      if (command === cmd + ' get events --field-selector involvedObject.name=app-0 -o json')
        return '{"items":[]}';
      if (command === cmd + ' logs app-0 -c web --timestamps --tail=500 --since=2m') return '';
      if (command === cmd + ' logs app-0 -c proxy --timestamps --tail=500 --since=2m')
        return new Date().toISOString() + ' ERROR request failed';
    });
    const id = diagnosis(f.config, 'pod', false, target);
    const result = await verifyRecovery(cwd, f.config, id, { ...podOpts, target });
    expect(result).toMatchObject({
      status: 'not_recovered',
      health: 'Ready',
      logCheck: { result: 'failed' },
      eventCheck: 'passed',
    });
    expect(seen).toHaveLength(5);
    context = 'other';
    await expect(verifyRecovery(cwd, f.config, id, { ...podOpts, target })).rejects.toThrow(
      /context/i,
    );
    expect(seen).toHaveLength(5);
    expect(f.unexpected()).toBe(0);
  }, 14000);
  it('no sustituye la cuenta, el servidor, la clave ni el alias y respeta confirmAll', async () => {
    const { config, id } = await ssh();
    const host = config.ssh!.hosts.lab!;
    for (const patch of [
      { host: 'localhost' },
      { user: 'other' },
      { port: 1 },
      { hostKeyHash: 'SHA256:otra' },
      { hostKeyPolicy: 'insecure' },
      { confirmAll: true },
    ]) {
      const changed = StratumConfigSchema.parse({
        ...config,
        ssh: { hosts: { lab: { ...host, ...patch } } },
      });
      await expect(verifyRecovery(cwd, changed, id, opts)).rejects.toThrow();
    }
    await expect(verifyRecovery(cwd, config, id, { service })).rejects.toThrow();
    expect(server!.connectionCount()).toBe(0);
  });
  it('la CLI separa el resultado de la serie del último estado y exporta el historial sin reconectar', async () => {
    const f = await ssh();
    const before = process.exitCode;
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.spyOn(loader, 'loadConfig').mockReturnValue(f.config);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      f.set('once');
      await incidentsCommand.parseAsync(
        [
          'verify',
          f.id,
          '--target',
          target,
          '--service',
          service,
          '--checks',
          '2',
          '--interval-seconds',
          '1',
          '--wait-seconds',
          '1',
          '--json',
        ],
        { from: 'user' },
      );
      expect(process.exitCode).toBe(2);
      const series = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
      expect(series).toMatchObject({
        status: 'not_recovered',
        lastStatus: 'recovered',
        relapses: 0,
      });
      expect(series.readings).toHaveLength(2);
      const count = server!.connectionCount();
      await incidentsCommand.parseAsync(['report', f.id, '--json', '--save'], { from: 'user' });
      const report = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
      expect(report.history).toHaveLength(2);
      expect(report.path).toMatch(/\.followup\.md$/);
      expect(server!.connectionCount()).toBe(count);
    } finally {
      process.exitCode = before;
    }
  }, 16000);
  it('no valida un host con el reloj desfasado ni registra una falsa avería', async () => {
    const f = await ssh();
    f.skew();
    await expect(verifyRecovery(cwd, f.config, f.id, opts)).rejects.toThrow(/Reloj SSH/);
    expect(readdirSync(join(cwd, '.stratum', 'incidents'))).toHaveLength(1);
  });
  it('registra la intervención una vez, detecta una recaída y mantiene el informe inmutable', async () => {
    const f = await ssh();
    const report = readIncident(cwd, f.id);
    const rows = await followRecovery(
      cwd,
      f.config,
      f.id,
      { ...opts, checks: 2, intervalSeconds: 1, intervention: 'Cambio controlado token=canary123' },
      () => f.set('error'),
    );
    expect(rows.map((r) => r.status)).toEqual(['recovered', 'not_recovered']);
    expect(rows[1]!.relapsed).toBe(true);
    expect(rows[1]!.intervention).toBeUndefined();
    const view = followupReport(cwd, f.config, f.id, true);
    expect(view.history).toHaveLength(2);
    expect(view.interventions).toMatchObject([
      { temporary: true, checks: 2, recovered: 1, notRecovered: 1, inconclusive: 0 },
    ]);
    expect(view.markdown).toContain('Recuperación temporal seguida de recaída');
    expect(view.solutions).toEqual([]);
    expect(view.markdown).toContain('recaída observada');
    expect(readFileSync(view.path!, 'utf8')).toBe(view.markdown);
    expect(readIncident(cwd, f.id)).toEqual(report);
    expect(JSON.stringify(view) + readFileSync(rows[0]!.path, 'utf8')).not.toContain('canary123');
    expect(f.unexpected()).toBe(0);
    const check = JSON.parse(readFileSync(rows[1]!.path, 'utf8'));
    check.baseline.scope = '0'.repeat(64);
    writeFileSync(rows[1]!.path, JSON.stringify(check));
    expect(checkHistory(cwd, [report])).toHaveLength(1);
  }, 16000);
  it.each(['transient', 'restart'] as const)(
    'contrasta también el intervalo entre ventanas · %s',
    async (mode) => {
      const f = await ssh();
      const rows = await followRecovery(
        cwd,
        f.config,
        f.id,
        { ...opts, checks: 2, intervalSeconds: 1 },
        (_, i) => {
          if (!i) f[mode]();
        },
      );
      const [first, second] = rows;
      expect(first?.status).toBe('recovered');
      expect(second!.logsSince <= first!.checkedAt).toBe(true);
      expect(second?.status).toBe(mode === 'transient' ? 'not_recovered' : 'inconclusive');
      expect(second?.relapsed).toBe(mode === 'transient');
      const original = JSON.parse(readFileSync(first!.path, 'utf8'));
      for (const patch of [
        { attempts: 1 },
        { logCheck: { result: 'failed', at: original.checkedAt } },
        { health: 'failed' },
      ]) {
        writeFileSync(first!.path, JSON.stringify({ ...original, ...patch }));
        const remaining = followupReport(cwd, f.config, f.id).history;
        expect(remaining).toHaveLength(1);
        expect(remaining[0]?.relapsed).toBe(false);
      }
    },
    16000,
  );
  it('cancelar durante el intervalo conserva el primer intento, sin continuar ni cerrar el incidente', async () => {
    const f = await ssh();
    f.set('down');
    const abort = new AbortController();
    await expect(
      followRecovery(
        cwd,
        f.config,
        f.id,
        { ...opts, checks: 3, intervalSeconds: 120, signal: abort.signal },
        () => abort.abort(),
      ),
    ).rejects.toThrow();
    expect(checkHistory(cwd, [readIncident(cwd, f.id)])).toHaveLength(1);
  });
  it('active sin proceso o sin datos fiables no acredita servicio sano', () => {
    const check = (patch: object) =>
      serviceState(
        {
          service,
          manager: 'systemd',
          state: 'running',
          detail: 'running',
          pid: 331,
          restarts: 1,
          invocation: 'd'.repeat(32),
          ...patch,
        },
        service,
        instanceFor('systemd', service),
      );
    expect(check({})?.up).toBe(true);
    for (const invalid of [
      { pid: null },
      { restarts: null },
      { service: 'api2.service' },
      { invocation: '' },
      { manager: 'other' },
    ])
      expect(check(invalid)).toBeUndefined();
  });
});
