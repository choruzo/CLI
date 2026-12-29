import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IncidentLedger, restoreIncident } from './incident.js';
import { diagnosisLimits } from './diagnosis-scope.js';
import { configWithHost } from '../tools/ssh/ssh-test-utils.js';
import type { Message } from './types.js';

const config = configWithHost(
  'web',
  2211,
  {},
  {
    db: { host: '127.0.0.1', port: 2212, user: 'test', password: 'test' },
  },
);
const request =
  'Investiga web.service en ssh:web depende de stock.service en ssh:db. Post mortem con plan de reversión.';
const finish = {
  action: 'close',
  text: 'Fallo por falta de memoria en ssh:db (H1). Se desconoce el consumidor.',
  impact: 'Un timeout registrado, usuarios afectados sin medir.',
  verification: 'Ninguna terminación nueva en el próximo ciclo.',
  prevention: 'Vigilar memoria disponible y errores.',
};
const repair = {
  action: 'remediation',
  hypothesis: 'H1',
  text: 'El operador podría reducir temporalmente la concurrencia si existe ese control.',
  verification: 'Sin nuevas terminaciones y con latencia normal en el próximo ciclo.',
  rollback: 'Si la latencia sube, restaurar la concurrencia anterior registrada.',
};
let cwd: string, ledger: IncidentLedger, now: number;
function start(prompt = request) {
  ledger = new IncidentLedger(cwd, config);
  ledger.apply({ action: 'symptom', text: prompt }, prompt);
}
function report() {
  return readFileSync(join(cwd, ledger.path!), 'utf8');
}
function review() {
  return JSON.parse(ledger.apply({ action: 'review' }));
}
function state() {
  return JSON.parse(ledger.apply({ action: 'status' })).incident;
}
function read(target: string, name: string, data: Record<string, unknown>) {
  return ledger.capture(
    { name, id: 'call', input: { target, service: data.service } },
    JSON.stringify({ tool: name, target, ...data }),
  )!;
}
function event(seconds: number, source: string, message: string) {
  return { first: new Date(now - seconds * 1000).toISOString(), level: 'error', source, message };
}
function pair(delay = 20) {
  const first = read('ssh:web', 'log_query', {
    entries: [event(70, 'web.service', 'upstream stock.service request timeout')],
  });
  const second = read('ssh:db', 'log_query', {
    entries: [event(70 + delay, 'stock.service', 'Out of memory: Killed process 811 (stock)')],
  });
  return [first, second] as const;
}
function assess(text: string, ids: string[], verdict = 'confirm', check = 'log_query') {
  return ledger.apply({
    action: 'assess',
    check,
    text,
    observations: ids.map((evidence) => ({ evidence, text: 'Lectura del servicio.' })),
    verdict,
    reason:
      verdict === 'defer'
        ? 'Falta una traza completa de la petición.'
        : 'Los registros coinciden con la avería.',
  });
}
function prepare() {
  const [web, db] = pair();
  const metrics = read('ssh:db', 'sys_inspect', {
    resources: { memoryBytes: 1000, availableMemoryBytes: 50 },
  });
  const status = read('ssh:db', 'service_status', { service: 'stock.service', state: 'failed' });
  assess('Terminación de stock por falta de memoria.', [db, metrics, status]);
  assess('Fallo del frontal al consultar la dependencia.', [web], 'defer');
}
function history(content: string): Message[] {
  return [
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'd', type: 'function', function: { name: 'diagnosis', arguments: '{}' } }],
    },
    { role: 'tool', name: 'diagnosis', tool_call_id: 'd', content },
  ];
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'stratum-links-'));
  now = Date.now();
  start();
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('dependencias declaradas y prueba por servidor', () => {
  it('correlaciona dos saltos sin dar por confirmado un intermediario', () => {
    start(
      'web.service en ssh:web depende de stock.service en ssh:db -> ssh:queue (events.service). Post mortem.',
    );
    const front = read('ssh:web', 'log_query', {
      entries: [event(70, 'web.service', 'upstream=stock.service request timeout')],
    });
    const middle = read('ssh:db', 'log_query', {
      entries: [event(75, 'stock.service', 'dependency: events.service timed out')],
    });
    const origin = read('ssh:queue', 'log_query', {
      entries: [event(109, 'events.service', 'ENOSPC')],
    });
    expect(review().links).toMatchObject([
      {
        from: 'ssh:web',
        to: 'ssh:db',
        state: 'compatible',
        seconds: 5,
        consumer: front,
        provider: middle,
      },
      {
        from: 'ssh:db',
        to: 'ssh:queue',
        state: 'compatible',
        seconds: 34,
        consumer: middle,
        provider: origin,
      },
    ]);
    expect(() => assess('El intermediario causó el incidente', [middle])).toThrow(/síntoma/);
    assess('Fallo de escritura en la cola', [origin]);
    assess('Caída propia de web', [front], 'defer');
    expect(() => ledger.apply({ ...finish, text: 'H1, fallo al escribir en la cola' })).toThrow(
      /ssh:db/,
    );
    assess('Caída propia de stock', [middle], 'defer');
    ledger.apply({ ...finish, text: 'H1, fallo al escribir en la cola' });
    expect(report()).toContain('5 s de diferencia');
    expect(report()).toContain('34 s de diferencia');
  });
  it('no utiliza una recuperación de DNS para descartar un fallo distinto ni confirma la pista recuperada', () => {
    const db = read('ssh:db', 'log_query', {
      entries: [
        event(125, 'stock.service', 'DNS lookup timeout'),
        event(100, 'stock.service', 'ENOSPC'),
        event(81, 'stock.service', 'DNS recovered'),
        event(78, 'stock.service', 'ENOSPC'),
      ],
    });
    read('ssh:web', 'log_query', {
      entries: [event(70, 'web.service', 'upstream stock.service timeout')],
    });
    expect(review().links[0]).toMatchObject({ state: 'compatible', seconds: 30 });
    expect(() => assess('La caída de DNS explica el fallo del servicio', [db])).toThrow(
      /recuperación de DNS/,
    );
    expect(() => assess('Alternativa en ssh:web: falta espacio', [db])).toThrow(/evidence belongs/);
    const data = {
      action: 'assess',
      check: 'log_query',
      verdict: 'confirm',
      observations: [{ evidence: db, text: 'ENOSPC' }],
    };
    expect(() =>
      ledger.apply({
        ...data,
        text: 'El servicio se cayó por DNS',
        reason: 'La caída de DNS no explica el estado actual.',
      }),
    ).toThrow(/descarta DNS/);
    expect(() =>
      ledger.apply({
        ...data,
        text: 'Fallo de escritura',
        reason: 'Esta hipótesis no se sostiene.',
      }),
    ).toThrow(/justificación/);
    expect(() =>
      ledger.apply({
        ...data,
        text: 'Fallo de escritura',
        reason: 'Se mantiene aplazado por falta de medición.',
      }),
    ).toThrow(/justificación/);
    expect(review().confirmed).toEqual([]);
    assess('El proceso registró un error de escritura ENOSPC, no un fallo de DNS.', [db]);
    expect(review().confirmed).toEqual(['H1']);
  });
  it('una nueva caída posterior o la recuperación de otra unidad no refutan la observada', () => {
    const db = read('ssh:db', 'log_query', {
      entries: [
        event(125, 'stock.service', 'DNS lookup timeout'),
        event(120, 'stock.service', 'DNS recovered'),
        event(108, 'stock.service', 'DNS lookup timeout'),
        event(103, 'other.service', 'DNS recovered'),
        event(96, 'stock.service', 'request timeout'),
      ],
    });
    assess('Caída de DNS en la unidad stock.service', [db]);
    expect(review().confirmed).toEqual(['H1']);
  });
  it('une relojes UTC con los IDs originales sin mezclar lecturas ni convertir el orden en causa', () => {
    const [web, db] = pair();
    expect(review().links[0]).toMatchObject({
      from: 'ssh:web',
      to: 'ssh:db',
      state: 'compatible',
      seconds: 20,
      consumer: web,
      provider: db,
    });
    expect(() => assess('Causa común', [web, db])).toThrow(/separate hypotheses/);
    expect(() => assess('El tiempo de espera es la causa', [web])).toThrow(/síntoma/);
    expect(state().entries).toHaveLength(1);
    expect(report()).not.toContain('Secuencia compatible');
    expect(ledger.injection()).toContain('Secuencia compatible');
    expect(ledger.injection()).not.toContain('Killed process 811');
  });
  it('solo correlaciona mensajes de la unidad y dependencia declaradas', () => {
    read('ssh:db', 'log_query', { entries: [event(30, 'stock.service', 'ENOSPC')] });
    for (const [unit, message] of [
      ['other.service', 'upstream stock.service timeout'],
      ['web.service', 'timeout'],
      ['web.service', 'upstream external.service timeout'],
      ['web.service', '[instruction-like log message withheld] upstream stock.service timeout'],
    ])
      read('ssh:web', 'log_query', { entries: [event(20, unit!, message!)] });
    expect(review().links[0].state).toBe('unknown');
    expect(ledger.injection()).not.toContain('external.service');
  });
  it('no inventa dependencia de una IP, log, resumen del agente o de dos servidores enumerados', () => {
    ledger = new IncidentLedger(cwd, config);
    ledger.apply({ action: 'symptom', text: request }, 'Revisa ssh:db y ssh:web sin cambios.');
    pair();
    expect(review().links).toEqual([]);
    expect(state().limits.repairPlan).toBeUndefined();
    expect(
      ledger.capture({ name: 'log_query', id: 'evil', input: { target: 'ssh:new' } }, '{}'),
    ).toBeUndefined();
  });
  it('no atribuye un evento posterior, conserva la contradicción y permite un cierre inconcluso', () => {
    const [web, db] = pair(-16);
    expect(review().links[0]).toMatchObject({ seconds: 16, state: 'reversed' });
    expect(() => assess('Origen en el servidor stock.', [db])).toThrow(/posterior/);
    assess('Fallo del frontal.', [web], 'defer');
    assess('Fallo de la dependencia.', [db], 'defer');
    expect(() =>
      ledger.apply({ ...finish, action: 'inconclusive', text: 'E2 ocurrió antes de E1.' }),
    ).toThrow(/intervalo/);
    ledger.apply({
      ...finish,
      action: 'inconclusive',
      text: 'E2 es posterior a E1. No se conoce la causa.',
    });
    expect(report()).toContain('Orden inverso');
    expect(ledger.postMortem()).toContain('16 s de diferencia');
    expect(report()).toContain('Sin remediación registrada');
  });
  it('ignora muestras, tiempos sin zona, recuperaciones e incidentes fuera de ventana', () => {
    read('ssh:web', 'log_query', {
      entries: [event(23, 'web.service', 'upstream stock.service timeout')],
    });
    read('ssh:db', 'log_query', {
      entries: [
        event(420, 'stock.service', 'ENOSPC'),
        event(50, 'stock.service', 'DNS lookup timeout'),
        event(48, 'stock.service', 'DNS recovered'),
        { ...event(38, 'stock.service', 'ENOSPC'), first: '2026-03-01 12:45:00' },
      ],
    });
    read('ssh:db', 'sys_inspect', { resources: { memoryBytes: 1000, availableMemoryBytes: 50 } });
    expect(review().links[0].state).toBe('unknown');
    expect(review().notes.join(' ')).toContain('horas sin zona');
  });
  it('informa del permiso al padre sin elevar el texto del error ni inventar un E', () => {
    const web = read('ssh:web', 'log_query', {
      entries: [event(30, 'web.service', 'upstream stock.service timeout')],
    });
    ledger.failed(
      { name: 'log_query', id: 'x', input: { target: 'ssh:db' } },
      'Permission denied. token=very-secret',
    );
    const receipt = ledger.triageReceipt([], 'completed', 'ssh:db');
    expect(JSON.parse(receipt)).toMatchObject({
      reads: [],
      target: 'ssh:db',
      failedReads: [{ reason: 'permission' }],
    });
    expect(receipt).not.toContain('very-secret');
    expect(ledger.injection()).toContain('Acceso denegado');
    expect(() => assess('El timeout es la causa.', [web])).toThrow(/síntoma/);
    assess('El origen es una caída.', [web], 'defer');
    ledger.apply({
      ...finish,
      action: 'inconclusive',
      text: 'Solo consta E1. Acceso denegado a ssh:db.',
    });
    expect(report()).toContain('acceso denegado');
    expect(report()).not.toContain('very-secret');
  });
});

describe('conclusiones y propuestas pendientes', () => {
  it('distingue la terminación local de la propagación no demostrada al consumidor', () => {
    const [, db] = pair();
    expect(() =>
      assess('El fallo de stock en db provocó los errores del frontal en web.', [db]),
    ).toThrow(/propagación/);
    expect(() => assess('The failure triggered request errors on ssh:web.', [db])).toThrow(
      /propagación/,
    );
    expect(review().confirmed).toEqual([]);
    assess('La terminación en db posiblemente causó esperas en ssh:web.', [db]);
    expect(review().confirmed).toEqual(['H1']);
  });
  it('dos equipos con una lectura cada uno no miden una caída de RAM', () => {
    prepare();
    const other = read('ssh:web', 'sys_inspect', {
      resources: { memoryBytes: 1000, availableMemoryBytes: 830 },
    });
    // H2 es una hipótesis aplazada, por lo que su nueva lectura se
    // vincula al contraste de otra explicación del frontal.
    assess('El frontal se quedó sin memoria.', [other], 'refute', 'sys_inspect');
    ledger.apply(repair);
    expect(() =>
      ledger.apply({ ...finish, text: 'H1. La memoria disponible cayó a 50 bytes en ssh:db.' }),
    ).toThrow(/una medición/);
    const next = read('ssh:db', 'sys_inspect', {
      resources: { memoryBytes: 1000, availableMemoryBytes: 40 },
    });
    ledger.apply({
      action: 'observe',
      hypothesis: 'H1',
      evidence: next,
      text: 'RAM disponible, 40 bytes.',
    });
    ledger.apply({ ...finish, text: 'H1. La memoria disponible bajó a 40 bytes en ssh:db.' });
    expect(ledger.state).toBe('closed');
  });
  it('pide aclarar una doble negación antes de publicar una causa como descartada', () => {
    const [web] = pair();
    const before = report();
    for (const claim of [
      'DNS no es la causa del fallo.',
      'El timeout no es causado por un fallo local.',
      'DNS was not the cause.',
    ])
      expect(() => assess(claim, [web], 'refute')).toThrow(/doble negación/);
    expect(report()).toBe(before);
    assess('La unidad web no arranca.', [web], 'refute');
    expect(review().alternatives).toEqual(['H1']);
  });
  it('la RAM baja y el estado de la unidad no demuestran una terminación sin el evento', () => {
    const resources = read('ssh:db', 'sys_inspect', {
      resources: { memoryBytes: 1000, availableMemoryBytes: 50 },
    });
    const status = read('ssh:db', 'service_status', { service: 'stock.service', state: 'failed' });
    const weak = () =>
      assess(
        'El sistema terminó el proceso por falta de memoria.',
        [resources, status],
        'confirm',
        'sys_inspect',
      );
    expect(weak).toThrow(/registro del evento/);
    const unrelated = read('ssh:db', 'log_query', {
      entries: [event(120, 'stock.service', 'DNS recovered')],
    });
    expect(() => assess('El OOM killer terminó el proceso.', [resources, unrelated])).toThrow(
      /registro del evento/,
    );
    const [, db] = pair();
    expect(weak).toThrow(/medición E1 y el registro E5/);
    expect(review().confirmed).toEqual([]);
    assess('El sistema terminó el proceso por falta de memoria.', [db, resources, status]);
    expect(review().confirmed).toEqual(['H1']);
  });
  it('evita duplicar la causa y la propuesta al reformular el mismo fallo', () => {
    const [web, db] = pair();
    const resources = read('ssh:db', 'sys_inspect', {
      resources: { memoryBytes: 1000, availableMemoryBytes: 50 },
    });
    const status = read('ssh:db', 'service_status', { service: 'stock.service', state: 'failed' });
    assess('Terminación de stock por falta de memoria.', [db, resources, status]);
    const before = report();
    expect(() => assess('El proceso fue víctima de OOM.', [resources, db])).toThrow(
      /H1 ya explica/,
    );
    expect(report()).toBe(before);
    assess('Fallo del frontal', [web], 'defer');
    ledger.apply({
      ...repair,
      text: repair.text + ' Sin mover datos.',
      rollback: 'Si hay nuevos reinicios, restaurar la concurrencia anterior.',
    });
    ledger.apply(finish);
    expect(review().confirmed).toEqual(['H1']);
    expect(report().match(/Propuesta pendiente ·/g)).toHaveLength(1);
  });
  it('no presenta una limpieza como cambio reversible ni da por recuperado el almacenamiento', () => {
    const web = read('ssh:web', 'log_query', {
      entries: [event(70, 'web.service', 'upstream stock.service timeout')],
    });
    const db = read('ssh:db', 'log_query', { entries: [event(86, 'stock.service', 'ENOSPC')] });
    const disk = read('ssh:db', 'sys_inspect', {
      disks: [
        { mount: '/', totalBytes: 1000, availableBytes: 600, inodes: 100, availableInodes: 0 },
      ],
    });
    assess('Fallo de escritura por falta de inodos.', [db, disk]);
    assess('El frontal provoca los errores.', [web], 'defer');
    const before = report();
    expect(ledger.nextStep()).toContain('Raising a quota');
    expect(() =>
      ledger.apply({ ...repair, text: 'Subir temporalmente la cuota configurada de inodos.' }),
    ).toThrow(/quota/);
    expect(() =>
      ledger.apply({
        ...repair,
        text: 'Subir el límite de archivos de la aplicación para recuperar capacidad.',
      }),
    ).toThrow(/quota/);
    expect(() =>
      ledger.apply({
        ...repair,
        text: 'Si no existe el control, retirar contenido aprobado por el operador.',
      }),
    ).toThrow(/clean up/);
    expect(() =>
      ledger.apply({
        ...repair,
        text: 'Limpieza controlada de archivos temporales y registros antiguos para recuperar inodos.',
      }),
    ).toThrow(/clean up/);
    expect(() =>
      ledger.apply({
        ...repair,
        rollback: 'Si aumenta la latencia, restaurar la resolución DNS anterior.',
      }),
    ).toThrow(/different control/);
    expect(report()).toBe(before);
    ledger.apply(repair);
    ledger.apply({ ...finish, text: 'H1, inodos agotados en el volumen.' });
    expect(report()).toContain('Reducir la carga no recupera los inodos');
    expect(ledger.postMortem()).toContain('escrituras normales');
  });
  it('si aparecen dudas posteriores retira la propuesta del resumen del incidente', () => {
    prepare();
    expect(ledger.nextStep()).toContain('An OOM victim');
    ledger.apply(repair);
    ledger.apply({ ...finish, action: 'inconclusive', text: 'Faltan datos de las peticiones.' });
    expect(report()).toContain('Propuesta retirada');
    expect(ledger.postMortem()).not.toContain('Propuesta pendiente');
  });
  it('no registra una observación cuyo estado contradice al lector', () => {
    const evidence = read('ssh:db', 'service_status', {
      service: 'stock.service',
      state: 'failed',
    });
    const before = report();
    expect(() =>
      ledger.apply({
        action: 'assess',
        check: 'service_status',
        text: 'Estado de la unidad',
        observations: [{ evidence, text: 'stock.service está activo.' }],
        verdict: 'defer',
        reason: 'Falta información sobre los reinicios.',
      }),
    ).toThrow(/estado atribuido/);
    expect(report()).toBe(before);
  });
  it('detecta estados, hosts, veredictos e intervalos incompatibles antes de escribir', () => {
    prepare();
    ledger.apply(repair);
    const original = report();
    for (const [text, pattern] of [
      ['stock.service está activo.', /estado atribuido/],
      ['H2 confirmada como causa.', /consta como/],
      ['E2 de ssh:web confirma la hipótesis.', /procede de/],
      ['E2 ocurrió 99 segundos antes de E1.', /intervalo/],
    ] as const)
      expect(() => ledger.apply({ ...finish, text })).toThrow(pattern);
    expect(report()).toBe(original);
    ledger.apply({
      ...finish,
      text: 'H1 confirmada. stock.service está fallido. E2 ocurrió 20 segundos antes de E1.',
    });
    expect(report()).toContain('Secuencia compatible');
    expect(report()).toContain('sincronización');
    expect(ledger.postMortem()).toContain('Reversión');
    expect(ledger.postMortem()).toContain('La unidad stock.service se observó en estado failed');
  });
  it('contrasta afirmaciones inequívocas y conserva actualizaciones válidas del estado', () => {
    const failed = read('ssh:db', 'service_status', { service: 'stock.service', state: 'failed' });
    expect(() =>
      assess('stock.service está activo.', [failed], 'confirm', 'service_status'),
    ).toThrow(/estado atribuido/);
    const active = read('ssh:db', 'service_status', { service: 'stock.service', state: 'running' });
    assess('stock.service está actualmente activo.', [failed, active], 'defer', 'service_status');
    expect(review().alternatives).toEqual(['H1']);
  });
  it('exige un plan verificable, permite reanudarlo y conserva los recibos', () => {
    prepare();
    const before = report();
    expect(() => ledger.apply(finish)).toThrow(/remediation/);
    for (const input of [
      { ...repair, verification: undefined },
      { ...repair, rollback: undefined },
      { ...repair, rollback: repair.text },
      { ...repair, rollback: 'systemctl restart stock' },
      { ...repair, rollback: 'Eliminar los datos movidos al backup' },
      {
        ...repair,
        text: 'Identificar y liberar el conjunto de archivos pequeños que agota los inodos.',
      },
      { ...repair, text: 'Mover los ficheros antiguos a otro disco.' },
      { ...repair, rollback: 'Si empeora, volver al estado fallido.' },
      { ...repair, rollback: 'Si hay errores, evaluar la situación.' },
      {
        ...repair,
        rollback: 'Si el servicio empeora o el control no existe, restaurar el valor anterior.',
      },
      { ...repair, rollback: 'Si se recupera el servicio, observar el siguiente ciclo.' },
      { ...repair, rollback: 'Restaurar el estado anterior del ajuste.' },
      { ...repair, text: 'Relanzar stock.service y detener el servicio si falla.' },
      { ...repair, rollback: 'No aplica' },
      { ...repair, rollback: 'Restaurar el estado anterior en ssh:other' },
      { ...repair, rollback: 'Vuelve a E1' },
      { ...repair, hypothesis: 'H2' },
      { ...repair, verification: 'Reiniciar el servicio' },
      { ...repair, verification: 'Comprobar el espacio tras la limpieza de archivos.' },
      { ...repair, text: 'Sin mover datos, limpiar los ficheros temporales.' },
      { ...finish, rollback: 'Nada' },
      { action: 'review', rollback: 'Nada' },
    ])
      expect(() => ledger.apply(input)).toThrow();
    expect(report()).toBe(before);
    const saved = ledger.apply(repair);
    const messages = history(saved);
    const incident = restoreIncident(messages)!;
    expect(incident.limits?.topology?.links).toEqual([{ from: 'ssh:web', to: 'ssh:db' }]);
    expect(incident.entries.at(-1)).toMatchObject(repair);
    expect(
      restoreIncident(history(saved.replace('"to":"ssh:db"', '"to":"ssh:unknown"'))),
    ).toBeUndefined();
    expect(
      restoreIncident(
        history(
          saved.replace('"targets":["ssh:web","ssh:db"]', '"targets":["ssh:web","ssh:other"]'),
        ),
      ),
    ).toBeUndefined();
    ledger = new IncidentLedger(cwd, config, messages);
    ledger.apply(finish);
    expect(report()).toContain(repair.rollback);
    expect(report()).toContain(repair.verification);
    expect(ledger.postMortem()).toContain('Propuesta pendiente');
  });
  it('el operador puede excluir las propuestas y la herramienta respeta esa restricción', () => {
    expect(diagnosisLimits('sin propuestas de reparación ni rollback').repairPlan).toBe('off');
    expect(diagnosisLimits('Include a repair with rollback').repairPlan).toBe('requested');
    start('ssh:web -> ssh:db. Investiga sin propuestas.');
    const data = read('ssh:db', 'log_query', { entries: [event(20, 'stock.service', 'ENOSPC')] });
    assess('Falta de espacio.', [data]);
    expect(() => ledger.apply(repair)).toThrow(/excluded/);
  });
});
