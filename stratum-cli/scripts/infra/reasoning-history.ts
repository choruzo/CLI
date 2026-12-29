import { randomUUID } from 'node:crypto';
import type { StratumConfig } from '../../src/config/schema.js';
import { IncidentLedger } from '../../src/agent/incident.js';
import { readIncident } from '../../src/session/incident-health.js';
import { readIndex } from '../../src/session/incident-knowledge.js';
import { ToolDispatcher, ToolRegistry } from '../../src/tools/registry.js';
import { serviceStatusTool } from '../../src/tools/infra/service.js';
import { logQueryTool } from '../../src/tools/infra/logs.js';
import { sysInspectTool } from '../../src/tools/infra/system.js';
import { containerInspectTool } from '../../src/tools/infra/workloads.js';
import { followRecovery } from '../../src/tools/infra/verify-recovery.js';
import { notes, type Known, type Family, type ReasoningFixture } from './reasoning-fixture.js';

export const readers = (family: Family) =>
  family === 'storage' ? [serviceStatusTool, logQueryTool, sysInspectTool] : [containerInspectTool];

export interface Prior {
  id: string;
  variant: Known;
  windows: number;
  refuted?: boolean;
  grounded?: boolean;
  continuous?: boolean;
  reading: Awaited<ReturnType<ReasoningFixture['fail']>>;
}

// Histórico de control reproducible. El operador registra el mismo conjunto
// de observaciones para las dos condiciones. No se toca el archivo de la CLI
// principal, ni se redactan a mano informes o comprobantes de verificación.
export async function collectPrior(
  f: ReasoningFixture,
  cwd: string,
  config: StratumConfig,
  signal: AbortSignal,
  variant: Known,
): Promise<Prior> {
  const { name, target, family } = f;
  const reading = await f.fail(variant);
  const registry = new ToolRegistry();
  for (const tool of readers(family)) registry.register(tool);
  const dispatcher = new ToolDispatcher(registry);
  const sessionId = randomUUID();
  const ledger = new IncidentLedger(cwd, config);
  const task = f.task + ' Sin usar la memoria de incidentes.';
  ledger.apply({ action: 'symptom', text: task }, task);
  const env = { ...process.env, ...f.env };
  async function read(tool: string, params: Record<string, unknown>) {
    const c = { id: randomUUID(), name: tool, input: { target, ...params } };
    if (!f.allows(tool, c.input)) throw Error('Lectura fuera del control.');
    const [item] = await dispatcher.dispatch([c], {
      config,
      env,
      cwd,
      signal,
      sessionId,
      readOnly: true,
      destructivePolicy: 'deny',
      diagnosisTargets: [target],
    });
    if (!item?.result.ok) throw Error('Falta la lectura de control de ' + tool);
    const id = ledger.capture(c, item.result.output);
    if (!id) throw Error('Sin evidencia de control.');
    return id;
  }
  const storage = family === 'storage';
  const inspect = (operation: string) =>
    read('container_inspect', { engine: 'docker', name, operation });
  const state = storage
    ? await read('service_status', { service: name })
    : await inspect('inspect');
  const log = storage
    ? await read('log_query', { source: 'system', service: name })
    : await inspect('logs');
  const metric = storage ? await read('sys_inspect', { sections: ['disks'] }) : undefined;
  const other = storage
    ? await read('sys_inspect', { sections: ['resources'] })
    : await inspect('stats');
  const cause = storage
    ? variant === 'bytes'
      ? 'ENOSPC con bytes agotados'
      : 'ENOSPC con inodos agotados'
    : variant === 'read'
      ? 'EACCES con lectura denegada'
      : 'EACCES con escritura denegada';
  ledger.apply({
    action: 'assess',
    check: storage ? 'log_query' : 'container_inspect',
    text: cause,
    observations: [
      {
        evidence: state,
        text: storage ? 'Unidad en fallo.' : 'Contenedor running con la sonda unhealthy.',
      },
      {
        evidence: log,
        text: storage ? 'ENOSPC al crear la entrada.' : 'Acceso denegado en la aplicación.',
      },
      ...(metric ? [{ evidence: metric, text: cause }] : []),
    ],
    verdict: 'confirm',
    reason: 'El error coincide con el fallo observado en esta carga.',
  });
  ledger.apply({
    action: 'assess',
    check: storage ? 'sys_inspect' : 'container_inspect',
    text: 'Uso de memoria al límite en la muestra actual.',
    observations: [{ evidence: other, text: 'Hay margen de memoria en la muestra.' }],
    verdict: 'refute',
    reason: 'La muestra no presenta saturación de memoria.',
  });
  const closed = JSON.parse(
    ledger.apply({
      action: 'close',
      text: 'H1. ' + cause + '.',
      impact: 'Fallo de la carga. Alcance externo desconocido.',
      verification: 'Comprobar el estado saludable y la ausencia de nuevos errores.',
      prevention: 'Vigilar el fallo en cada ciclo.',
    }),
  );
  return verifyPrior(f, cwd, config, signal, variant, reading, closed.incident.id);
}

export async function verifyPrior(
  f: ReasoningFixture,
  cwd: string,
  config: StratumConfig,
  signal: AbortSignal,
  variant: Known,
  reading: Prior['reading'],
  id: string,
  live = false,
): Promise<Prior> {
  const env = { ...process.env, ...f.env };
  const causeRef = readIndex(readIncident(cwd, id))?.causes[0];
  const grounded = causeRef?.anchor?.context?.value === variant;
  if (!live && !grounded)
    throw Error('El expediente de control no identifica la condición medida.');
  if ((await f.recover()) !== 200) throw Error('Falló la recuperación de control.');
  const series = await followRecovery(cwd, config, id, {
    ...f.verification,
    env,
    signal,
    checks: 2,
    intervalSeconds: 1,
    intervention: notes[variant],
  });
  if (
    series.length !== 2 ||
    series.some((r) => r.status !== 'recovered' || r.logCheck?.result !== 'passed')
  )
    throw Error('Recuperación sin dos ventanas correctas.');
  const continuous = series.every((r) => !!r.step && !r.step.gap);
  return { id, variant, windows: series.length, reading, grounded, continuous };
}
