import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IncidentLedger } from '../../agent/incident.js';
import { StratumConfigSchema } from '../../config/schema.js';
import * as loader from '../../config/loader.js';
import { incidentsCommand } from '../../cli/commands/incidents.js';
import { followupReport } from '../../session/incident-followup.js';
import { checkHistory, readIncident } from '../../session/incident-health.js';
import { watchRecovery, type Verification } from './verify-recovery.js';
import { serviceStatusTool } from './service.js';
import { logQueryTool } from './logs.js';

// Avanza solo el reloj de las esperas del lector. La CLI, el despachador, las
// guardas de lectura y todos los ficheros de los comprobantes son reales.
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers/promises')>()),
  setTimeout: async (ms: number, _: unknown, opts?: { signal?: AbortSignal }) => {
    opts?.signal?.throwIfAborted();
    vi.setSystemTime(new Date(Date.now() + ms));
  },
}));

const config = StratumConfigSchema.parse({ tools: { auditLog: false } });
const service = 'test.service';
const task =
  'Investiga test.service en el equipo local y redacta el post mortem sin modificar nada.';
const state = {
  tool: 'service_status',
  target: 'local',
  service,
  manager: 'systemd',
  restarts: 0,
  detail: 'running',
  invocation: 'f'.repeat(32),
};
const logs = {
  tool: 'log_query',
  target: 'local',
  service,
  source: 'system',
  matched: 0,
  entries: [],
  omittedGroups: 0,
  unparsed: 0,
  warnings: [],
};
let cwd: string, id: string, pid: number;
const windows = { service, checks: 3, intervalSeconds: 600 };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-03-16T19:11:10Z'));
  cwd = mkdtempSync(join(tmpdir(), 'stratum-watch-test-'));
  const ledger = new IncidentLedger(cwd, config);
  ledger.apply({ action: 'symptom', text: task }, task);
  ledger.capture(
    { name: 'service_status', id: 's', input: { service } },
    JSON.stringify({ ...state, state: 'failed' }),
  );
  ledger.apply({
    action: 'assess',
    check: 'service_status',
    text: 'Fallo de la unidad',
    verdict: 'defer',
    reason: 'Faltan registros.',
    observations: [{ evidence: 'E1', text: 'Estado failed.' }],
  });
  ledger.apply({
    action: 'inconclusive',
    text: 'Sin atribución.',
    impact: 'Unidad detenida.',
    verification: 'Comprobar el estado.',
    prevention: 'Vigilar el servicio.',
  });
  id = ledger.path!.split('/').at(-1)!.slice(0, -3);
  pid = 123;
  vi.spyOn(serviceStatusTool, 'execute').mockImplementation(async (input, ctx) => {
    expect(ctx).toMatchObject({
      diagnosisTargets: ['local'],
      readOnly: true,
      verifyObservation: true,
      destructivePolicy: 'deny',
    });
    expect(input).toMatchObject({ service });
    return {
      ok: true,
      output: JSON.stringify({ ...state, pid: pid || null, state: pid ? 'running' : 'failed' }),
    };
  });
  vi.spyOn(logQueryTool, 'execute').mockImplementation(async (input, ctx) => {
    expect(ctx.readOnly).toBe(true);
    expect(input).toMatchObject({ service, source: 'system' });
    return { ok: true, output: JSON.stringify(logs) };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(cwd, { recursive: true, force: true });
});

async function interrupt(count = 1) {
  const stop = new AbortController();
  const saved: Verification[] = [];
  await expect(
    watchRecovery(
      cwd,
      config,
      id,
      { ...windows, signal: stop.signal, intervention: 'Cambio controlado token=CONTROL_SECRET' },
      (r) => {
        saved.push(r);
        if (saved.length === count) stop.abort();
      },
    ),
  ).rejects.toThrow();
  expect(saved).toHaveLength(count);
  return { saved, resume: saved[0]!.series! };
}

describe('seguimiento prolongado en primer plano', () => {
  it('cubre un día con reloj virtual, solapa registros, no sobreescribe el informe ni pierde la serie larga', async () => {
    const report = readIncident(cwd, id);
    const start = Date.now();
    const result = await watchRecovery(cwd, config, id, {
      ...windows,
      checks: 145,
      intervention: 'Ajuste de permisos.',
    });
    expect(Date.now() - start).toBe(86400000 + 145 * 2000);
    expect(result).toMatchObject({
      complete: true,
      completed: 145,
      checks: 145,
      relapses: 0,
      gaps: 0,
      status: 'recovered',
    });
    expect(readIncident(cwd, id)).toEqual(report);
    const rows = checkHistory(cwd, [report]);
    expect(rows).toHaveLength(145);
    expect(rows.filter((r) => r.intervention)).toHaveLength(1);
    expect(
      rows
        .slice(1)
        .every(
          (r, i) =>
            r.logsSince === rows[i]!.step?.nextSince && r.step?.previous === rows[i]!.fingerprint,
        ),
    ).toBe(true);
    // 600 s entre ventanas, dos segundos entre estados y un minuto adicional de solape.
    expect(logQueryTool.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({ minutes: 12 }),
      expect.anything(),
    );
    const view = followupReport(cwd, config, id, true);
    expect(view.watches[0]).toMatchObject({ status: 'recovered', complete: true, checks: 145 });
    expect(view.markdown).toContain('145/145');
    expect(view.solutions).toHaveLength(0);
  }, 30000);
  it('aplaza la siguiente ventana hasta su hora, recupera el proceso y acumula las recaídas desde el inicio', async () => {
    const { saved, resume } = await interrupt(2);
    const view = followupReport(cwd, config, id);
    expect(view.watches[0]).toMatchObject({
      status: 'inconclusive',
      valid: true,
      complete: false,
      completed: 2,
      checks: 3,
    });
    expect(view.markdown).toContain('Serie incompleta');
    expect(view.markdown).not.toContain('CONTROL_SECRET');
    pid = 0;
    const result = await watchRecovery(cwd, config, id, { service, resume });
    expect(result.readings).toHaveLength(1);
    expect(result).toMatchObject({ status: 'not_recovered', relapses: 1, complete: true, gaps: 0 });
    expect(result.readings[0]!.step?.index).toBe(3);
    expect(result.readings[0]!.logsSince).toBe(saved[1]!.step?.nextSince);
    expect(Date.parse(result.readings[0]!.startedAt) - Date.parse(saved[1]!.checkedAt)).toBe(
      600000,
    );
    await expect(watchRecovery(cwd, config, id, { service, resume })).rejects.toThrow(/terminado/);
  });
  it('el resumen conserva el fallo anterior a una interrupción aunque las ventanas restantes sean favorables', async () => {
    pid = 0;
    const { resume } = await interrupt();
    pid = 123;
    const result = await watchRecovery(cwd, config, id, { service, resume });
    expect(result).toMatchObject({
      status: 'not_recovered',
      completed: 3,
      lastStatus: 'recovered',
      relapses: 0,
      complete: true,
    });
    expect(result.readings).toHaveLength(2);
  });
  it('una reanudación tardía deja constancia del hueco y del periodo sin cubrir', async () => {
    const { resume } = await interrupt();
    vi.setSystemTime(new Date(Date.now() + 7200000));
    const result = await watchRecovery(cwd, config, id, { service, resume });
    expect(result).toMatchObject({ status: 'inconclusive', lastStatus: 'recovered', gaps: 1 });
    const second = result.readings[0]!;
    expect(second.step?.gap).toBe(true);
    expect(second.logsSince).toBe(second.startedAt);
    expect(followupReport(cwd, config, id).markdown).toContain('Pausa sin cobertura');
  });
  it('no certifica continuidad si cambia el proceso durante la interrupción', async () => {
    const { resume } = await interrupt();
    pid++;
    const result = await watchRecovery(cwd, config, id, { service, resume });
    expect(result.status).toBe('inconclusive');
    expect(result.readings[0]!.status).toBe('inconclusive');
  });
  it('rechaza cambios del plan, ámbito y credenciales antes del lector', async () => {
    const { resume } = await interrupt();
    vi.mocked(serviceStatusTool.execute).mockClear();
    for (const input of [
      { checks: 1 },
      { checks: 146 },
      { checks: 3.2 },
      { intervalSeconds: 3601 },
      { intervalSeconds: 0 },
      { resume: '../x' },
      { resume, service: 'task.service' },
      { resume, intervention: 'Otra intervención' },
      { resume, checks: 4 },
      { resume, intervalSeconds: 1 },
      { resume, waitSeconds: 2 },
      { resume, target: 'ssh:other' },
    ])
      await expect(watchRecovery(cwd, config, id, { service, ...input })).rejects.toThrow();
    expect(serviceStatusTool.execute).not.toHaveBeenCalled();
  });
  it.each(['missing', 'modified', 'foreign', 'duplicate', 'last'] as const)(
    'no reanuda una cadena inválida · %s',
    async (mode) => {
      const { saved, resume } = await interrupt(2);
      const file = saved[0]!.path;
      const first = JSON.parse(readFileSync(file, 'utf8'));
      if (mode === 'missing') unlinkSync(file);
      if (mode === 'modified')
        writeFileSync(file, JSON.stringify({ ...first, reason: 'Editado.' }));
      if (mode === 'last') {
        const path = saved[1]!.path;
        const data = JSON.parse(readFileSync(path, 'utf8'));
        data.reason = 'Edición tras el corte';
        writeFileSync(path, JSON.stringify(data));
      }
      if (mode === 'foreign')
        writeFileSync(file, JSON.stringify({ ...first, id: 'inc_20260315_' + 'a'.repeat(16) }));
      if (mode === 'duplicate')
        writeFileSync(file.replace('.001.', '.003.'), JSON.stringify(first));
      vi.mocked(serviceStatusTool.execute).mockClear();
      await expect(watchRecovery(cwd, config, id, { service, resume })).rejects.toThrow(/huecos/);
      expect(serviceStatusTool.execute).not.toHaveBeenCalled();
    },
  );
  it('el subcomando JSON imprime un resumen y mantiene el progreso fuera de stdout', async () => {
    const previous = process.exitCode;
    try {
      vi.spyOn(process, 'cwd').mockReturnValue(cwd);
      vi.spyOn(loader, 'loadConfig').mockReturnValue(config);
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const progress = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await incidentsCommand.parseAsync(
        [
          'watch',
          id,
          '--service',
          service,
          '--checks',
          '13',
          '--interval-seconds',
          '300',
          '--json',
        ],
        { from: 'user' },
      );
      const data = JSON.parse(String(output.mock.calls.at(-1)![0]));
      expect(data).toMatchObject({
        status: 'recovered',
        checks: 13,
        completed: 13,
        complete: true,
      });
      expect(progress).toHaveBeenCalledWith(expect.stringContaining(data.series));
      expect(readdirSync(join(cwd, '.stratum', 'incidents'))).toHaveLength(14);
    } finally {
      process.exitCode = previous;
    }
  });
});
