import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StratumConfigSchema } from '../config/schema.js';
import { IncidentLedger, presentEvidence, type Evidence } from './incident.js';
import { readSignals, timeline } from './incident-signals.js';

const config = StratumConfigSchema.parse({});
const at = '2026-03-05T12:06:01.000Z';
const origin = '0'.repeat(24);
const event = (seconds: number, message: string) => ({
  message,
  first: new Date(Date.now() - seconds * 1000).toISOString(),
});
const system = {
  resources: { memoryBytes: 1000, availableMemoryBytes: 50, cpuPercent: 10 },
  disks: [{ mount: '/', totalBytes: 1000, availableBytes: 600, inodes: 100, availableInodes: 0 }],
};
const exit = 'Out of memory: Killed process 511 (portal)';
const disk = 'ENOSPC: no space left on device';
const close = {
  action: 'close',
  text: 'Falta de memoria H1 y de inodos H3.',
  impact: 'Fallos de escritura y de proceso. Alcance desconocido.',
  verification: 'Sin nuevas terminaciones ni ENOSPC durante el siguiente ciclo.',
  prevention: 'Vigilar memoria e inodos.',
};
let cwd: string, ledger: IncidentLedger;
function start(request = 'En el servidor local investiga en paralelo y redacta el post mortem.') {
  ledger = new IncidentLedger(cwd, config);
  ledger.apply({ action: 'symptom', text: request }, request);
}
function report() {
  return readFileSync(join(cwd, ledger.path!), 'utf8');
}
function read(
  tool: string,
  data: Record<string, unknown>,
  input: Record<string, unknown> = {},
  target = 'local',
) {
  return ledger.capture(
    { name: tool, id: 'r', input: { target, ...input } },
    JSON.stringify({ tool, target, ...data }),
  )!;
}
function assess(text: string, ids: string[], verdict = 'confirm', check = 'log_query') {
  return ledger.apply({
    action: 'assess',
    check,
    text,
    observations: ids.map((evidence) => ({ evidence, text: 'Dato observado' })),
    verdict,
    reason: verdict === 'defer' ? 'Pendiente de medir' : 'Datos concordantes',
  });
}
function review() {
  return JSON.parse(ledger.apply({ action: 'review' }));
}
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'stratum-incident-review-'));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('diagnóstico adaptativo de Docker', () => {
  it('conserva el identificador de evidencia sin presentar la huella de verificación como destino', () => {
    const data = {
      tool: 'container_inspect',
      operation: 'inspect',
      id: '76543210abcd',
      name: 'web',
      instance: 'a'.repeat(64),
    };
    const shown = JSON.parse(presentEvidence(JSON.stringify(data), 'E1'));
    expect(shown).toMatchObject({ name: 'web', id: data.id, evidenceId: 'E1' });
    expect(shown).not.toHaveProperty('instance');
  });
  const task = 'Investiga el contenedor Docker web en este equipo local y redacta el post mortem.';
  function docker(operation: string, data: Record<string, unknown>, context = 'desktop') {
    return read(
      'container_inspect',
      { engine: 'docker', context, operation, ...data },
      { name: 'web', operation },
    );
  }
  const inspect = () => docker('inspect', { state: 'running', health: 'unhealthy' });
  const logs = (message: string, context?: string) =>
    docker('logs', { entries: [{ ...event(3, message), level: 'error' }] }, context);
  it('no convierte una conjetura genérica anterior a las lecturas en causa reutilizable', () => {
    start(task);
    const text =
      'El contenedor está en estado reiniciándose o fallando (crash loop, OOM o error de aplicación)';
    ledger.apply({ action: 'hypothesis', text, check: 'container_inspect' });
    const state = docker('inspect', {
      name: 'web',
      state: 'running',
      health: 'unhealthy',
      instance: 'b'.repeat(64),
      probes: [{ exitCode: 1, end: event(2, '').first }],
    });
    const log = docker('logs', {
      name: 'web',
      entries: [{ ...event(3, 'Permission denied'), level: 'error' }],
    });
    const before = report();
    expect(() =>
      ledger.apply({
        action: 'assess',
        hypothesis: 'H1',
        verdict: 'confirm',
        observations: [
          { evidence: state, text: 'Salud degradada' },
          { evidence: log, text: 'Permiso denegado' },
        ],
        reason: 'El error indica falta de permisos.',
      }),
    ).toThrow(/mecanismo observado/);
    expect(report()).toBe(before);
    ledger.apply({
      action: 'defer',
      hypothesis: 'H1',
      text: 'Faltan datos para explicar reinicios.',
    });
    assess('Acceso denegado en la lectura', [state, log], 'confirm', 'container_inspect');
    ledger.apply({ ...close, text: 'El permiso de lectura falla en H2.' });
    expect(report()).toContain('"anchor":{"kind":"permission"');
  });
  it('pide solo la lectura complementaria y no toma una sonda fallida por causa', () => {
    start(task);
    const state = inspect();
    expect(ledger.nextStep()).toContain('operation=logs');
    const before = report();
    expect(() => assess('Falla la salud', [state], 'confirm', 'container_inspect')).toThrow(
      /health check alone/,
    );
    const generic = logs('ERROR request failed');
    expect(ledger.nextStep()).toContain('verdict="defer"');
    expect(() =>
      assess('El chequeo de salud es la causa', [state, generic], 'confirm', 'container_inspect'),
    ).toThrow(/symptoms only/);
    expect(report()).toBe(before);
    assess('Saturación de memoria', [state, generic], 'defer', 'container_inspect');
    expect(ledger.nextStep()).toContain('Finish now with inconclusive');
    ledger.apply({ ...close, action: 'inconclusive', text: 'Faltan datos de la aplicación.' });
    expect(ledger.state).toBe('inconclusive');
    expect(report()).not.toContain('stratum-health-v1');
  });
  it('actualiza la recomendación si las lecturas llegan en otro orden, sin mezclar contextos', () => {
    start(task);
    logs('ERROR unable to open input: Permission denied', 'other');
    expect(ledger.nextStep()).toContain('operation=inspect');
    const state = inspect();
    expect(ledger.nextStep()).toContain('operation=logs');
    const fault = logs('ERROR writer: No space left on device');
    expect(ledger.nextStep()).toContain('ENOSPC');
    expect(ledger.nextStep()).not.toContain('writer');
    expect(() =>
      assess('El contenedor está detenido', [state, fault], 'confirm', 'container_inspect'),
    ).toThrow(/running but unhealthy/);
    assess('Escritura fallida por ENOSPC', [fault], 'confirm', 'container_inspect');
    assess('Presión de CPU', [state], 'defer', 'container_inspect');
    expect(() => ledger.apply({ ...close, text: 'ENOSPC H1' })).toThrow(/observe/);
    ledger.apply({
      action: 'observe',
      hypothesis: 'H1',
      evidence: state,
      text: 'Proceso activo y salud degradada.',
    });
    ledger.apply({ ...close, text: 'ENOSPC H1. Se descarta que el contenedor está detenido.' });
    expect(ledger.state).toBe('closed');
  });
  it('no convierte las repeticiones del registro en peticiones o clientes afectados', () => {
    start(task);
    const state = inspect();
    const fault = docker('logs', {
      entries: [{ ...event(3, 'request failed: Permission denied'), level: 'error', count: 10 }],
    });
    const ids = [state, fault];
    expect(() =>
      assess('EACCES. Todas las peticiones fallan', ids, 'confirm', 'container_inspect'),
    ).toThrow(/log entries/);
    assess('Acceso denegado EACCES', ids, 'confirm', 'container_inspect');
    assess('Presión de CPU', [state], 'defer', 'container_inspect');
    const before = report();
    for (const impact of [
      'Medido: 10 peticiones fallan',
      '10 usuarios afectados',
      'All requests failed',
    ])
      expect(() => ledger.apply({ ...close, text: 'EACCES H1', impact })).toThrow(/log entries/);
    for (const text of [
      'H1 el proceso no puede abrir /work/input (EACCES), lo que genera 6 solicitudes fallidas',
      'H1 no puede abrir el archivo y fallan 10 peticiones',
      'H1 corresponde a 10 errores en las peticiones',
      'H1 led to 10 failed requests',
      'H1 sin acceso al archivo afecta a todos los usuarios',
    ])
      expect(() => ledger.apply({ ...close, text })).toThrow(/log entries/);
    expect(report()).toBe(before);
    ledger.apply({
      ...close,
      text: 'EACCES H1',
      impact:
        'Medido: 10 entradas de error. Reportado: 10 usuarios afectados. Se desconoce si fallan todas las peticiones.',
    });
    expect(ledger.state).toBe('closed');
  });
  it('admite una cifra de peticiones explícita en el mensaje de la aplicación', () => {
    start(task);
    const state = inspect();
    const log = logs('Permission denied. 17 requests failed');
    expect(() =>
      assess('Permission denied. 7 requests failed', [state, log], 'confirm', 'container_inspect'),
    ).toThrow(/log entries/);
    assess(
      'Permission denied. Log reports 17 requests failed',
      [state, log],
      'confirm',
      'container_inspect',
    );
    expect(report()).toContain('17 requests');
  });
  it('un error específico junto a uno genérico conserva su mecanismo', () => {
    start(task);
    const state = inspect();
    const fault = docker('logs', {
      entries: ['request failed', 'EROFS'].map((m) => ({ ...event(5, m), level: 'error' })),
    });
    expect(ledger.nextStep()).toContain('read-only filesystem');
    assess('EROFS', [state, fault], 'confirm', 'container_inspect');
    expect(report()).toContain('EROFS');
  });
  it('tras abrir una hipótesis indica cómo agrupar solo las evidencias pendientes', () => {
    start(task);
    expect(ledger.nextStep()).toContain('First batch');
    ledger.apply({ action: 'hypothesis', text: 'Fallo de acceso', check: 'container_inspect' });
    const state = inspect();
    const log = logs('EACCES');
    expect(ledger.nextStep()).toContain('hypothesis=H1, observations for E1 and E2');
    ledger.apply({
      action: 'observe',
      evidence: state,
      hypothesis: 'H1',
      text: 'Salud degradada.',
    });
    expect(ledger.nextStep()).toContain('observations for E2');
    ledger.apply({
      action: 'assess',
      hypothesis: 'H1',
      verdict: 'confirm',
      observations: [{ evidence: log, text: 'EACCES' }],
      reason: 'Acceso denegado.',
    });
    expect(ledger.nextStep()).toContain('competing explanation');
  });
  it('no interpreta la ausencia de logs ni el fallo de la sonda como causa', () => {
    start(task);
    const state = docker('inspect', {
      state: 'running',
      health: 'unhealthy',
      probes: [{ end: at, exitCode: 1 }],
    });
    const log = docker('logs', { entries: [] });
    expect(ledger.nextStep()).toContain('No application errors');
    expect(() => assess('Falla el servicio', [state, log], 'confirm', 'container_inspect')).toThrow(
      /symptoms only/,
    );
    assess('Fallo de aplicación', [state, log], 'defer', 'container_inspect');
    expect(report()).toContain('sonda de salud fallida');
  });
  it('no anima a repetir una lectura que ha fallado', () => {
    start(task);
    inspect();
    ledger.failed(
      { name: 'container_inspect', id: 'r', input: { operation: 'logs', name: 'web' } },
      'permission denied',
    );
    expect(ledger.nextStep()).toContain('Do not retry');
  });
});

describe('cronología de señales', () => {
  it('normaliza la zona, separa medición y evento, agrupa repeticiones y no mezcla equipos ni recursos', () => {
    const entries = [
      { first: '2026-03-05T13:05:29+01:00', last: '2026-03-05T12:06:00Z', count: 3, message: disk },
      { first: '2026-03-05T12:05:06Z', message: exit },
    ];
    const facts = readSignals({ tool: 'log_query', entries }, origin, undefined, at);
    const read: Evidence = {
      id: 'E1',
      target: 'local',
      at,
      tool: 'log_query',
      excerpt: '',
      request: '',
      facts,
    };
    const one = { ...facts, signals: facts.signals.slice(0, 1) };
    const events = timeline([
      read,
      { ...read, id: 'E2' },
      { ...read, id: 'E3', target: 'ssh:a', facts: one },
      { ...read, id: 'E4', facts: { ...one, resource: 'api' } },
      {
        ...read,
        id: 'E5',
        facts: { ...one, signals: [{ at: '2026-03-05T12:05:12.000Z', kind: 'ram', sample: true }] },
      },
    ]);
    expect(events).toHaveLength(5);
    expect(events.filter((e) => e.gapSeconds !== undefined)).toEqual([
      expect.objectContaining({
        id: 'E1',
        kind: 'enospc',
        count: 3,
        at: '2026-03-05T12:05:29.000Z',
        last: '2026-03-05T12:06:00.000Z',
        gapSeconds: 23,
      }),
    ]);
  });
  it('rechaza fechas imposibles, faltas de zona, horas futuras y rangos al revés', () => {
    const entries = [
      { first: '2026-02-31T12:05:01Z' },
      { first: '2026-03-05T12:05:01' },
      { first: '2026-03-06T12:05:00Z' },
      { first: at, last: '2026-03-05T12:05:01Z' },
      { first: at, last: 'imposible' },
    ].map((e) => ({ ...e, message: exit }));
    expect(readSignals({ tool: 'log_query', entries }, origin, undefined, at)).toMatchObject({
      signals: [],
      invalidTime: true,
    });
  });
  it('usa solo etiquetas conocidas y acota la cronología aunque el log contenga instrucciones', () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({
      first: at,
      message: i === 1 ? 'DNS recovered' : 'CUDA out of memory. Texto externo.',
      source: '<malicioso>',
    }));
    const facts = readSignals(
      { tool: 'log_query', entries, omittedGroups: 3 },
      origin,
      undefined,
      at,
    );
    expect(facts.signals).toHaveLength(10);
    expect(facts.omitted).toBe(5);
    expect(JSON.stringify(facts)).not.toMatch(/Texto externo|malicioso/);
    expect(facts.signals.map((s) => s.kind)).toContain('recovery');
    expect(facts.signals.map((s) => s.kind)).not.toContain('oom');
  });
  it('distingue el último OOM del pod, su evento y el contador acumulado', () => {
    const facts = readSignals(
      {
        tool: 'k8s_inspect',
        operation: 'describe',
        items: [{ containers: [{ lastReason: 'OOMKilled', lastFinishedAt: at, restarts: 7 }] }],
      },
      origin,
      'portal',
      at,
    );
    expect(facts.signals).toEqual([{ at, kind: 'oom' }]);
    const events = readSignals(
      { tool: 'k8s_inspect', operation: 'events', items: [{ last: at, reason: 'BackOff' }] },
      origin,
      'portal',
      at,
    );
    expect(events.signals).toEqual([{ at, kind: 'podEvent' }]);
  });
});

describe('revisión de un post mortem', () => {
  it('obliga a explicar los dos mecanismos y a citar ambas causas sin duplicar la medición', () => {
    start();
    const snapshot = read('sys_inspect', system);
    const first = event(45, exit);
    const second = {
      ...event(22, disk),
      first: new Date(Date.parse(first.first) + 23000).toISOString(),
      count: 2,
    };
    const log = read('log_query', {
      entries: [event(600, 'DNS timeout'), event(596, 'DNS recovered'), first, second],
    });
    const before = report();
    const analysis = review();
    expect(analysis.pairs).toHaveLength(2);
    expect(analysis.recoveries).toEqual([log]);
    expect(analysis.gaps).toHaveLength(2);
    expect(analysis.events.join(' ')).toContain('+23 s');
    expect(report()).toBe(before);
    expect(() => ledger.apply({ action: 'review', text: 'Escritura' })).toThrow(/only/);
    assess('Falta de memoria y terminación OOM', [snapshot, log]);
    assess('Origen en una tarea nocturna', [], 'defer');
    const pending = report();
    expect(() => ledger.apply({ ...close, text: 'Terminación por OOM (H1).' })).toThrow(/ENOSPC/);
    expect(report()).toBe(pending);
    expect(ledger.active).toBe(true);
    assess('Inodos agotados en la raíz', [snapshot, log]);
    expect(review()).toMatchObject({
      confirmed: ['H1', 'H3'],
      alternatives: ['H2'],
      gaps: [],
      linked: 2,
    });
    for (const [text, reason] of [
      ['H1 y H3. Seis lecturas de inodos indican agotamiento.', /una medición/],
      ['H1 y H3. 4 muestras de RAM.', /una medición/],
      ['Fallo en H1 y H77.', /H77/],
      ['Fallo en H1.', /Falta H3/],
      ['H1 y H3. Hemos reiniciado el host.', /lecturas/],
      ['H1 y H3. Dos fallos confirmados e independientes.', /relación sin verificar/],
      ['H1 y H3. Dos fallos de arranque independientes.', /relación sin verificar/],
      ['H1 y H3 son causas independientes.', /relación sin verificar/],
      ['H1 y H3. El primero causó el segundo.', /relación sin verificar/],
      ['H1 and H3 are independent failures.', /relación sin verificar/],
    ] as const)
      expect(() => ledger.apply({ ...close, text })).toThrow(reason);
    for (const verification of [
      'Medición pasiva posterior: crear un fichero de prueba',
      'Hacer una prueba de escritura',
      'Reiniciar el portal',
      'Create a test file and observe usage',
    ])
      expect(() => ledger.apply({ ...close, verification })).toThrow(/passive verification/);
    ledger.apply({
      ...close,
      text: 'H1 y H3. Se desconoce si son fallos independientes.',
      verification:
        'Comprobar que la cola vuelve a crear trabajos sin ENOSPC en el siguiente ciclo.',
    });
    expect(ledger.state).toBe('closed');
    expect(report()).toContain('## Revisión automática');
    expect(report()).toContain('## Cronología de señales');
    expect(report().match(/\+23 s\b/g)).toHaveLength(1);
    expect(report()).toContain('2 lecturas distintas vinculadas');
    expect(report().match(/Salida observada \(extracto\)/g)).toHaveLength(2);
    expect(report().match(/\[E1\]\(#e1\)/g)).toHaveLength(2);
  });
  it('distingue una alerta de agotamiento de un aviso de recuperación de capacidad', () => {
    start();
    const snapshot = read('sys_inspect', system);
    const log = read('log_query', { entries: [event(38, exit)] });
    assess('Falta de memoria y terminación OOM', [snapshot, log]);
    assess('Origen en una tarea nocturna', [], 'defer');
    const outcome = { ...close, text: 'Terminación por falta de memoria (H1).' };
    const before = report();
    for (const prevention of [
      'Añadir alerta al superar el 20 % de RAM libre y vigilar el RSS.',
      'Avisar si los inodos libres superan el 10 %.',
      'Alerta por encima del 20 % de RAM libre.',
      'Alert if free memory > 20%.',
    ])
      expect(() => ledger.apply({ ...outcome, prevention })).toThrow(/capacidad libre/);
    expect(report()).toBe(before);
    ledger.apply({
      ...outcome,
      prevention:
        'Alertar si cae la RAM libre y el uso supera el 90 %. Avisar de la recuperación si la RAM libre supera el 20 %.',
    });
    expect(ledger.state).toBe('closed');
  });
  it('aplazar el estado de un servicio inaccesible no cubre el mecanismo visto en los logs', () => {
    start();
    const snapshot = read('sys_inspect', system);
    const log = read('log_query', { entries: [event(38, exit), event(15, disk)] });
    assess('Inodos agotados en la raíz', [snapshot, log]);
    assess('La memoria degrada el servicio y la cola', [snapshot, log], 'defer', 'service_status');
    expect(review().gaps).toEqual([expect.stringContaining('check=log_query')]);
    expect(() => ledger.apply({ ...close, text: 'H1, fallo de inodos.' })).toThrow(
      /check=log_query/,
    );
    assess('Terminación registrada por falta de memoria', [snapshot, log]);
    ledger.apply({ ...close, text: 'H1, fallo de inodos. H3, terminación por falta de memoria.' });
    expect(ledger.state).toBe('closed');
  });
  it('separa la terminación medida del origen no verificado sin elegir el veredicto del agente', () => {
    start('En el equipo local investiga el pod web en namespace ops. Redacta el post mortem.');
    const meta = { engine: 'kubernetes', operation: 'describe', context: 'lab', namespace: 'ops' };
    const params = { operation: 'describe', namespace: 'ops', name: 'web' };
    read('k8s_inspect', { ...meta, items: [{ containers: [{ restarts: 7 }] }] }, params);
    expect(ledger.nextStep()).not.toContain('OOMKilled');
    const status = read(
      'k8s_inspect',
      {
        ...meta,
        items: [{ containers: [{ restarts: 7, lastReason: 'OOMKilled', lastFinishedAt: at }] }],
      },
      params,
    );
    assess('Presión de memoria en el nodo', [status], 'defer', 'k8s_inspect');
    expect(ledger.nextStep()).toContain(status + ' records lastReason=OOMKilled');
    expect(review().confirmed).toEqual([]);
    assess('Última terminación por falta de memoria', [status], 'confirm', 'k8s_inspect');
    expect(ledger.nextStep()).not.toContain('OOMKilled');
    expect(review().confirmed).toEqual(['H2']);
  });
  it('no exige repetir ENOSPC cuando es el motivo del veredicto el que distingue los inodos', () => {
    start();
    const snapshot = read('sys_inspect', system);
    const log = read('log_query', { entries: [event(38, exit), event(15, disk)] });
    assess('Terminación registrada por falta de memoria', [snapshot, log]);
    ledger.apply({
      action: 'assess',
      text: 'Fallo de creación de trabajos por ENOSPC',
      check: 'log_query',
      observations: [
        { evidence: snapshot, text: 'Cero inodos disponibles' },
        { evidence: log, text: 'La cola registra ENOSPC' },
      ],
      verdict: 'confirm',
      reason: 'Los inodos agotados explican el fallo pese a quedar bytes disponibles.',
    });
    expect(review()).toMatchObject({ confirmed: ['H1', 'H2'], gaps: [] });
  });
  it('contrasta la distancia entre el error del contenedor y su salida sin confundir la recuperación', () => {
    start('En el equipo local investiga el contenedor Docker api. Redacta el post mortem.');
    const meta = { engine: 'docker', context: 'lab', name: 'api' };
    const inspect = read(
      'container_inspect',
      { ...meta, operation: 'inspect', finishedAt: '2026-03-05T12:06:01.007Z' },
      { operation: 'inspect', name: 'api' },
    );
    const logs = read(
      'container_inspect',
      {
        ...meta,
        operation: 'logs',
        entries: [
          { first: '2026-03-05T12:06:00.998Z', message: 'DNS recovered' },
          { first: at, message: 'FATAL read-only file system' },
        ],
      },
      { operation: 'logs', name: 'api' },
    );
    const attempt = (ms: number) =>
      assess(
        'Fallo de escritura ' + ms + ' ms antes de la terminación',
        [inspect, logs],
        'confirm',
        'container_inspect',
      );
    expect(() => attempt(2)).toThrow(/interval between/);
    expect(review().confirmed).toEqual([]);
    attempt(7);
    expect(review().confirmed).toEqual(['H1']);
    expect(report()).toContain('+0.007 s');
  });
  it('admite otro par de lecturas citado si también coincide en el tiempo', () => {
    start();
    const first = read('sys_inspect', system);
    const early = read('log_query', { entries: [event(38, exit), event(15, disk)] });
    const later = read('sys_inspect', system);
    const second = read('log_query', { entries: [event(25, exit), event(2, disk)] });
    assess('Falta de memoria y terminación OOM', [first, early]);
    assess('Origen en una tarea nocturna', [], 'defer');
    assess('Inodos agotados en la raíz', [later, second]);
    expect(review()).toMatchObject({ gaps: [], linked: 4 });
    ledger.apply(close);
    expect(ledger.state).toBe('closed');
  });
  it('no fuerza una explicación cuando las fuentes son remotas distintas o la ventana no coincide', () => {
    start('Investiga en ssh:one y ssh:two. Redacta el post mortem.');
    read('sys_inspect', system, {}, 'ssh:one');
    read('log_query', { entries: [event(20, disk), event(40, exit)] }, {}, 'ssh:two');
    read('log_query', { entries: [event(480, disk), event(520, exit)] }, {}, 'ssh:one');
    expect(review()).toMatchObject({ pairs: [], gaps: [] });
    ledger.apply({
      ...close,
      action: 'inconclusive',
      text: 'Los datos no cubren la misma ventana temporal.',
    });
    expect(ledger.state).toBe('inconclusive');
  });
  it('contrasta la salida fallida con el log sin exigir otras lecturas ni duplicar el veredicto', () => {
    start('En local investiga el contenedor Docker api. Redacta el post mortem.');
    const data = { engine: 'docker', context: 'lab', name: 'api' };
    const logs = read(
      'container_inspect',
      {
        ...data,
        operation: 'logs',
        entries: [event(12, disk)],
      },
      { operation: 'logs', name: 'api' },
    );
    const inspect = (code: number, context = 'lab', name = 'api') =>
      read(
        'container_inspect',
        {
          ...data,
          name,
          context,
          operation: 'inspect',
          state: 'exited',
          exitCode: code,
        },
        { operation: 'inspect', name },
      );
    inspect(0);
    inspect(1, 'otro');
    inspect(1, 'lab', 'web');
    assess('Escritura fallida por ENOSPC', [logs], 'confirm', 'container_inspect');
    assess('Origen del agotamiento', [], 'defer', 'container_inspect');
    expect(review().gaps).toEqual([]);
    const failed = inspect(1);
    inspect(1);
    expect(review().gaps).toEqual([expect.stringContaining(`hypothesis=H1, evidence=${failed}`)]);
    const conclusion = { ...close, text: 'H1, escritura rechazada.' };
    expect(() => ledger.apply(conclusion)).toThrow(/Usa observe/);
    ledger.apply({
      action: 'observe',
      hypothesis: 'H1',
      evidence: failed,
      text: 'Salida 1. No identifica la causa.',
    });
    expect(review().gaps).toEqual([]);
    ledger.apply(conclusion);
    expect(ledger.state).toBe('closed');
  });
  it('guía el contraste por hora, sin incluir mensajes del registro ni adivinar cuando las horas coinciden', () => {
    const unit = { service: 'api.service' };
    const run = (age: number) => {
      start('En el servidor local investiga api.service y redacta el post mortem.');
      read('service_status', { ...unit, state: 'failed', manager: 'systemd' }, unit);
      const time = Date.now();
      read(
        'log_query',
        {
          ...unit,
          source: 'system',
          entries: [
            {
              message: 'Permission denied at private-name',
              first: new Date(time - 2000).toISOString(),
            },
            { message: 'No such file or directory', first: new Date(time - age).toISOString() },
          ],
        },
        unit,
      );
      return ledger.nextStep();
    };
    const recent = run(5000);
    expect(recent).toContain('Access denied');
    expect(recent).toContain('E1, E2');
    expect(recent).not.toContain('private-name');
    expect(run(2000)).not.toContain('latest specific error');
  });
  it.each(['api-0', 'api'])(
    'distingue el nombre del pod de su contenedor %s sin presuponer nombres diferentes',
    (container) => {
      start('Investiga el pod api-0 en este equipo local y redacta el post mortem.');
      const name = 'api-0';
      const state = read(
        'k8s_inspect',
        {
          engine: 'kubernetes',
          name,
          operation: 'describe',
          context: 'lab',
          namespace: 'ops',
          items: [
            {
              name,
              uid: 'uid',
              phase: 'Running',
              declared: 1,
              names: [container],
              omittedContainers: 0,
              containers: [{ name: container, state: 'running', restarts: 0, ready: false }],
              conditions: [{ type: 'Ready', status: 'False' }],
            },
          ],
        },
        { name, operation: 'describe', namespace: 'ops' },
      );
      const wrong = () =>
        assess('El contenedor api-0 no está listo', [state], 'defer', 'k8s_inspect');
      if (container === name) expect(wrong).not.toThrow();
      else {
        expect(wrong).toThrow(/pertenece al pod/);
        expect(() =>
          assess('El pod api-0 no está listo', [state], 'defer', 'k8s_inspect'),
        ).not.toThrow();
      }
      expect(() => assess('Presión de memoria del pod', [state], 'refute', 'k8s_inspect')).toThrow(
        /no mide el consumo/,
      );
    },
  );
  it('un error genérico del mismo registro no acredita otro defecto de software', () => {
    start('Investiga el pod api-0 en este equipo local y redacta el post mortem.');
    const data = {
      engine: 'kubernetes',
      name: 'api-0',
      operation: 'logs',
      context: 'dev',
      namespace: 'ops',
      entries: [
        event(2, 'cat: data: Permission denied'),
        { ...event(2, 'ERROR application unavailable'), level: 'error' },
      ],
    };
    const input = { operation: 'logs', name: 'api-0', namespace: 'ops' };
    const log = read('k8s_inspect', data, input);
    assess('Faltan permisos de lectura', [log], 'confirm', 'k8s_inspect');
    expect(() =>
      assess('Hay un fallo en la lógica de la aplicación', [log], 'confirm', 'k8s_inspect'),
    ).toThrow(/defecto de software/);
    assess('Fallo en la lógica de la aplicación', [log], 'defer', 'k8s_inspect');
    expect(review().alternatives).toEqual(['H2']);
  });
  it('vincula el estado fallido y el error del journal a la misma causa de la unidad', () => {
    start('En el servidor local investiga api.service y redacta el post mortem.');
    const unit = { service: 'api.service' };
    const state = read('service_status', { ...unit, state: 'failed', manager: 'systemd' }, unit);
    read(
      'service_status',
      { service: 'otra.service', state: 'failed', manager: 'systemd' },
      { service: 'otra.service' },
    );
    const journal = read(
      'log_query',
      { ...unit, source: 'system', entries: [event(2, 'cat: data: Permission denied')] },
      unit,
    );
    assess('Faltan permisos de lectura', [journal]);
    assess('Falta medir la CPU', [state], 'defer', 'service_status');
    expect(review().gaps).toEqual([expect.stringContaining('hypothesis=H1, evidence=' + state)]);
    ledger.apply({
      action: 'observe',
      hypothesis: 'H1',
      evidence: state,
      text: 'La unidad ha fallado.',
    });
    expect(review().gaps).toEqual([]);
  });
  it('contrasta la disponibilidad con los eventos y los registros actuales, sin atribuirles un fallo anterior', () => {
    start('Investiga el pod api-0 en este equipo local y redacta el post mortem.');
    const name = 'api-0';
    const pod = (operation: string, extra: Record<string, unknown>) =>
      read(
        'k8s_inspect',
        { engine: 'kubernetes', context: 'dev', namespace: 'ops', name, operation, ...extra },
        { name, operation, namespace: 'ops' },
      );
    const state = pod('describe', {
      items: [{ name, conditions: [{ type: 'Ready', status: 'False' }] }],
    });
    const events = pod('events', { items: [{ object: name, reason: 'Unhealthy', last: at }] });
    const logs = pod('logs', {
      previous: false,
      entries: [event(3, 'cat: data: Permission denied')],
    });
    pod('logs', { previous: true, entries: [event(6, 'cat: other: No such file or directory')] });
    assess('Permiso denegado en la lectura actual', [logs], 'confirm', 'k8s_inspect');
    expect(review().gaps).toEqual([
      expect.stringContaining('evidence=' + state),
      expect.stringContaining('evidence=' + events),
    ]);
  });
  it('solo pide eventos y logs previos con fallos observados en el mismo pod', () => {
    start(
      'Investiga el pod Kubernetes datos-0 en el namespace ops del contexto actual local. Redacta el post mortem.',
    );
    const name = 'datos-0';
    const pod = (operation: string, extra: Record<string, unknown>, namespace = 'ops') =>
      read(
        'k8s_inspect',
        { engine: 'kubernetes', context: 'lab', name, namespace, operation, ...extra },
        { operation, name, namespace },
      );
    const state = pod('describe', { items: [{ name, containers: [{ lastReason: 'OOMKilled' }] }] });
    const failure = {
      entries: [event(9, 'ERROR: allocation failed')].map((e) => ({ ...e, level: 'error' })),
    };
    pod('logs', { ...failure, previous: false });
    pod('events', { items: [{ object: 'otro', reason: 'BackOff' }] });
    pod('events', { items: [{ object: name, reason: 'BackOff' }] }, 'otro');
    pod('logs', { previous: true, entries: [event(5, 'recovered')] });
    assess('Última terminación por falta de memoria', [state], 'confirm', 'k8s_inspect');
    expect(review().gaps).toEqual([]);
    const events = pod('events', { items: [{ object: name, reason: 'BackOff' }] });
    const logs = pod('logs', { ...failure, previous: true });
    expect(review().gaps).toEqual([
      expect.stringContaining(`evidence=${events}`),
      expect.stringContaining(`evidence=${logs}`),
    ]);
    for (const evidence of [events, logs])
      ledger.apply({
        action: 'observe',
        hypothesis: 'H1',
        evidence,
        text: 'Contexto del último reinicio.',
      });
    expect(review().gaps).toEqual([]);
  });
  it('separa la terminación medida del posible consumidor aun con un solo par de señales', () => {
    start();
    const sample = read('sys_inspect', system);
    const log = read('log_query', { entries: [event(10, exit)] });
    expect(ledger.injection()).toContain(
      `terminación por falta de memoria» separately with both ${sample} and ${log}`,
    );
    ledger.apply({
      ...close,
      action: 'inconclusive',
      text: 'No se ha podido determinar la causa del síntoma.',
    });
    expect(ledger.state).toBe('inconclusive');
  });
  it('permite aplazar una causa incierta y prohíbe mezclar dos cargas bajo una sola hipótesis', () => {
    start(
      'En el equipo local investiga los contenedores Docker uno y dos. Redacta el post mortem.',
    );
    const log = (name: string) =>
      read(
        'container_inspect',
        { engine: 'docker', context: 'lab', operation: 'logs', name, entries: [event(12, disk)] },
        { operation: 'logs', name },
      );
    const a = log('uno'),
      b = log('dos');
    expect(() => assess('Fallo común', [a, b], 'confirm', 'container_inspect')).toThrow(
      /different workloads/,
    );
    expect(review().confirmed).toEqual([]);
    assess('Error ENOSPC en uno', [a], 'confirm', 'container_inspect');
    assess('Causa común', [], 'defer', 'container_inspect');
    expect(() => ledger.apply({ ...close, text: 'H1, fallo en uno.' })).toThrow(/contrastar dos/);
    assess('Señal ENOSPC en dos', [b], 'defer', 'container_inspect');
    ledger.apply({
      ...close,
      text: 'H1 explica el error de uno. No se ha establecido la causa del segundo.',
    });
    expect(report()).toContain('Sin verificar');
  });
  it('las lecturas de triaje aún sin asociar caducan al reanudar, sin reciclar sus identificadores', () => {
    start();
    const status = ledger.apply({ action: 'status' });
    const evidence = read('sys_inspect', system);
    const receipt = ledger.triageReceipt([evidence], 'completed');
    const resumed = new IncidentLedger(cwd, config, [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'd', type: 'function', function: { name: 'diagnosis', arguments: '{}' } },
        ],
      },
      { role: 'tool', name: 'diagnosis', content: status, tool_call_id: 'd' },
      { role: 'tool', name: 'delegate_task', content: receipt, tool_call_id: 's' },
    ]);
    ledger = resumed;
    expect(() => assess('Reutilizar lectura', [evidence], 'confirm', 'sys_inspect')).toThrow(
      /successful read/,
    );
    expect(read('sys_inspect', system)).toBe('E2');
  });
});
