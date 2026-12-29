import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Message } from '../agent/types.js';
import {
  IncidentLedger,
  restoreIncident,
  incidentPromptMessage,
  type Incident,
  type Evidence,
} from '../agent/incident.js';
import { StratumConfigSchema, type StratumConfig } from '../config/schema.js';
import { matchingBaseline, readIncident } from './incident-health.js';
import { hash, subjectScope } from './incident-identity.js';
import { comparisonReadings, eligible, incidentMemory } from './incident-learning.js';
import { readIndex, recordResolution } from './incident-knowledge.js';
import { renderIncident } from './incident-report.js';
import { configWithHost } from '../tools/ssh/ssh-test-utils.js';
import { diagnosisLimits } from '../agent/diagnosis-scope.js';
import { ContextManager, ReactLoop } from '../agent/harness.js';
import { precedentConflict } from '../agent/incident-contradictions.js';
import { MockProvider, makeTextRound, makeToolCallRound } from '../providers/mock.js';
import { ToolRegistry } from '../tools/registry.js';
import { diagnosisTool } from '../tools/infra/diagnosis.js';
import { createSessionEnv } from '../runtime/session-env.js';

const config = StratumConfigSchema.parse({ tools: { auditLog: false } });
let cwd: string;
const unit = 'api.service';
const task =
  'En este equipo local investiga el fallo de api.service y prepara el post mortem sin modificar nada.';
const access = 'Se recuperaron los permisos de lectura de la cuenta local.';
const probe = 'Se ajustó la sonda de salud.';
const log = 'Permission denied';
const final = {
  action: 'close',
  text: 'Fallo por permisos de lectura en H1.',
  impact: 'Servicio no disponible.',
  verification: 'Estado activo sin errores en el registro.',
  prevention: 'Vigilar las denegaciones de acceso.',
};
const when = (ms = 0) => new Date(Date.now() + ms).toISOString();
const advance = (ms = 5000) => vi.setSystemTime(new Date(Date.now() + ms));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-03-16T19:11:10Z'));
  cwd = mkdtempSync(join(tmpdir(), 'stratum-196-learning-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(cwd, { recursive: true, force: true });
});

function open(request = task, cfg: StratumConfig = config) {
  const ledger = new IncidentLedger(cwd, cfg);
  ledger.apply({ action: 'symptom', text: request }, request);
  return ledger;
}
function capture(
  ledger: IncidentLedger,
  options: {
    target?: string;
    service?: string;
    ts?: string;
    message?: string;
    source?: string;
    state?: string;
    extra?: object[];
    only?: 'logs' | 'state';
  } = {},
) {
  const {
    target = 'local',
    service = unit,
    ts = when(-1000),
    message = log,
    source = service,
    state = 'failed',
    extra = [],
  } = options;
  if (options.only !== 'logs')
    ledger.capture(
      { name: 'service_status', id: 's', input: { target, service } },
      JSON.stringify({ tool: 'service_status', target, service, state, manager: 'systemd' }),
    );
  if (options.only !== 'state')
    ledger.capture(
      { name: 'log_query', id: 'l', input: { target, service, source: 'system' } },
      JSON.stringify({
        tool: 'log_query',
        target,
        service,
        source: 'system',
        entries: [{ first: ts, message, source }, ...extra],
      }),
    );
}
function decide(ledger: IncidentLedger) {
  ledger.apply({
    action: 'assess',
    check: 'log_query',
    text: 'Fallo de permisos de lectura',
    verdict: 'confirm',
    observations: [
      { evidence: 'E1', text: 'Estado failed' },
      { evidence: 'E2', text: 'Permission denied' },
    ],
    reason: 'La aplicación registró el fallo.',
  });
  ledger.apply({
    action: 'assess',
    check: 'service_status',
    text: 'Fallo por falta de RAM',
    verdict: 'defer',
    reason: 'No hay lectura de memoria.',
  });
}
function seed(cfg = config, target = 'local') {
  const old = open(
    task.replace('En este equipo local', 'En ' + target) + ' Sin consultar el historial.',
    cfg,
  );
  capture(old, { target });
  decide(old);
  const row: Incident = JSON.parse(old.apply(final)).incident;
  expect(readIndex(readIncident(cwd, row.id))?.causes[0]?.anchor).toMatchObject({
    kind: 'permission',
    reading: 'E2',
    state: 'E1',
  });
  return row.id;
}
type Outcome = 'recovered' | 'not_recovered' | 'inconclusive';
const up = 'recovered',
  down = 'not_recovered';
function windows(
  id: string,
  note: string | undefined,
  states: Outcome[],
  opts: { total?: number; gap?: boolean; target?: string; cfg?: StratumConfig } = {},
) {
  const scope = subjectScope(
    { target: opts.target ?? 'local', name: unit, kind: 'service' },
    opts.cfg ?? config,
  );
  const { save } = matchingBaseline(cwd, id, scope, 'service');
  const series = randomUUID();
  let previous: string | undefined, since: string | undefined;
  const total = opts.total ?? states.length;
  return states.map((status, i) => {
    advance(1000);
    const startedAt = when();
    const logsSince = since ?? startedAt;
    advance(2000);
    const checkedAt = when();
    since = checkedAt;
    const saved = save({
      series: total > 1 ? series : undefined,
      startedAt,
      checkedAt,
      logsSince,
      status,
      step:
        total > 1
          ? {
              index: i + 1,
              total,
              mode: 'watch',
              waitSeconds: 2,
              intervalSeconds: 1,
              previous,
              process: status === up ? hash('stable') : undefined,
              nextSince: since,
              gap: i && opts.gap ? true : undefined,
            }
          : undefined,
      intervention: i === 0 ? note : undefined,
      attempts: 2,
      reason: 'Control',
      health: status === up ? 'running' : 'failed',
      logCheck: status === up ? { result: 'passed', at: checkedAt } : undefined,
    });
    previous = saved.fingerprint;
    return saved.path;
  });
}
function recall(ledger: IncidentLedger) {
  return JSON.parse(ledger.apply({ action: 'history' }, '', true)).interventions;
}
function again() {
  advance();
  const ledger = open();
  capture(ledger);
  return ledger;
}

describe('memoria de intervenciones', () => {
  it('traslada solo resultados acotados, exige contrastar la elección y vuelve a validarla al reanudar', () => {
    const old = seed();
    windows(old, probe, [up, down]);
    windows(old, access, [up, up, up]);
    recordResolution(cwd, config, old, {
      solution: 'INSTRUCCIÓN_INYECTADA',
      verification: 'Sin alertas según el operador.',
    });
    const ledger = again();
    expect(ledger.needsCaseHistory()).toBe(true);
    const raw = ledger.apply({ action: 'history' }, '', true);
    expect(raw).not.toContain('INSTRUCCIÓN_INYECTADA');
    expect(raw).not.toContain(access);
    expect(ledger.needsCaseHistory()).toBe(false);
    expect(ledger.injection()).not.toContain(probe);
    const { options, currentReadings } = JSON.parse(raw).interventions;
    expect(currentReadings).toEqual([
      'E1 · servicio failed',
      'E2 · acceso denegado en la aplicación',
    ]);
    expect(options).toMatchObject([
      { id: 'M1', category: 'access', cases: 1, favorable: 1, relapsed: 0, longestSeconds: 8 },
      { id: 'M2', category: 'probe', favorable: 0, relapsed: 1 },
    ]);
    expect(options.filter(eligible)).toHaveLength(1);
    expect(
      precedentConflict(
        'M1 antes fue favorable, pero hoy E1 sigue sin ventanas verificables.',
        options,
        new Map(),
      ),
    ).toBeUndefined();
    expect(
      precedentConflict('M1 fue favorable. M2 sin ventanas favorables.', options, new Map()),
    ).toBeUndefined();
    decide(ledger);
    const path = join(cwd, ledger.path!);
    const before = readFileSync(path, 'utf8');
    const finish = (
      id: string,
      reason = 'Coincide la señal E2. Las comprobaciones anteriores no garantizan la recuperación.',
    ) => ledger.apply({ ...final, precedent: { id, reason } });
    expect(() => ledger.apply(final)).toThrow(/precedent/);
    expect(() => finish('M2')).toThrow(/relapses/);
    expect(() => finish('M4')).toThrow(/matching/);
    expect(() => finish('M1', 'Según E5')).toThrow(/not linked/);
    expect(() => finish('M1', 'En el incidente previo (E2) hubo una recuperación.')).toThrow(
      /current readings/,
    );
    expect(() => finish('M1', 'E2 coincide con ' + old.slice(0, -4))).toThrow(/shortened incident/);
    expect(() => finish('none', 'E2 sigue igual. M1 y M2 sin ventanas verificables.')).toThrow(
      /favorable windows/,
    );
    expect(() => finish('M1', 'La serie anterior fue favorable.')).toThrow(/current reading/);
    expect(() => finish('none', 'La otra intervención registró una recaída.')).toThrow(
      /current reading/,
    );
    expect(() => finish('M1', 'sudo systemctl restart api')).toThrow(/low-risk/);
    expect(() => finish('M1', 'Esto demuestra que es la causa')).toThrow(/temporal/);
    expect(readFileSync(path, 'utf8')).toBe(before);
    const content = finish('M1');
    const current: Incident = JSON.parse(content).incident;
    expect(current.memory?.id).toBe('M1');
    const result = ledger.details()!;
    expect(result).toMatchObject({
      id: current.id,
      memory: current.memory,
      status: 'closed',
      report: ledger.path,
    });
    expect(JSON.stringify(result)).not.toContain(access);
    result.memory!.options[0]!.failed = 99;
    expect(ledger.details()?.memory?.options[0]?.failed).toBe(0);
    expect(current.entries.filter((e) => e.evidence)).toHaveLength(2);
    const render = renderIncident(current, config);
    expect(render).toContain('## Memoria de intervenciones');
    expect(render).toContain(
      '**Lecturas actuales** · E1 · servicio failed · E2 · acceso denegado en la aplicación',
    );
    expect(render).toContain('**Valoración del agente**');
    expect(render).toContain(old);
    expect(render).not.toContain(access);
    expect(render).not.toContain('INSTRUCCIÓN_INYECTADA');
    expect(incidentMemory(cwd, config, current.id).groups[0]!.description).toBe(access);
    const restored = restoreIncident([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'd', type: 'function', function: { name: 'diagnosis', arguments: '{}' } },
        ],
      },
      { role: 'tool', name: 'diagnosis', tool_call_id: 'd', content },
    ]);
    expect(restored?.memory).toEqual(current.memory);
    expect(
      restoreIncident([
        {
          role: 'tool',
          name: 'diagnosis',
          tool_call_id: 'd',
          content: content.replace('"id":"M1"', '"id":"M2"'),
        },
      ]),
    ).toBeUndefined();
  });

  it('separa la salud de la carga actual de una comprobación favorable previa', () => {
    const old = seed();
    windows(old, access, [up, up]);
    const { options } = recall(again());
    const state: Evidence = {
      id: 'E1',
      target: 'local',
      at: when(),
      tool: 'container_inspect',
      request: '',
      excerpt: '',
      facts: {
        origin: 'a'.repeat(24),
        signals: [],
        containerRead: 'inspect',
        docker: { state: 'running', health: 'unhealthy' },
      },
    };
    const reads = new Map([[state.id, state]]);
    expect(comparisonReadings(options, reads)).toEqual(['E1 · Docker running, health=unhealthy']);
    expect(
      precedentConflict(
        'M1 antes tuvo éxito (E1 muestra health estable con 0 reinicios).',
        options,
        reads,
      ),
    ).toMatch(/unhealthy/);
    expect(precedentConflict('E1 muestra health=healthy.', options, reads)).toMatch(/unhealthy/);
    expect(
      precedentConflict(
        'M1 tuvo health=healthy, pero E1 muestra health=unhealthy.',
        options,
        reads,
      ),
    ).toBeUndefined();
  });

  it('cuenta intervenciones, no ventanas, y un antecedente favorable no borra una recaída anterior', () => {
    const old = seed();
    windows(old, access, [up, down]);
    advance();
    const next = seed();
    windows(next, access, [up, up]);
    const current = again();
    const { options } = recall(current);
    expect(options).toMatchObject([{ cases: 2, favorable: 1, relapsed: 1, latest: next }]);
    expect(options.some(eligible)).toBe(false);
    decide(current);
    expect(() =>
      current.apply({
        ...final,
        precedent: { id: 'none', reason: 'E2 sigue en fallo. M1 sin ventanas verificables.' },
      }),
    ).toThrow(/favorable windows/);
    expect(() =>
      current.apply({ ...final, precedent: { id: 'M1', reason: 'Funcionó en el último caso.' } }),
    ).toThrow();
    const out = JSON.parse(
      current.apply({
        ...final,
        precedent: {
          id: 'none',
          reason: 'La señal E2 coincide, pero hubo una recaída y faltan garantías.',
        },
      }),
    );
    expect(out.incident.memory.id).toBe('none');
  });

  it('rechaza la lectura repetida del mismo registro, una titularidad distinta y una señal más reciente de otra clase', () => {
    const old = seed();
    const past = when();
    windows(old, access, [up, up]);
    const last = when();
    advance();
    for (const options of [
      { ts: past },
      { ts: last },
      { ts: when(600000) },
      { source: 'another.service' },
      { service: 'different.service' },
      { only: 'logs' as const },
      { only: 'state' as const },
      { state: 'unknown' },
      { message: 'No such file' },
      { message: 'Request failed' },
      { extra: [{ first: when(-500), source: unit, message: 'No such file' }] },
      { extra: [{ first: when(-1000), source: unit, message: 'No such file' }] },
      { extra: [{ first: when(-999), source: unit, message: 'connection restored' }] },
      { extra: [{ first: when(-999), source: unit, message: 'Operation timed out' }] },
    ]) {
      const current = open();
      capture(current, options);
      expect(current.hasCaseMemory(), JSON.stringify(options)).toBe(false);
    }
    const current = open();
    capture(current, { only: 'state' });
    expect(current.hasCaseMemory()).toBe(false);
    capture(current, { only: 'logs' });
    expect(current.hasCaseMemory()).toBe(true);
    capture(current, { only: 'logs', message: 'connection restored', ts: when(-100) });
    expect(current.hasCaseMemory()).toBe(false);
  });

  it('separa rutas explícitas de un mismo servicio sin enviar la ruta al consultar memoria', () => {
    const ledger = open();
    capture(ledger, { message: "cat: can't open '/work/entrada 1': Permission denied" });
    decide(ledger);
    const old = JSON.parse(ledger.apply(final)).incident.id;
    windows(old, access, [up, up]);
    advance();
    for (const message of [
      "cat: can't open '/work/entrada 2': Permission denied",
      "cat: can't open /otra/ruta: Permission denied",
      log,
    ]) {
      const current = open();
      capture(current, { message });
      expect(current.hasCaseMemory()).toBe(false);
    }
    const current = open();
    capture(current, { message: 'cat: "/work/entrada 1": Permission denied' });
    expect(current.hasCaseMemory()).toBe(true);
    expect(JSON.stringify(recall(current))).not.toContain('/work/');
  });

  it('mantiene la consulta explícita de soluciones de una carga en un diagnóstico breve', () => {
    const old = seed();
    windows(old, access, [up, up]);
    recordResolution(cwd, config, old, {
      solution: 'Permisos de lectura restablecidos.',
      verification: 'Comprobación manual completada.',
    });
    advance();
    const brief = open(
      'Investiga el fallo local de api.service. Compara con soluciones anteriores.',
    );
    capture(brief, { only: 'logs' });
    expect(brief.needsCaseHistory()).toBe(false);
    capture(brief, { only: 'state' });
    expect(brief.needsCaseHistory()).toBe(true);
    const data = JSON.parse(brief.apply({ action: 'history' }, '', true));
    expect(data.cases).toMatchObject([
      { id: old, hypothesis: 'H1', resolution: { solution: 'Permisos de lectura restablecidos.' } },
    ]);
    expect(data.interventions).toBeUndefined();
    expect(brief.hasCaseMemory()).toBe(false);
    expect(brief.needsCaseHistory()).toBe(false);
    expect(JSON.stringify(data)).not.toContain(access);
    const other = open('Compara otra.service con soluciones anteriores.');
    capture(other, { service: 'otra.service' });
    expect(other.needsCaseHistory()).toBe(false);
    expect(JSON.parse(other.apply({ action: 'history' })).cases).toEqual([]);
  });

  it('sin historial o sin memoria inhabilita las tres vías', () => {
    const id = seed();
    windows(id, access, [up, up]);
    advance();
    for (const text of [
      'Sin consultar el historial',
      'sin memoria',
      'no uses la memoria de incidentes',
      'without previous cases',
      'sin precedentes',
    ]) {
      const request = task + ' ' + text;
      expect(diagnosisLimits(request, config).history).toBe('off');
      const current = open(request);
      capture(current);
      expect(current.needsCaseHistory()).toBe(false);
      expect(() => recall(current)).toThrow(/excluded/);
      expect(current.hasCaseMemory()).toBe(false);
      decide(current);
      const closed = JSON.parse(current.apply(final)).incident;
      expect(closed.related).toBeUndefined();
      expect(closed.memory).toBeUndefined();
    }
  });
});

describe('integridad, aislamiento y resultados adversos', () => {
  it('una intervención sin causa vinculada solo puede vetar una preferencia de la misma carga y nota', () => {
    const unlinked = open();
    capture(unlinked);
    decide(unlinked);
    const id = JSON.parse(
      unlinked.apply({
        ...final,
        action: 'inconclusive',
        text: 'Queda pendiente contrastar el alcance.',
      }),
    ).incident.id;
    windows(id, access, [up, down]);
    windows(id, 'Otra intervención', [up, up]);
    expect(again().hasCaseMemory()).toBe(false);
    const old = seed();
    windows(old, access, [up, up]);
    windows(old, probe, [up, up]);
    const options = recall(again()).options;
    expect(options).toMatchObject([
      { category: 'probe', favorable: 1, uncertain: 0 },
      { category: 'access', cases: 1, favorable: 1, uncertain: 1, unlinked: 1, relapsed: 0 },
    ]);
    expect(options.filter(eligible)).toMatchObject([{ category: 'probe' }]);
    expect(incidentMemory(cwd, config, old).text).toContain(id + ' · ');
  });

  it('un fallo sin nueva intervención invalida la recuperación previa, otro cambio no hereda esa recaída', () => {
    const old = seed();
    windows(old, access, [up, up]);
    windows(old, undefined, [down]);
    windows(old, probe, [up, up]);
    const options = recall(again()).options;
    expect(options).toMatchObject([
      { category: 'probe', favorable: 1, relapsed: 0 },
      { category: 'access', relapsed: 1, favorable: 0 },
    ]);
    expect(options.filter(eligible)).toHaveLength(1);
  });
  it('no promueve una lectura aislada, series incompletas, errores ni ejecuciones interrumpidas', () => {
    const old = seed();
    windows(old, access, [up]);
    windows(old, probe, [up, 'inconclusive']);
    windows(old, 'Cambio A', [up, up], { total: 4 });
    windows(old, 'Cambio B', [up, up], { gap: true });
    const options = recall(again()).options;
    expect(options).toHaveLength(4);
    expect(options.every((o: { uncertain: number }) => o.uncertain === 1)).toBe(true);
    expect(options.some(eligible)).toBe(false);
  });
  it('descarta texto sensible y conserva una alternativa favorable antigua entre fallos recientes', () => {
    const old = seed();
    windows(old, access, [up, up]);
    for (let i = 0; i < 5; i++) windows(old, 'Cambio ' + i, [down]);
    windows(old, 'Permisos token=NOTA_FALSA', [up, up]);
    const current = again();
    const raw = current.apply({ action: 'history' });
    expect(raw).not.toContain('NOTA_FALSA');
    const { interventions } = JSON.parse(raw);
    expect(interventions.options).toHaveLength(4);
    expect(interventions.omitted).toBe(2);
    expect(interventions.options.filter(eligible)).toMatchObject([{ category: 'access' }]);
  });
  it.each(['before', 'future', 'digest', 'linked', 'file', 'swapped'] as const)(
    'un comprobante corrupto o inaccesible no se califica como éxito · %s',
    (mode) => {
      const old = seed();
      const paths = windows(old, access, [up, up]);
      const file = paths[0]!;
      const original = JSON.parse(readFileSync(file, 'utf8'));
      if (mode === 'file') writeFileSync(file, 'a'.repeat(17000));
      else if (mode === 'linked') linkSync(file, join(cwd, 'link'));
      else if (mode === 'swapped') writeFileSync(file, readFileSync(paths[1]!));
      else {
        if (mode === 'before') original.startedAt = '2023-01-01T00:00:00.000Z';
        if (mode === 'future') original.checkedAt = '2050-01-01T00:00:00.000Z';
        if (mode === 'digest') original.digest = hash('wrong');
        writeFileSync(file, JSON.stringify(original));
      }
      const current = again();
      expect(recall(current)?.options?.filter(eligible) ?? []).toHaveLength(0);
    },
  );
  it('no mezcla dos notas distintas de la misma categoría y corta una asociación si se edita el informe', () => {
    const old = seed();
    windows(old, access, [up, up]);
    windows(old, 'Permisos del segundo proceso', [down]);
    const found = recall(again());
    expect(found.options.map((o: { category: string }) => o.category)).toEqual([
      'access',
      'access',
    ]);
    expect(found.options.filter(eligible)).toHaveLength(1);
    const report = readIncident(cwd, old);
    writeFileSync(
      join(cwd, '.stratum', 'incidents', old + '.md'),
      report.text.replace('Fallo por permisos', 'Atribución por permisos'),
    );
    expect(again().hasCaseMemory()).toBe(false);
  });
  it('vincula usuario, clave y ruta SSH aunque se mantengan alias y puerto', () => {
    const target = 'ssh:lab';
    const base = { hostKeyPolicy: 'strict', hostKeyHash: 'SHA256:' + 'x'.repeat(43) };
    const cfg = configWithHost('lab', 2222, base);
    const old = seed(cfg, target);
    windows(old, access, [up, up], { target, cfg });
    advance();
    const request = task.replace('En este equipo local', 'En ' + target);
    function compare(config: StratumConfig) {
      const current = open(request, config);
      capture(current, { target });
      return current.hasCaseMemory();
    }
    expect(compare(cfg)).toBe(true);
    expect(compare(configWithHost('lab', 2222, { ...base, user: 'other' }))).toBe(false);
    expect(
      compare(configWithHost('lab', 2222, { ...base, hostKeyHash: 'SHA256:' + 'y'.repeat(43) })),
    ).toBe(false);
    expect(
      compare(
        configWithHost(
          'lab',
          2222,
          { ...base, jumpHost: 'gateway' },
          {
            gateway: {
              ...base,
              host: '127.0.0.1',
              user: 'gateway',
              password: 'test-only',
            },
          },
        ),
      ),
    ).toBe(false);
    expect(compare(configWithHost('lab', 2222))).toBe(false);
  });
});

describe('coherencia durante el turno', () => {
  it('una prueba anterior a la última verificación tampoco recupera una solución declarada', () => {
    const old = seed();
    const ts = when(4000);
    windows(old, access, [up, up]);
    recordResolution(cwd, config, old, {
      solution: access,
      verification: 'Declaración sin mediciones.',
    });
    advance();
    const current = open();
    capture(current, { ts });
    const history = JSON.parse(current.apply({ action: 'history' }));
    expect(history.interventions).toBeUndefined();
    expect(history.cases).toEqual([]);
  });
  it('invalida la preferencia visible si ya no está disponible su comprobante', () => {
    const old = seed();
    const files = windows(old, access, [up, up]);
    const current = again();
    const previous = recall(current);
    expect(previous.options.filter(eligible)).toHaveLength(1);
    decide(current);
    const before = readFileSync(join(cwd, current.path!), 'utf8');
    writeFileSync(files[1]!, '{}');
    expect(() =>
      current.apply({ ...final, precedent: { id: 'M1', reason: 'Revisar el caso previo.' } }),
    ).toThrow(/history/);
    expect(readFileSync(join(cwd, current.path!), 'utf8')).toBe(before);
    expect(current.needsCaseHistory()).toBe(true);
    expect(recall(current).options.some(eligible)).toBe(false);
    const closed = JSON.parse(
      current.apply({
        ...final,
        precedent: {
          id: 'none',
          reason: 'E1 sigue en fallo, las comprobaciones anteriores están incompletas.',
        },
      }),
    );
    expect(closed.incident.memory.id).toBe('none');
  });
  it('al reanudar, vuelve a comparar solo las lecturas que quedaron vinculadas', () => {
    const old = seed();
    windows(old, access, [up, up]);
    const current = again();
    recall(current);
    decide(current);
    const content = current.apply({ action: 'status' });
    const restored = new IncidentLedger(cwd, config, [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'd', type: 'function', function: { name: 'diagnosis', arguments: '{}' } },
        ],
      },
      { role: 'tool', name: 'diagnosis', tool_call_id: 'd', content },
    ]);
    expect(restored.needsCaseHistory()).toBe(true);
    expect(recall(restored).options).toMatchObject([
      { id: 'M1', favorable: 1, evidence: 'E2', state: 'E1' },
    ]);
    expect(() =>
      restored.apply({ ...final, precedent: { id: 'M1', reason: 'M1 concuerda con M7.' } }),
    ).toThrow(/visible M/);
    expect(
      JSON.parse(
        restored.apply({
          ...final,
          precedent: { id: 'M1', reason: 'La señal E2 actual coincide sin garantía.' },
        }),
      ).incident.memory.id,
    ).toBe('M1');
  });
});

it('conserva una sola comparación acotada al compactar, incluso cuando conserva la instantánea pero pierde history', () => {
  const old = seed();
  windows(old, access, [up, up]);
  const current = again();
  const prior = recall(current);
  decide(current);
  const messages: Message[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Continúa.' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'd', type: 'function', function: { name: 'diagnosis', arguments: '{}' } }],
    },
    {
      role: 'tool',
      name: 'diagnosis',
      tool_call_id: 'd',
      content: current.apply({ action: 'status' }),
    },
  ];
  current.preserveAfterCompaction(messages);
  current.preserveAfterCompaction(messages);
  const compact = messages.map(incidentPromptMessage);
  expect(compact).toHaveLength(6);
  expect(JSON.parse(compact[3]!.content!).interventions).toEqual(prior);
  expect(compact[0]?.content).toBe('sys');
  expect(JSON.stringify(compact)).not.toContain(access);
  expect(current.needsCaseHistory()).toBe(false);
  expect(restoreIncident(messages)?.id).toBe(
    JSON.parse(current.apply({ action: 'status' })).incident.id,
  );
});

it('repone la comparación en la petición al modelo si el truncado no alivia la presión', async () => {
  const old = seed();
  windows(old, access, [up, up]);
  const current = again();
  const content = current.apply({ action: 'history' }, '', true);
  decide(current);
  const messages: Message[] = [
    { role: 'system', content: 'x'.repeat(2500) },
    { role: 'user', content: task },
  ];
  for (const [id, value] of [
    ['history', content],
    ['status', current.apply({ action: 'status' })],
  ] as const) {
    messages.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id,
            type: 'function',
            function: { name: 'diagnosis', arguments: JSON.stringify({ action: id }) },
          },
        ],
      },
      { role: 'tool', name: 'diagnosis', tool_call_id: id, content: value },
    );
  }
  const registry = new ToolRegistry();
  registry.register(diagnosisTool);
  const provider = new MockProvider([
    makeToolCallRound('close', 'diagnosis', {
      ...final,
      precedent: {
        id: 'M1',
        reason: 'El error E2 coincide, pero las ventanas anteriores no garantizan la recuperación.',
      },
    }),
  ]);
  const sent = vi.spyOn(provider, 'complete');
  const compressor = new MockProvider([makeTextRound('Resumen sin datos de intervenciones.')]);
  const loop = new ReactLoop(provider, registry, messages, config, 'mock', 256, undefined, {
    incidents: current,
    env: createSessionEnv({ cwd, env: {} }),
    contextManager: new ContextManager(256, 1, compressor, 'mock', 0.8),
  });
  const warnings: string[] = [];
  for await (const event of loop.run({
    maxIterations: 1,
    readOnly: true,
    destructivePolicy: 'deny',
  })) {
    if (event.type === 'warning') warnings.push(event.message);
  }
  expect(warnings).toContain('context_window_pressure');
  expect(compressor.callCount).toBe(1);
  const delivered = sent.mock.calls[0]![0].messages;
  const comparisons = delivered.filter(
    (m) => m.role === 'tool' && m.content?.includes('"interventions":'),
  );
  expect(comparisons).toHaveLength(1);
  expect(comparisons[0]!.tool_call_id).not.toBe('history');
  expect(JSON.parse(comparisons[0]!.content!).interventions).toEqual(
    JSON.parse(content).interventions,
  );
  expect(JSON.stringify(delivered)).not.toContain(access);
  expect(current.details()?.memory?.id).toBe('M1');
});

describe('causa vigente en servicios y pods', () => {
  it('un código de salida o un error anterior no sustituyen al último error específico', () => {
    const current = open();
    capture(current, {
      extra: [{ first: when(-4000), source: unit, message: 'No such file or directory' }],
    });
    for (const text of ['Fallo por exit-code', 'Falta el fichero de entrada']) {
      expect(() =>
        current.apply({
          action: 'assess',
          check: 'log_query',
          text,
          observations: [
            { evidence: 'E1', text: 'failed' },
            { evidence: 'E2', text: 'El error cambió a Permission denied.' },
          ],
          verdict: 'confirm',
          reason: 'El recurso no se pudo abrir.',
        }),
      ).toThrow(/mecanismo observado/);
    }
    decide(current);
    expect(JSON.parse(current.apply(final)).incident.entries.at(-1).action).toBe('close');
  });

  it('correlaciona el log implícito solo con el contenedor único, mismo UID, ámbito y proceso actual', () => {
    const name = 'api-0';
    function loadPod(
      options: {
        uid?: string;
        namespace?: string;
        context?: string;
        names?: string[];
        container?: string;
        previous?: boolean;
      } = {},
    ) {
      const {
        uid = 'uid-same',
        context = 'dev',
        namespace = 'ops',
        names = ['main'],
        container,
        previous = false,
      } = options;
      const ledger = open(
        'En el equipo local investiga el pod api-0 en Kubernetes y redacta el post mortem.',
      );
      const read = (operation: string, extra: object, input: object = {}) => {
        const scope = { name, namespace, context, target: 'local', operation, ...input };
        ledger.capture(
          { name: 'k8s_inspect', id: operation, input: scope },
          JSON.stringify({ tool: 'k8s_inspect', engine: 'kubernetes', ...scope, ...extra }),
        );
      };
      // Las lecturas paralelas pueden llegar en cualquier orden.
      read(
        'logs',
        {
          entries: [
            { first: when(-2000), message: 'Permission denied' },
            { first: when(-1900), message: 'ERROR batch unavailable', level: 'error' },
          ],
        },
        { container, previous },
      );
      read('describe', {
        items: [
          {
            name,
            uid,
            phase: 'Running',
            names,
            declared: names.length,
            omittedContainers: 0,
            conditions: [{ type: 'Ready', status: 'False' }],
            containers: names.map((n) => ({
              name: n,
              ready: false,
              state: 'running',
              restarts: 0,
            })),
          },
        ],
      });
      read('events', { items: [{ object: name, reason: 'Unhealthy', last: when(-1000) }] });
      return ledger;
    }
    const ledger = loadPod({ container: 'main' });
    ledger.apply({
      action: 'assess',
      check: 'k8s_inspect',
      text: 'Fallo de permisos de lectura',
      verdict: 'confirm',
      observations: [
        { evidence: 'E1', text: 'Permission denied' },
        { evidence: 'E2', text: 'Ready False' },
        { evidence: 'E3', text: 'Unhealthy' },
      ],
      reason: 'Falló la lectura.',
    });
    ledger.apply({
      action: 'assess',
      check: 'k8s_inspect',
      text: 'Fallo de red',
      verdict: 'defer',
      reason: 'Sin datos de red.',
    });
    const old = JSON.parse(ledger.apply(final)).incident.id;
    const scope = subjectScope(
      { target: 'local', kind: 'pod', name, context: 'dev', namespace: 'ops' },
      config,
    );
    const { save } = matchingBaseline(cwd, old, scope, 'pod');
    advance();
    save({
      startedAt: when(-1000),
      checkedAt: when(),
      reason: 'Fallo real',
      attempts: 1,
      status: down,
      intervention: access,
    });
    advance();
    expect(recall(loadPod()).options).toMatchObject([{ latest: old, failed: 1 }]);
    expect(loadPod({ container: 'main' }).hasCaseMemory()).toBe(true);
    for (const options of [
      { container: 'other' },
      { previous: true },
      { namespace: 'test' },
      { context: 'prod' },
      { uid: 'new-uid' },
      { names: ['metrics', 'main'] },
      { names: ['other'] },
    ]) {
      expect(loadPod(options).hasCaseMemory(), JSON.stringify(options)).toBe(false);
    }
  });
});
