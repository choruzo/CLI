import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StratumConfigSchema } from '../../config/schema.js';
import { IncidentLedger } from '../../agent/incident.js';
import { readIndex } from '../../session/incident-knowledge.js';
import { healthBaseline, latestChecks } from '../../session/incident-health.js';
import { containerInspectTool, localDockerEndpoint } from './workloads.js';
import { checkLogs, checkProbes, verifyRecovery } from './verify-recovery.js';

const since = Date.parse('2026-03-16T19:11:10Z');
const iso = (ms: number) => new Date(since + ms).toISOString();
const probe = (ms: number, exitCode = 0) => ({ start: iso(ms), end: iso(ms + 50), exitCode });
const good = {
  instance: '9'.repeat(64),
  state: 'running',
  health: 'healthy',
  startedAt: iso(-50000),
  restarts: 0,
  probes: [probe(10), probe(1010)],
};
const old = { ...good, health: 'unhealthy', probes: [probe(-5000, 1)] };
const empty = { entries: [], matched: 0, unparsed: 0, omittedGroups: 0, warnings: [] };
const log = (ms: number) => ({
  ...empty,
  matched: 2,
  entries: [{ last: iso(ms), count: 2, message: 'no space left on device', level: null }],
});

describe('verificación independiente de las sondas', () => {
  it('solo acepta sockets locales', () => {
    for (const s of ['unix:///var/run/docker.sock', 'npipe:////./pipe/dockerDesktopLinuxEngine'])
      expect(localDockerEndpoint(s)).toBe(true);
    for (const s of [
      'tcp://example:2375',
      'ssh://prod',
      'unix://host/share',
      'npipe:////prod/pipe/docker_engine',
      'npipe:////./pipe/../../other',
    ])
      expect(localDockerEndpoint(s)).toBe(false);
  });
  it.each([
    [good, 'passed'],
    [{ ...good, probes: [] }, 'pending'],
    [{ ...good, probes: [probe(-900), probe(10)] }, 'pending'],
    [{ ...good, probes: [probe(1), probe(1)] }, 'invalid'],
    [{ ...good, probes: [probe(1), probe(3000)] }, 'invalid'],
    [{ ...good, probes: [probe(1), probe(300, 1)] }, 'failed'],
    [{ ...good, health: 'starting' }, 'pending'],
    [{ ...good, health: 'unhealthy' }, 'failed'],
    [{ ...good, state: 'exited' }, 'failed'],
    [old, 'pending'],
  ] as [typeof good, string][])('califica sondas existentes y nuevas, caso %#', (s, status) => {
    expect(checkProbes(s, since, since + 2000)).toBe(status);
  });
  it('los errores anteriores no invalidan el éxito, una sola repetición nueva sí', () => {
    expect(checkLogs(log(-10), since, since + 500)).toBe('passed');
    expect(checkLogs(log(1), since, since + 500)).toBe('failed');
    expect(checkLogs(log(600), since, since + 500)).toBe('incomplete');
    for (const data of [
      { omittedGroups: 1 },
      { warnings: ['partial'] },
      { matched: 1 },
      { unparsed: 2 },
    ])
      expect(checkLogs({ ...empty, ...data }, since, since + 500)).toBe('incomplete');
  });
});

const config = StratumConfigSchema.parse({ tools: { auditLog: false } });
let cwd: string, file: string, id: string;
const opts = { container: 'web', context: 'local', waitSeconds: 1 };
const meta = { tool: 'container_inspect', target: 'local', engine: 'docker', context: 'local' };
function inspections(sequence: Record<string, unknown>[], socket = true) {
  return vi.spyOn(containerInspectTool, 'execute').mockImplementation(async (input, ctx) => {
    expect(ctx.readOnly).toBe(true);
    expect(ctx.destructivePolicy).toBe('deny');
    const { operation, name } = input as Record<string, unknown>;
    expect(name).toBe(operation === 'context' ? undefined : 'web');
    const data = operation === 'context' ? { localSocket: socket } : sequence.shift();
    if (!data) throw Error('Lectura adicional inesperada');
    if (operation === 'inspect')
      vi.setSystemTime(new Date(since + (data.health === 'unhealthy' ? 1800 : 2500)));
    return { ok: true, output: JSON.stringify({ ...meta, operation, ...data }) };
  });
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(since - 2000));
  cwd = mkdtempSync(join(tmpdir(), 'stratum-194-checks-'));
  const task = 'Investiga el contenedor Docker web local y prepara el post mortem.';
  const ledger = new IncidentLedger(cwd, config);
  ledger.apply({ action: 'symptom', text: task }, task);
  for (const [operation, data] of [
    ['inspect', old],
    ['logs', { entries: [{ message: 'EROFS', level: 'error', first: iso(-5000) }] }],
  ] as const) {
    ledger.capture(
      { name: meta.tool, id: operation, input: { target: 'local', name: 'web', operation } },
      JSON.stringify({ ...meta, operation, ...data }),
    );
  }
  for (const verdict of ['confirm', 'defer']) {
    ledger.apply({
      action: 'assess',
      check: meta.tool,
      text: verdict === 'confirm' ? 'Error de escritura EROFS' : 'Fallo de memoria',
      verdict,
      observations: [
        { evidence: 'E1', text: 'Falla la sonda' },
        { evidence: 'E2', text: 'EROFS' },
      ],
      reason: verdict === 'confirm' ? 'Escritura rechazada' : 'Falta información de memoria',
    });
  }
  ledger.apply({
    action: 'close',
    text: 'EROFS en H1',
    impact: 'Salud degradada',
    verification: 'Dos sondas correctas sin más errores',
    prevention: 'Vigilar la salud',
  });
  file = join(cwd, ledger.path!);
  id = ledger.path!.split('/').at(-1)!.slice(0, -3);
  vi.setSystemTime(new Date(since));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(cwd, { recursive: true, force: true });
});

describe('verificación del incidente de Docker', () => {
  it('mantiene el índice del informe y verifica sin registrar una solución, incluso en dos intentos', async () => {
    const report = readFileSync(file, 'utf8');
    expect(readIndex({ id, text: report })?.causes).toHaveLength(1);
    const spy = inspections([
      { ...good, health: 'unhealthy', probes: [probe(50, 1)] },
      good,
      log(-1),
      good,
    ]);
    const no = await verifyRecovery(cwd, config, id, opts);
    expect(no.status).toBe('not_recovered');
    vi.setSystemTime(new Date(since));
    const yes = await verifyRecovery(cwd, config, id, opts);
    expect(yes.status).toBe('recovered');
    expect(yes.logCheck?.result).toBe('passed');
    expect(spy).toHaveBeenCalledTimes(6);
    expect(JSON.parse(readFileSync(no.path, 'utf8'))).toMatchObject({
      status: 'not_recovered',
      baseline: { evidence: 'E1' },
    });
    expect(no.path).not.toBe(yes.path);
    const checks = () => [
      ...latestChecks(cwd, [{ id, text: report }])
        .get(id)!
        .values(),
    ];
    expect(checks()).toMatchObject([{ status: 'recovered', baseline: { evidence: 'E1' } }]);
    expect(latestChecks(cwd, [{ id, text: report + ' cambio' }]).size).toBe(0);
    writeFileSync(yes.path, '{');
    expect(checks()).toMatchObject([{ status: 'not_recovered' }]);
    expect(readFileSync(file, 'utf8')).toBe(report);
    expect(readdirSync(join(cwd, '.stratum', 'incidents'))).toHaveLength(3);
  });
  it.each([
    [[{ ...good, instance: 'c'.repeat(64) }], 'inconclusive'],
    [[{ ...good, probes: [] }], 'inconclusive'],
    [[good, log(1)], 'not_recovered'],
    [[good, { ...empty, unparsed: 1 }], 'inconclusive'],
    [[good, empty, { ...good, restarts: 1 }], 'inconclusive'],
    [[good, empty, { ...good, instance: 'f'.repeat(64) }], 'inconclusive'],
    [[good, empty, { ...good, health: 'unhealthy' }], 'not_recovered'],
  ] as [Record<string, unknown>[], string][])(
    'no da por buena una verificación incompleta, caso %#',
    async (seq, status) => {
      inspections(seq);
      expect((await verifyRecovery(cwd, config, id, opts)).status).toBe(status);
    },
  );
  it('un informe no puede seleccionar el destino ni ampliar el acceso', async () => {
    const spy = inspections([], false);
    for (const patch of [
      { container: 'other' },
      { context: 'other' },
      { container: '*' },
      { waitSeconds: 0 },
      { waitSeconds: 500 },
    ])
      await expect(verifyRecovery(cwd, config, id, { ...opts, ...patch })).rejects.toThrow();
    await expect(verifyRecovery(cwd, config, '../bad', opts)).rejects.toThrow();
    await expect(
      verifyRecovery(cwd, config, id, { ...opts, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
    await expect(verifyRecovery(cwd, config, id, opts)).rejects.toThrow(/socket local/);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(readdirSync(join(cwd, '.stratum', 'incidents'))).toEqual([id + '.md']);
  });
  it('rechaza un informe modificado mientras se verificaba, sin guardar resultados parciales', () => {
    const { save } = healthBaseline(cwd, id, 'web', 'local');
    const text = readFileSync(file, 'utf8');
    const marker = text.split('\n').find((l) => l.startsWith('<!-- stratum-health-v1'))!;
    writeFileSync(file, text + '\n' + marker);
    expect(() => save({})).toThrow(/cambiado/);
    expect(() => healthBaseline(cwd, id, 'web', 'local')).toThrow();
    writeFileSync(file, text.replace(marker, ''));
    expect(() => healthBaseline(cwd, id, 'web', 'local')).toThrow();
  });
});
