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
import { parseUnixSystem } from '../tools/infra/system.js';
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
  it('distingue el total de series de sus ventanas al contrastar un antecedente', () => {
    const old = seed();
    windows(old, access, [up, up]);
    const ledger = again();
    const { options } = recall(ledger);
    decide(ledger);
    const finish = (reason: string) => ledger.apply({ ...final, precedent: { id: 'M1', reason } });
    for (const claim of [
      'M1 (1 ventana favorable)',
      'M1: 2 series favorables',
      'M1 had 3 favorable windows',
    ]) {
      expect(() => finish('E2 coincide con ' + claim)).toThrow(
        /1 favorable series covering 2 favorable windows/,
      );
      expect(ledger.active).toBe(true);
    }
    for (const claim of [
      'M1 no tuvo 2 series favorables',
      'M1 tuvo 1 serie favorable',
      'M1 has 2 favorable windows',
      'M1 (1 ventana favorable de las 2)',
    ])
      expect(precedentConflict(claim, options, new Map())).toBeUndefined();
    finish('E2 coincide con M1 (2 ventanas favorables).');
    expect(ledger.details()?.memory?.id).toBe('M1');
  });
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
      {
        extra: [
          { first: when(-9000), last: when(-500), count: 2, source: unit, message: 'nc: timeout' },
        ],
      },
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
    const ledger = again();
    const options = recall(ledger).options;
    expect(options).toMatchObject([
      { category: 'probe', favorable: 1, uncertain: 0 },
      { category: 'access', cases: 1, favorable: 1, uncertain: 1, unlinked: 1, relapsed: 0 },
    ]);
    expect(options.filter(eligible)).toMatchObject([{ category: 'probe' }]);
    expect(incidentMemory(cwd, config, old).text).toContain(id + ' · ');
    decide(ledger);
    expect(() =>
      ledger.apply({
        ...final,
        precedent: { id: 'M2', reason: 'E2 coincide con el caso previo.' },
      }),
    ).toThrow(/M2 is excluded.*cases without a linked cause: 1.*Retry close/);
    expect(ledger.active).toBe(true);
    ledger.apply({
      ...final,
      precedent: { id: 'none', reason: 'E2 no aclara el caso sin causa vinculada.' },
    });
    expect(ledger.details()?.memory?.id).toBe('none');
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
  it('conserva el flujo paso a paso al reanudar un post mortem con una hipótesis abierta', () => {
    const ledger = open();
    expect(ledger.canObserve).toBe(false);
    const content = ledger.apply({
      action: 'hypothesis',
      text: 'Denegación de acceso',
      check: 'log_query',
    });
    expect(ledger.canObserve).toBe(true);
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
    expect(restored.canObserve).toBe(true);
    restored.apply({ action: 'defer', hypothesis: 'H1', text: 'Falta el registro.' });
    expect(restored.canObserve).toBe(false);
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

describe('condiciones de intervenciones competidoras (19.7)', () => {
  const operation = (verb: string) => 'EACCES: cannot ' + verb + ' /work/input: Permission denied';
  function historic(verb: string, note: string, result: Outcome[] = [up, up]) {
    const ledger = open(task + ' Sin consultar el historial.');
    capture(ledger, { message: operation(verb) });
    decide(ledger);
    const id = JSON.parse(ledger.apply(final)).incident.id;
    windows(id, note, result);
    advance();
    return id;
  }
  function recurring(verb: string, request?: string) {
    const ledger = open(request);
    capture(ledger, { message: operation(verb) });
    const options = request ? undefined : (recall(ledger)?.options ?? []);
    decide(ledger);
    return {
      ledger,
      options,
      choose: (id: string, reason = 'E2 coincide con M2 por lectura, M1 fue escritura.') =>
        JSON.parse(ledger.apply({ ...final, precedent: { id, reason } })).incident as Incident,
    };
  }

  it('presenta la condición actual una sola vez, separada de dos precedentes con la misma categoría', () => {
    historic('write', 'Permisos de escritura. SENSIBLE-A.');
    historic('read', 'Permisos de lectura. SENSIBLE-B.');
    const ledger = open();
    capture(ledger, {
      message: operation('write'),
      extra: [{ first: when(-3000), source: unit, message: operation('read') }],
    });
    const content = ledger.apply({ action: 'history' }, '', true);
    const input: Message = { role: 'tool', name: 'diagnosis', content, tool_call_id: 'a' };
    const view = incidentPromptMessage(input);
    const data = JSON.parse(view.content!).interventions;
    expect(data.observedBySignal).toEqual({ E2: { condition: 'write', evidence: 'E2' } });
    expect(data.options.map((o: { previousConditions: string[] }) => o.previousConditions)).toEqual(
      [['read'], ['write']],
    );
    expect(view.content).not.toContain('SENSIBLE-');
    expect(view.content).not.toContain('permisos o acceso de lectura');
    expect(view.content).not.toContain('"current"');
    expect(view.content!.length).toBeLessThan(content.length);
    expect(JSON.parse(input.content!).interventions.options[0].context.current.value).toBe('write');
    const messages: Message[] = [{ role: 'user', content: task }];
    ledger.preserveAfterCompaction(messages);
    expect(JSON.parse(incidentPromptMessage(messages[2]!).content!).interventions).toEqual(data);
  });

  it('conserva el empate cuando dos operaciones de la misma ruta tienen la última fecha', () => {
    historic('read', 'Corrección de permisos A');
    historic('write', 'Corrección de permisos B');
    const ledger = open();
    capture(ledger, {
      message: operation('read'),
      extra: [{ first: when(-1000), source: unit, message: operation('write') }],
    });
    const options = recall(ledger).options;
    expect(options).toHaveLength(2);
    expect(options[0].context.current).toBeUndefined();
    decide(ledger);
    expect(() =>
      ledger.apply({ ...final, precedent: { id: 'M1', reason: 'E2 favorece M1 sobre M2.' } }),
    ).toThrow(/current and previous/);
    const row = JSON.parse(
      ledger.apply({
        ...final,
        precedent: { id: 'none', reason: 'E2 registra dos intentos simultáneos.' },
      }),
    );
    expect(row.incident.memory.id).toBe('none');
  });

  it('permite abstenerse ante una coincidencia sin negar una medición que consta en ambas lecturas', () => {
    historic('read', 'A');
    historic('write', 'B');
    const { ledger, choose } = recurring('read');
    expect(() =>
      choose('none', 'Ningún M coincide con la condición medida: E2 es lectura.'),
    ).toThrow(/may still abstain/);
    expect(() =>
      choose(
        'none',
        'E2 acredita lectura, ninguna condición coincide de forma única con la medición actual.',
      ),
    ).toThrow(/may still abstain/);
    expect(() => choose('none', 'No option matches the observed condition. E2 is read.')).toThrow(
      /may still abstain/,
    );
    expect(ledger.active).toBe(true);
    expect(
      choose('none', 'E2 coincide con M2. No hay certeza sobre el efecto del cambio.').memory?.id,
    ).toBe('none');
    expect(readFileSync(join(cwd, ledger.path!), 'utf8')).toContain(
      '**Contraste de la CLI** · E2 y M2 comparten la condición «lectura denegada»',
    );
    const other = recurring('execute');
    expect(
      other.choose('none', 'Ninguna opción coincide con la condición actual. E2 es ejecución.')
        .memory?.id,
    ).toBe('none');
    expect(readFileSync(join(cwd, other.ledger.path!), 'utf8')).not.toContain(
      'Contraste de la CLI',
    );
  });

  it('separa incertidumbre actual de resultados pasados verificados al comparar opciones', () => {
    historic('write', 'A');
    historic('read', 'B');
    const { ledger, choose, options } = recurring('read');
    const before = readFileSync(join(cwd, ledger.path!), 'utf8');
    for (const claim of [
      'E2 coincide con M1; M2 describe otra operación y sus ventanas son inciertas.',
      'E2 coincides with M1. M2 (write) had uncertain windows.',
      'E2 favorece a M1. Las series previas de M2 fueron inciertas.',
    ])
      expect(() => choose('M1', claim)).toThrow(/verified favorable/);
    for (const claim of [
      'M1 tiene ventanas favorables. Las de hoy son inciertas.',
      'M2 podría fallar. Sus resultados futuros son inciertos.',
      'M2 no tuvo ventanas inciertas.',
      'Si las ventanas de M2 fueran inciertas, me abstendría.',
      'M1 fue favorable. M2 podría tener ventanas inciertas.',
    ])
      expect(precedentConflict(claim, options, new Map())).toBeUndefined();
    expect(readFileSync(join(cwd, ledger.path!), 'utf8')).toBe(before);
    expect(
      choose('M1', 'E2 es lectura como M1. M2 fue escritura y su efecto hoy es incierto.').memory
        ?.id,
    ).toBe('M1');
  });

  it('distingue un empate inventado de una duda sobre si funcionará la intervención', () => {
    historic('write', 'A');
    historic('read', 'B');
    const { choose } = recurring('read');
    for (const claim of [
      'E2 es lectura, pero M1 y M2 igualan la condición medida.',
      'E2 es lectura. M1 y M2 coinciden con la condición actual.',
      'M1 and M2 both match the observed condition. E2 is read.',
    ])
      expect(() => choose('none', claim)).toThrow(/may still abstain/);
    expect(
      choose(
        'none',
        'M1 y M2 coinciden en la señal general. E2 distingue la lectura, se desconoce el efecto.',
      ).memory?.id,
    ).toBe('none');
  });

  it('admite dos éxitos y exige el contraste de la operación actual, aunque el otro sea más reciente', () => {
    historic('read', 'Ajustados los permisos de lectura. SECRETO_HISTÓRICO.');
    historic('write', 'Repuesta la configuración del escritor.');
    const { ledger, options, choose } = recurring('read');
    expect(options.filter(eligible)).toHaveLength(2);
    expect(options.map((o: { context: unknown }) => o.context)).toEqual([
      { previous: ['write'], current: { value: 'read', evidence: 'E2' } },
      { previous: ['read'], current: { value: 'read', evidence: 'E2' } },
    ]);
    const before = readFileSync(join(cwd, ledger.path!), 'utf8');
    expect(ledger.injection()).toContain('M1=write, M2=read');
    expect(ledger.injection()).not.toContain('mode is undetermined');
    expect(() => choose('M1')).toThrow(/current and previous/);
    expect(() => choose('M2', 'E2 coincide con M2.')).toThrow(/M1 and M2/);
    expect(() => choose('M2', 'E2 es lectura. M2 fue escritura y M1 fue de lectura.')).toThrow(
      /contradicts/,
    );
    expect(() => choose('M2', 'E2 records read. M2 (write), M1=read.')).toThrow(/contradicts/);
    expect(readFileSync(join(cwd, ledger.path!), 'utf8')).toBe(before);
    const result = choose('M2');
    expect(result.memory?.id).toBe('M2');
    expect(JSON.stringify(result.memory)).not.toContain('SECRETO_HISTÓRICO');
    const report = readFileSync(join(cwd, ledger.path!), 'utf8');
    expect(report).toContain('lectura denegada');
    expect(report).toContain('escritura denegada');
    expect(report).not.toContain('SECRETO_HISTÓRICO');
  });
  it.each(['open', 'execute', 'fetch', 'open for read or write', 'open /work/other and read'])(
    'se abstiene cuando no hay coincidencia única (%s)',
    (verb) => {
      historic('write', 'Intervención a');
      historic('read', 'Intervención b');
      const { options, choose } = recurring(verb);
      if (verb.includes('other')) {
        expect(options).toHaveLength(0);
        return;
      }
      expect(options.filter(eligible)).toHaveLength(2);
      expect(() => choose('M1')).toThrow(/current and previous/);
      expect(() => choose('M2')).toThrow(/current and previous/);
      expect(choose('none', 'E2 no permite elegir con certeza entre M1 y M2.').memory?.id).toBe(
        'none',
      );
    },
  );
  it('una única serie favorable condicionada no se aplica a una operación distinta', () => {
    historic('read', 'Acceso verificado');
    const { choose } = recurring('write');
    expect(() => choose('M1')).toThrow(/current and previous/);
    expect(choose('none', 'E2 muestra una escritura, M1 fue lectura.').memory?.id).toBe('none');
  });
  it('ni el recuento ni la antigüedad resuelven un empate real y la exclusión no muestra indicios', () => {
    historic('read', 'Ajuste de permisos A');
    historic('read', 'Ajuste de permisos A');
    historic('read', 'Ajuste de permisos B');
    const { options, choose } = recurring('read');
    expect(options.map((o: { favorable: number }) => o.favorable)).toEqual([1, 2]);
    for (const id of ['M1', 'M2']) expect(() => choose(id)).toThrow(/current and previous/);
    const tied = choose('none', 'E2 muestra una lectura igual a la de M1 y M2.');
    expect(readFileSync(join(cwd, '.stratum', 'incidents', tied.id + '.md'), 'utf8')).not.toContain(
      'Contraste de la CLI',
    );
    const { ledger } = recurring('read', task + ' Sin usar la memoria de incidentes.');
    expect(ledger.hasCaseMemory()).toBe(false);
    expect(ledger.needsCaseHistory()).toBe(false);
    expect(ledger.injection()).not.toContain('context.current');
    expect(() => recall(ledger)).toThrow(/excluded/);
    const out = JSON.parse(ledger.apply(final)).incident;
    expect(out.memory).toBeUndefined();
    expect(out.inquiry).toBeUndefined();
  });
  it('una recaída veta la opción aunque sea la única con el contexto correcto', () => {
    historic('write', 'Corrección A');
    historic('read', 'Corrección B');
    historic('read', 'Corrección B', [up, down]);
    const { options, choose } = recurring('read');
    expect(options.filter(eligible)).toHaveLength(1);
    expect(() => choose('M1')).toThrow(/relapses/);
    expect(() => choose('M2')).toThrow(/current and previous/);
    choose('none', 'E2 es lectura, M1 tuvo recaída y M2 era escritura.');
  });
  it('una quinta opción favorable oculta impide tratar una coincidencia como única', () => {
    for (let i = 0; i < 5; i++) historic(i === 4 ? 'read' : 'write', 'Corrección ' + i);
    const { options, choose } = recurring('read');
    expect(options).toHaveLength(4);
    expect(options[0].context.hidden).toBe(true);
    expect(() => choose('M1')).toThrow(/current and previous/);
    choose('none', 'E2 coincide pero el historial es parcial.');
  });
});

describe('memoria de comprobaciones y ENOSPC (19.7)', () => {
  const full = 'ENOSPC: cannot create /var/queue/job: No space left on device';
  const finish = { ...final, text: 'H1 registra ENOSPC al crear una entrada.' };
  const subject = (request = task) => {
    const ledger = open(request);
    capture(ledger, { message: full });
    return ledger;
  };
  const disk = (mount = '/var/queue', availableBytes = 0, availableInodes = 100) => ({
    mount,
    totalBytes: 100000,
    availableBytes,
    inodes: 1000,
    availableInodes: availableInodes + 1,
  });
  const bytes = { ...disk(), availableInodes: 800 };
  const inodes = { ...disk(), availableBytes: 90000, availableInodes: 0 };
  const normal = { ...bytes, availableBytes: 80000 };
  function inspect(ledger: IncidentLedger, disks?: object[], target = 'local') {
    const section = disks ? 'disks' : 'resources';
    const resources = { cpuPercent: 12, availableMemoryBytes: 4000, memoryBytes: 5000 };
    return ledger.capture(
      { id: 'sample', name: 'sys_inspect', input: { target, sections: [section] } },
      JSON.stringify({ tool: 'sys_inspect', target, ...(disks ? { disks } : { resources }) }),
    );
  }
  function assess(
    ledger: IncidentLedger,
    metric: boolean,
    refuted = false,
    explanation = 'Fallo ENOSPC al escribir en el volumen.',
  ) {
    ledger.apply({
      action: 'assess',
      check: 'log_query',
      text: explanation,
      observations: [
        { evidence: 'E1', text: 'Servicio failed.' },
        { evidence: 'E2', text: 'ENOSPC en el registro.' },
        ...(metric ? [{ evidence: 'E3', text: 'Medición del volumen.' }] : []),
      ],
      verdict: 'confirm',
      reason: 'El registro y el estado coinciden.',
    });
    ledger.apply({
      action: 'assess',
      check: 'sys_inspect',
      text: 'Saturación de memoria',
      ...(refuted ? { observations: [{ evidence: 'E4', text: 'RAM disponible.' }] } : {}),
      verdict: refuted ? 'refute' : 'defer',
      reason: refuted ? 'Hay RAM libre en la muestra.' : 'Falta la muestra de memoria.',
    });
  }
  function history(d: object, note?: string) {
    const ledger = subject(task + ' Sin consultar el historial.');
    inspect(ledger, [d]);
    inspect(ledger);
    assess(ledger, true, true);
    const id = JSON.parse(ledger.apply(finish)).incident.id;
    if (note) windows(id, note, [up, up]);
    advance();
    return id;
  }
  const both = () => {
    history(inodes, 'Se corrigió la capacidad de metadatos.');
    history(bytes, 'Se recuperó la capacidad de almacenamiento.');
  };
  const choose = (ledger: IncidentLedger, id: string, reason: string) =>
    JSON.parse(ledger.apply({ ...finish, precedent: { id, reason } })).incident as Incident;

  it('aprende una lectura útil antes de ver la métrica, sugiere postergar solo descartes repetidos y conserva los datos al compactar', () => {
    history(inodes);
    const once = subject();
    const first = JSON.parse(once.apply({ action: 'history' }, '', true));
    expect(first.inquiry).toEqual([
      { evidence: 'E2', state: 'E1', check: 'disks', used: 1, ruledOut: 0 },
    ]);
    expect(first.checkPriority).not.toContain('resources');
    history(bytes);
    const ledger = subject();
    expect(ledger.hasCaseMemory()).toBe(false);
    expect(ledger.needsCaseHistory()).toBe(true);
    const advice = JSON.parse(ledger.apply({ action: 'history' }, '', true));
    expect(advice.inquiry).toEqual([
      { evidence: 'E2', state: 'E1', check: 'disks', used: 2, ruledOut: 0 },
      { evidence: 'E2', state: 'E1', check: 'resources', used: 0, ruledOut: 2 },
    ]);
    expect(advice.checkOrder).toEqual({ first: ['disks'], later: ['resources'] });
    expect(advice.checkPriority).toContain('sys_inspect sections=["disks"]');
    expect(advice.checkPriority).toContain('Only ruled out alternatives repeatedly');
    expect(advice.checkPriority).toContain('Reuse the service error already observed.');
    expect(ledger.needsCaseHistory()).toBe(false);
    expect(ledger.injection()).not.toContain('EACCES');
    const messages: Message[] = [{ role: 'user', content: task }];
    ledger.preserveAfterCompaction(messages);
    ledger.preserveAfterCompaction(messages);
    expect(messages).toHaveLength(3);
    const checkpoint = incidentPromptMessage(messages[2]!);
    expect(JSON.parse(checkpoint.content!).inquiry).toEqual(advice.inquiry);
    expect(inspect(ledger, [bytes])).toBe('E3');
    expect(inspect(ledger)).toBe('E4');
    expect(JSON.parse(ledger.apply({ action: 'history' })).checkPriority).toBeUndefined();
    assess(ledger, true, true);
    const row = JSON.parse(ledger.apply(finish)).incident;
    expect(row.inquiry).toEqual(advice.inquiry);
    expect(row.memory).toBeUndefined();
    expect(readFileSync(join(cwd, ledger.path!), 'utf8')).toContain(
      '## Comprobaciones en casos comparables',
    );
  });
  it.each([
    'El montaje de la cola tiene cero bytes libres y falló la creación.',
    'No se pudo escribir porque quedan 0 bytes disponibles.',
    'The volume has no free bytes.',
  ])(
    'indexa la condición medida aunque la hipótesis no repita el código del diario (%s)',
    (claim) => {
      const ledger = subject();
      inspect(ledger, [bytes]);
      assess(ledger, true, false, claim);
      const id = JSON.parse(ledger.apply(finish)).incident.id;
      const cause = readIndex(readIncident(cwd, id))?.causes[0];
      expect(cause?.anchor).toMatchObject({
        kind: 'enospc',
        state: 'E1',
        reading: 'E2',
        context: { value: 'bytes', evidence: 'E3' },
      });
      expect(cause?.checks?.used).toEqual(['disks']);
      windows(id, 'Recuperada capacidad de la cola.', [up, up]);
      advance();
      const next = subject();
      inspect(next, [bytes]);
      expect(recall(next).options[0]).toMatchObject({
        favorable: 1,
        context: { previous: ['bytes'] },
      });
    },
  );
  it.each([
    [bytes, 'El servicio está fallando.'],
    [bytes, 'Quedan 20 bytes libres.'],
    [bytes, 'En el montaje hay 1,0 bytes libres.'],
    [inodes, 'El volumen tiene cero bytes disponibles.'],
  ] as const)(
    'no permite que una cifra ajena o un síntoma suplanten al mecanismo de ENOSPC (%s, %s)',
    (disk, claim) => {
      const ledger = subject();
      inspect(ledger, [disk]);
      expect(() => assess(ledger, true, false, claim)).toThrow(/mecanismo/);
      const pending = JSON.parse(ledger.apply({ action: 'status' })).incident as Incident;
      expect(pending.entries.map((e) => e.action)).toEqual(['symptom']);
      assess(ledger, true);
      expect(JSON.parse(ledger.apply(finish)).status).toBe('closed');
    },
  );
  it('el loop ofrece observe para completar una causa confirmada antes del cierre', async () => {
    const ledger = subject();
    inspect(ledger, [bytes]);
    ledger.apply({
      action: 'assess',
      check: 'log_query',
      text: 'ENOSPC en la cola.',
      observations: [
        { evidence: 'E2', text: 'Fallo en el diario.' },
        { evidence: 'E3', text: 'Sin bytes libres.' },
      ],
      verdict: 'confirm',
      reason: 'El fallo de escritura coincide con la medición.',
    });
    ledger.apply({
      action: 'assess',
      check: 'sys_inspect',
      text: 'Fallo por falta de RAM.',
      verdict: 'defer',
      reason: 'Falta una muestra de memoria.',
    });
    expect(ledger.nextStep()).toContain('Usa observe');
    const registry = new ToolRegistry();
    registry.register(diagnosisTool);
    const provider = new MockProvider([
      makeToolCallRound('link', 'diagnosis', {
        action: 'observe',
        hypothesis: 'H1',
        evidence: 'E1',
        text: 'La unidad ha fallado.',
      }),
      makeToolCallRound('close', 'diagnosis', finish),
    ]);
    const sent = vi.spyOn(provider, 'complete');
    const messages: Message[] = [
      { role: 'system', content: 'Solo lectura.' },
      { role: 'user', content: task },
    ];
    const loop = new ReactLoop(provider, registry, messages, config, 'mock', 32000, undefined, {
      incidents: ledger,
      env: createSessionEnv({ cwd, env: {} }),
    });
    const errors: string[] = [];
    for await (const event of loop.run({
      maxIterations: 2,
      readOnly: true,
      destructivePolicy: 'deny',
    }))
      if (event.type === 'tool_error') errors.push(event.error);
    expect(errors).toEqual([]);
    const offered = sent.mock.calls.map(
      ([r]) =>
        r.tools?.find((t) => t.function.name === 'diagnosis')?.function.parameters.properties,
    );
    expect(offered[0]).toMatchObject({
      action: { enum: expect.arrayContaining(['observe']) },
      hypothesis: expect.anything(),
      evidence: expect.anything(),
    });
    expect(offered[1]).not.toHaveProperty('evidence');
    expect(ledger.details()?.status).toBe('closed');
    const id = ledger.details()!.id;
    expect(readIndex(readIncident(cwd, id))?.causes[0]?.anchor).toMatchObject({
      state: 'E1',
      reading: 'E2',
      context: { value: 'bytes', evidence: 'E3' },
    });
  });
  it('conserva la medición del volumen afectado cuando el lector Linux incluye /run', () => {
    both();
    const ledger = subject();
    const snapshot = parseUnixSystem(
      `__stratum_disks__
Filesystem 1024-blocks Used Available Capacity Mounted on
tmpfs 1024 12 1012 2% /run
/dev/sda1 20000 5000 15000 25% /
/dev/sdb1 1000 1000 0 100% /var/queue
__stratum_inodes__
Filesystem Inodes IUsed IFree IUse% Mounted on
tmpfs 200 11 189 6% /run
/dev/sda1 4000 1000 3000 25% /
/dev/sdb1 500 100 400 20% /var/queue
__stratum_end__`,
      'linux',
      10,
    );
    expect(snapshot.disks).toContainEqual(expect.objectContaining({ mount: '/run' }));
    inspect(ledger, snapshot.disks as object[]);
    const current = recall(ledger).options[0].context.current;
    expect(current).toEqual({ value: 'bytes', evidence: 'E3' });
    assess(ledger, true);
    expect(
      choose(ledger, 'M1', 'E3 agota los bytes de M1, frente a los inodos de M2.').memory?.id,
    ).toBe('M1');
  });
  it('pide distinguir bytes e inodos y revalida el historial después de recibir la E que decide', () => {
    both();
    const ledger = subject();
    const initial = recall(ledger);
    expect(initial.options.filter(eligible)).toHaveLength(2);
    expect(initial.options[0].context.current).toBeUndefined();
    inspect(ledger, [{ ...bytes, mount: '/' }, inodes]);
    expect(ledger.needsCaseHistory()).toBe(true);
    const now = recall(ledger);
    expect(now.options[1].context).toEqual({
      current: { value: 'inodes', evidence: 'E3' },
      previous: ['inodes'],
    });
    expect(now.currentReadings).toContain('E3 · sin inodos disponibles y con bytes libres');
    expect(ledger.injection()).toContain('M1=bytes, M2=inodes');
    expect(ledger.injection()).not.toContain('No unique measured limit');
    assess(ledger, true);
    expect(() => choose(ledger, 'M1', 'E3 coincide con M1, a diferencia de M2.')).toThrow(
      /current and previous/,
    );
    expect(() => choose(ledger, 'M2', 'E2 coincide con M2 y no con M1.')).toThrow(/distinguishing/);
    expect(() => choose(ledger, 'M2', 'E3 da cero inodos, M2 (bytes) y M1 (inodos).')).toThrow(
      /contradicts/,
    );
    const row = choose(ledger, 'M2', 'E3 coincide con los inodos de M2, M1 fue por bytes.');
    expect(row.memory?.id).toBe('M2');
    expect(row.inquiry).toHaveLength(2);
    expect(incidentMemory(cwd, config, row.id).text).toContain('sin inodos disponibles');
    expect(JSON.stringify(row.memory)).not.toContain('/var/queue');
  });
  it.each([
    ['otra ruta', [{ ...bytes, mount: '/tmp' }]],
    ['ambas reservas a cero', [{ ...inodes, availableBytes: 0 }]],
    ['porcentaje redondeado a cero', [{ ...bytes, availableBytes: 1 }]],
    ['otra reserva bajo presión', [{ ...bytes, availableInodes: 4 }]],
    [
      'más de doce montajes',
      [bytes, ...Array.from({ length: 12 }, (_, i) => ({ ...normal, mount: '/var/m' + i }))],
    ],
    ['montaje duplicado', [bytes, bytes]],
    ['inodos sin medir', [{ ...bytes, availableInodes: null }]],
    ['volumen distinto al del incidente anterior', [{ ...inodes, mount: '/var' }]],
    ['reserva normal del montaje más específico', [{ ...inodes, mount: '/' }, normal]],
  ] as const)('no decide por %s', (_label, disks) => {
    both();
    const ledger = subject();
    inspect(ledger, [...disks]);
    recall(ledger);
    assess(ledger, true);
    for (const id of ['M1', 'M2'])
      expect(() => choose(ledger, id, 'E3 coincide con M1 frente a M2.')).toThrow(
        /current and previous/,
      );
    expect(choose(ledger, 'none', 'E2 no separa con certeza M1 de M2.').memory?.id).toBe('none');
  });
  it('registra una condición parcial para justificar la abstención y restaura solo referencias comprobables', () => {
    both();
    const ledger = subject();
    inspect(ledger, [{ ...bytes, availableInodes: null }]);
    const options = recall(ledger).options;
    expect(options[0].context.examined).toBe('E3');
    expect(options[0].context.current).toBeUndefined();
    assess(ledger, true);
    const row = choose(ledger, 'none', 'E3 no mide inodos. No basta para elegir M1 o M2.');
    const restore = () =>
      restoreIncident([
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'd', type: 'function', function: { name: 'diagnosis', arguments: '{}' } },
          ],
        },
        {
          role: 'tool',
          name: 'diagnosis',
          tool_call_id: 'd',
          content: JSON.stringify({ incident: row }),
        },
      ]);
    expect(restore()?.memory?.id).toBe('none');
    const c = row.memory!.options[0]!.context!;
    c.examined = 'E1';
    expect(restore()).toBeUndefined();
    c.examined = 'E3';
    c.current = { evidence: 'E3', value: 'bytes' };
    expect(restore()).toBeUndefined();
    delete c.current;
    row.inquiry![0]!.check = 'stats';
    expect(restore()).toBeUndefined();
  });

  it('prioriza una comprobación una vez y respeta los avisos del lector incluso sin una muestra', () => {
    history(inodes);
    const ledger = subject();
    const advice = JSON.parse(ledger.apply({ action: 'history' }, '', true));
    expect(advice.inquiry).toHaveLength(1);
    expect(advice.checkPriority).toContain('disks');
    expect(ledger.nextStep()).toContain('history.inquiry');
    ledger.capture(
      { id: 'd', name: 'sys_inspect', input: { target: 'local', sections: ['disks'] } },
      JSON.stringify({ tool: 'sys_inspect', target: 'local', warnings: ['disks unavailable'] }),
    );
    expect(JSON.parse(ledger.apply({ action: 'history' })).checkPriority).toBeUndefined();
    expect(ledger.nextStep()).not.toContain('sections=["disks"]');
    expect(ledger.nextStep()).not.toContain('history.inquiry');
  });

  it.each([
    [
      'resources',
      'Out of memory: Killed process 101 (worker)',
      'El sistema terminó el proceso por OOM.',
    ],
    ['gpu', 'CUDA out of memory', 'Falló la reserva de memoria de GPU.'],
  ])(
    'solo aprende la medida de %s si confirma presión cerca del error en el mismo host',
    (check, message, cause) => {
      const next = () => {
        const ledger = open();
        capture(ledger, { message });
        return ledger;
      };
      const learn = (pressure: boolean) => {
        const ledger = next();
        const sample =
          check === 'gpu'
            ? { gpu: [{ id: 'gpu0', usedMiB: pressure ? 999 : 100, totalMiB: 1000 }] }
            : {
                resources: {
                  cpuPercent: 12,
                  memoryBytes: 1000,
                  availableMemoryBytes: pressure ? 20 : 750,
                },
              };
        ledger.capture(
          { name: 'sys_inspect', id: 's', input: { target: 'local', sections: [check] } },
          JSON.stringify({ tool: 'sys_inspect', target: 'local', ...sample }),
        );
        ledger.apply({
          action: 'assess',
          check: 'log_query',
          text: cause,
          observations: [
            { evidence: 'E1', text: 'Servicio en fallo.' },
            { evidence: 'E2', text: message },
            {
              evidence: 'E3',
              text: pressure ? 'Margen de memoria bajo.' : 'La muestra posterior tiene margen.',
            },
          ],
          verdict: 'confirm',
          reason: 'El registro identifica el mecanismo.',
        });
        ledger.apply({
          action: 'assess',
          check: 'log_query',
          text: 'Fallo de conectividad.',
          verdict: 'defer',
          reason: 'Falta una medida independiente.',
        });
        ledger.apply({ ...final, text: 'H1. ' + cause });
        advance();
      };
      learn(false);
      expect(next().needsCaseHistory()).toBe(false);
      learn(true);
      const ledger = next();
      expect(ledger.hasCaseMemory()).toBe(false);
      const advice = JSON.parse(ledger.apply({ action: 'history' }, '', true));
      expect(advice.inquiry).toEqual([
        { evidence: 'E2', state: 'E1', check, used: 1, ruledOut: 0 },
      ]);
      expect(advice.checkOrder).toEqual({ first: [check], later: [] });
    },
  );

  it('mantiene la guía general de ENOSPC cuando no hay histórico y no inventa series', () => {
    const ledger = subject();
    expect(ledger.nextStep()).toContain('sections=["disks"]');
    expect(ledger.needsCaseHistory()).toBe(false);
    inspect(ledger, [inodes]);
    expect(ledger.nextStep()).toContain('E1, E2, E3');
    expect(ledger.hasCaseMemory()).toBe(false);
  });

  it('ignora muestras fuera de ventana, contradictorias y denegadas, sin reintentar', () => {
    both();
    const ledger = subject();
    ledger.failed(
      { name: 'sys_inspect', id: 's', input: { target: 'local', sections: ['disks'] } },
      'Permission denied',
    );
    expect(JSON.parse(ledger.apply({ action: 'history' })).checkPriority).toBeUndefined();
    advance(300001);
    inspect(ledger, [inodes]);
    expect(recall(ledger).options[0].context.current).toBeUndefined();
    const mixed = subject();
    inspect(mixed, [bytes]);
    inspect(mixed, [inodes]);
    expect(recall(mixed).options[0].context.current).toBeUndefined();
    const off = subject(task + ' Sin usar la memoria de incidentes.');
    expect(off.needsCaseHistory()).toBe(false);
    expect(() => recall(off)).toThrow(/excluded/);
    expect(off.injection()).not.toContain('history.inquiry');
  });
});
