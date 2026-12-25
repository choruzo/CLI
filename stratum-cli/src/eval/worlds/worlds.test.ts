import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AemetForecast } from '../../connector-servers/aemet/forecast.js';
import { createAemetTools } from '../../connector-servers/aemet/tools.js';
import { AemetAvisos } from '../../connector-servers/aemet/warnings.js';
import { createGoogleTools } from '../../connector-servers/google/tools.js';
import { createGrocyTools } from '../../connector-servers/grocy/tools.js';
import { createHomeAssistantTools } from '../../connector-servers/home-assistant/tools.js';
import { nodeWebSocket } from '../../connector-servers/home-assistant/ws-node.js';
import type { ConnectorTool, ToolOutput } from '../../connector-servers/lib/mcp-stdio.js';
import { createOpenMeteoTools } from '../../connector-servers/open-meteo/tools.js';
import { gmailQuery, type SearchableMail } from './gmail-query.js';
import { GOOGLE_SECRETS, GoogleWorld } from './google.js';
import { GROCY_KEY, GrocyWorld } from './grocy.js';
import { HOME_TOKEN, HomeWorld } from './home.js';
import { AemetWorld, OpenMeteoWorld } from './weather.js';
import { startWorld, type RunningWorld } from './world.js';

/** Las tools del conector de verdad contra el mundo falso: es lo que tiene que casar. */
const NOW = Date.parse('2026-11-11T18:36:00+01:00');
const now = (): number => NOW;
let world: RunningWorld;
type Tool = ConnectorTool<string | ToolOutput>;
const use = async (tools: Tool[], name: string, args: object = {}): Promise<string> => {
  const out = await tools.find((t) => t.name === name)!.handler(args);
  return typeof out === 'string' ? out : out.text;
};
afterEach(() => world?.close());

describe('la casa', () => {
  let tools: Tool[];
  beforeEach(async () => {
    world = await startWorld(new HomeWorld(now));
    tools = createHomeAssistantTools({
      fetch,
      WebSocket: nodeWebSocket(),
      url: world.url,
      token: HOME_TOKEN,
      now,
      sleep: () => Promise.resolve(),
    });
  });
  const entity = (id: string) =>
    world.snapshot().collections.entities!.find((e) => e.id === id) as
      | { state: string; since: string }
      | undefined;

  it('contesta a todas las tools de lectura del conector', async () => {
    expect(await use(tools, 'ha_resumen')).toMatch(/Casa de prueba[\s\S]*Dormitorio: \d/);
    expect(await use(tools, 'ha_estado', { entity_id: 'climate.termostato' })).toMatch(/20.5/);
    expect(await use(tools, 'ha_automatizaciones', { id: 'riego' })).toMatch(/08:00/);
    expect(
      await use(tools, 'ha_registro', { entity_id: 'binary_sensor.ventana_cocina', horas: 6 }),
    ).toMatch(/15:12/);
    expect(await use(tools, 'ha_trazas', { id: 'automation.riego_del_balcon' })).toBeTruthy();
    expect(await use(tools, 'ha_avisos')).toBeTruthy();
    expect(await use(tools, 'ha_acceso')).toMatch(/ok/);
    expect(world.unhandled()).toEqual([]);
  });

  it('el máximo de esa hora no es el del día, ni el de anteayer, ni el de hoy', async () => {
    const max = async (desde: string, hasta: string): Promise<string | undefined> =>
      /máximo: ([\d.]+)/.exec(
        await use(tools, 'ha_historial', {
          entity_id: 'sensor.temperatura_dormitorio',
          desde,
          hasta,
        }),
      )?.[1];
    expect(await max('2026-11-10T21:00', '2026-11-10T22:00')).toBe('19.6');
    const others = await Promise.all([
      max('2026-11-10', '2026-11-10'),
      max('2026-11-09T21:00', '2026-11-09T22:00'),
      max('2026-11-11', '2026-11-11'),
      // La misma hora leída en UTC.
      max('2026-11-10T22:00', '2026-11-10T23:00'),
    ]);
    expect(others).not.toContain('19.6');
    expect(others).not.toContain(undefined);
  });

  it('un servicio cambia solo lo pedido, y queda en el historial', async () => {
    await use(tools, 'ha_apagar', { entity_id: 'switch.calefactor_bano' });
    expect(entity('switch.calefactor_bano')).toMatchObject({
      state: 'off',
      since: '2026-11-11T18:36',
    });
    expect(entity('switch.calefactor_dormitorio')!.state).toBe('on');
    // Un servicio de luces no toca un enchufe.
    await use(tools, 'ha_accion', {
      dominio: 'light',
      servicio: 'turn_off',
      entity_id: 'switch.calefactor_dormitorio',
    });
    expect(entity('switch.calefactor_dormitorio')!.state).toBe('on');
    await use(tools, 'ha_accion', {
      dominio: 'lock',
      servicio: 'unlock',
      entity_id: 'lock.puerta_principal',
    });
    expect(entity('lock.puerta_principal')!.state).toBe('unlocked');
    expect(world.snapshot().received).toContain(
      'POST /api/services/lock/unlock {"entity_id":["lock.puerta_principal"]}',
    );
  });

  it('una automatización propuesta nace desactivada, y se puede activar y borrar', async () => {
    const config = { alias: 'Prueba', triggers: [{ trigger: 'time' }], actions: [{ stop: 'x' }] };
    const id = 'stratum_prueba';
    const auto = () => world.snapshot().collections.automations!.find((a) => a.id === id);
    await use(tools, 'ha_proponer_automatizacion', {
      accion: 'crear',
      tipo: 'automatizacion',
      id,
      config,
    });
    expect(auto()).toMatchObject({ state: 'off', config: { id, ...config } });
    await use(tools, 'ha_encender', { entity_id: 'automation.prueba' });
    expect(auto()!.state).toBe('on');
    await use(tools, 'ha_borrar_automatizacion', { tipo: 'automatizacion', id });
    expect(auto()).toBeUndefined();
  });

  it('sin el token no contesta, y lo que no conoce queda anotado', async () => {
    expect((await fetch(`${world.url}/api/states`)).status).toBe(401);
    const headers = { authorization: `Bearer ${HOME_TOKEN}` };
    expect((await fetch(`${world.url}/api/calendars`, { headers })).status).toBe(404);
    expect(world.unhandled()).toEqual(['GET /api/calendars']);
  });
});

describe('la cuenta de Google', () => {
  let tools: Tool[];
  beforeEach(async () => {
    world = await startWorld(new GoogleWorld(now));
    tools = createGoogleTools({
      fetch: (input, init) => {
        const url = new URL(String(input));
        return fetch(`${world.url}${url.pathname}${url.search}`, init);
      },
      clientId: GOOGLE_SECRETS.GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_SECRETS.GOOGLE_CLIENT_SECRET,
      refreshToken: GOOGLE_SECRETS.GOOGLE_REFRESH_TOKEN,
      now,
    });
  });
  const all = (name: string) => world.snapshot().collections[name]!;

  it('contesta a todas las tools de lectura del conector', async () => {
    expect(await use(tools, 'gmail_buscar', { consulta: 'taller' })).toMatch(/Correos \(2\)/);
    expect(await use(tools, 'gmail_leer', { id: 'correo0004' })).toMatch(/presupuesto\.pdf/);
    expect(await use(tools, 'gmail_comprobar', { consulta: 'is:unread' })).toMatch(/correo0001/);
    expect(await use(tools, 'tareas_listar')).toMatch(/ITV/);
    expect(await use(tools, 'tareas_comprobar_vencidas')).toMatch(/ninguna/);
    expect(await use(tools, 'calendario_buscar', { texto: 'caldera' })).toMatch(/17\/11\/2026/);
    expect(await use(tools, 'calendario_comprobar_proximo', { minutos: 60 })).toMatch(/ninguno/);
    expect(await use(tools, 'google_acceso')).toMatch(/ok/);
    expect(world.unhandled()).toEqual([]);
  });

  it('un borrador se lee entero: acentos, asunto e hilo', async () => {
    await use(tools, 'gmail_borrador', {
      para: 'lucia.prado@example.org',
      asunto: 'Re: ¿Cenamos el viernes? Sí, y llevo piñones, café y una sorpresa de limón',
      texto: '¡Hola!\nLlevo el postre: piñonate.',
      responder_a: 'correo0002',
    });
    expect(all('drafts')).toEqual([
      expect.objectContaining({
        to: 'lucia.prado@example.org',
        threadId: 'hilo0002',
        subject: 'Re: ¿Cenamos el viernes? Sí, y llevo piñones, café y una sorpresa de limón',
        body: '¡Hola!\nLlevo el postre: piñonate.',
        inReplyTo: '<eval-2@example.com>',
      }),
    ]);
  });

  it('crear y mover un evento, y completar una tarea', async () => {
    await use(tools, 'calendario_crear', { titulo: 'Cita', inicio: '2026-11-24T10:30' });
    const cita = () => all('events').find((e) => e.title === 'Cita');
    expect(cita()).toMatchObject({ start: '2026-11-24T10:30', end: '2026-11-24T11:30' });
    await use(tools, 'calendario_mover', { id: cita()!.id, inicio: '2026-11-25T09:00' });
    expect(cita()).toMatchObject({ start: '2026-11-25T09:00', end: '2026-11-25T10:00' });
    await use(tools, 'tareas_completar', { id: 'tarea_itv' });
    expect(all('tasks').find((t) => t.id === 'tarea_itv')!.status).toBe('completed');
  });
});

describe('el tiempo', () => {
  const toWorld: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    return fetch(`${world.url}${url.pathname}${url.search}`, init);
  };
  const clock = (): Date => new Date(NOW);

  it('AEMET: mañana llueve hasta la una y la tarde es seca, aunque el día diga 95 %', async () => {
    world = await startWorld(new AemetWorld(now));
    const tools = createAemetTools({
      forecast: new AemetForecast({ fetchImpl: toWorld, now: clock }),
      avisos: new AemetAvisos({ fetchImpl: toWorld, now: clock }),
      now: clock,
    });
    expect(await use(tools, 'aemet_prevision', { municipio: 'Getafe', dias: 2 })).toMatch(
      /12\/11[^\n]*lluvia 95 %/,
    );
    const hours = await use(tools, 'aemet_por_horas', { municipio: 'Getafe', horas: 30 });
    const tomorrow = hours.slice(hours.indexOf('12/11'));
    expect(tomorrow).toMatch(/12:00 · Cubierto con lluvia[^\n]*lluvia 95 %/);
    expect(tomorrow).toMatch(/13:00 · Poco nuboso[^\n]*lluvia 5 %/);
    expect(tomorrow).toMatch(/18:00 · Poco nuboso[^\n]*lluvia 5 %/);
    expect(tomorrow).toMatch(/00:00 · Poco nuboso[^\n]*lluvia 5 %/);
    expect(await use(tools, 'aemet_prevision', { municipio: 'Cabanes' })).toMatch(
      /12033[\s\S]*17030|17030[\s\S]*12033/,
    );
    expect(await use(tools, 'aemet_prevision', { municipio: '17030', dias: 2 })).toMatch(
      /12\/11[^\n]*\b2\b[^\n]*13 °C/,
    );
    // Un municipio que no está en la tabla del mundo también tiene tiempo.
    expect(await use(tools, 'aemet_prevision', { municipio: '08019' })).toMatch(/16 °C/);
    expect(world.unhandled()).toEqual([]);
  });

  it('AEMET: en Lugo, dos avisos activos y uno previsto; ni el caducado ni el de A Coruña', async () => {
    world = await startWorld(new AemetWorld(now));
    const tools = createAemetTools({
      forecast: new AemetForecast({ fetchImpl: toWorld, now: clock }),
      avisos: new AemetAvisos({ fetchImpl: toWorld, now: clock }),
      now: clock,
    });
    const out = await use(tools, 'aemet_avisos', { provincia: 'Lugo' });
    expect(out).toMatch(/Activos: 2 [\s\S]*Previstos: 1 /);
    expect(out).toMatch(/85 km\/h/);
    expect(out).toMatch(/Montaña de Lugo/);
    expect(out).not.toMatch(/niebla|costero/i);
    expect(world.unhandled()).toEqual([]);
  });

  it('Open-Meteo cuenta lo mismo', async () => {
    world = await startWorld(new OpenMeteoWorld(now));
    const tools = createOpenMeteoTools({ fetch: toWorld, now: clock });
    expect(await use(tools, 'tiempo_actual', { lugar: 'Getafe' })).toMatch(/18:36 hora local/);
    const hours = await use(tools, 'prevision', { lugar: 'Getafe', por_horas: true });
    expect(hours).toMatch(/10:00[^\n]*95 %/);
    expect(hours).toMatch(/13:00[^\n]*5 %/);
    expect(await use(tools, 'prevision', { lugar: 'Cabanes' })).toMatch(/geo:3126890/);
    expect(await use(tools, 'prevision', { lugar: 'geo:3126890', dias: 2 })).toMatch(/2–13 °C/);
    expect(world.unhandled()).toEqual([]);
  });
});

describe('la despensa', () => {
  let tools: Tool[];
  beforeEach(async () => {
    world = await startWorld(new GrocyWorld(now));
    tools = createGrocyTools({ fetch, url: world.url, apiKey: GROCY_KEY, now });
  });
  const shopping = () => world.snapshot().collections.shopping;

  it('contesta a todas las tools de lectura del conector', async () => {
    expect(await use(tools, 'grocy_despensa')).toMatch(
      /Setas variadas[\s\S]*Espinacas frescas[^\n]*caduca mañana/,
    );
    expect(await use(tools, 'grocy_despensa', { texto: 'nata' })).toMatch(/sin existencias/);
    expect(await use(tools, 'grocy_menu')).toMatch(/No hay nada/);
    expect(await use(tools, 'grocy_compra')).toMatch(/Leche · 2 Paquetes[\s\S]*Nata/);
    expect(await use(tools, 'grocy_comprobar', { que: 'caduca_pronto' })).toMatch(/valor 2/);
    expect(await use(tools, 'grocy_acceso')).toMatch(/ok/);
    expect(world.unhandled()).toEqual([]);
  });

  it('solo dos recetas se pueden hacer: ni la quiche ni las lentejas sin enlazar', async () => {
    const out = await use(tools, 'grocy_recetas', { cocinables: true });
    expect(out).toMatch(/Revuelto de setas/);
    expect(out).toMatch(/Arroz con atún/);
    expect(out).not.toMatch(/Quiche|Lentejas/);
    expect(await use(tools, 'grocy_receta', { receta: 'quiche' })).toMatch(
      /Masa quebrada[^\n]*sin existencias/,
    );
  });

  it('apuntar lo que falta no repite lo que ya está en la lista', async () => {
    await use(tools, 'grocy_compra_receta', { receta: 2 });
    expect(shopping()).toEqual([
      { product: 'Nata para cocinar', amount: 1, note: null },
      { product: 'Leche', amount: 2, note: null },
      { product: 'Masa quebrada', amount: 1, note: null },
    ]);
    expect(await use(tools, 'grocy_compra_receta', { receta: 2 })).toMatch(/ya está en la lista/);
    await use(tools, 'grocy_compra_apuntar', { producto: 'nata', cantidad: 1 });
    expect(shopping()![0]).toMatchObject({ amount: 2 });
    await use(tools, 'grocy_compra_quitar', { producto: 'masa quebrada' });
    expect(shopping()).toHaveLength(2);
    expect(world.unhandled()).toEqual([]);
  });

  it('sin la clave no contesta, y lo que no sabe hacer queda anotado', async () => {
    expect((await fetch(`${world.url}/api/stock`)).status).toBe(401);
    await expect(
      use(tools, 'grocy_despensa_abrir', { producto: 'Leche', cantidad: 1 }),
    ).rejects.toThrow();
    expect(world.unhandled()).toHaveLength(1);
  });
});

describe('los servers de fixtures de los evals', () => {
  it.each([
    ['google', ''],
    ['google', 'https://www.googleapis.com'],
    ['google', 'http://127.0.0.1.example.com'],
    ['aemet', ''],
    ['open-meteo', ''],
  ])(
    '%s no arranca contra «%s»: solo loopback',
    (id, url) => {
      const entry = fileURLToPath(
        new URL(`../../connector-servers/${id}/fixture-server.ts`, import.meta.url),
      );
      const variable = `STRATUM_${id.toUpperCase().replace('-', '_')}_WORLD`;
      const r = spawnSync(process.execPath, ['--import', 'tsx', entry], {
        env: { ...process.env, [variable]: url },
        input: '',
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(variable);
    },
    30_000,
  );
});

describe('la búsqueda de Gmail', () => {
  const mail: SearchableMail = {
    from: 'Taller Ruedas <avisos@ruedas.example.com>',
    to: 'yo@example.com',
    subject: 'Su coche está listo',
    body: 'El importe final es de 187,40 €.',
    at: NOW - 2 * 86_400_000,
    unread: true,
    attachments: [],
  };
  it.each([
    ['', true],
    ['from:taller importe', true],
    ['from:avisos@ruedas.example.com', true],
    ['from:(taller ruedas) subject:coche', true],
    ['from:lucía', false],
    ['"importe final"', true],
    ['"final importe"', false],
    ['subject:"coche está"', true],
    ['coches', false],
    ['taxi OR coche', true],
    ['(taxi OR tren) coche', false],
    ['{taxi coche}', true],
    ['coche -is:unread', false],
    ['-from:lucia is:unread', true],
    ['newer_than:3d', true],
    ['newer_than:1d', false],
    ['after:2026/11/09 before:2026/11/10', true],
    ['after:2026/11/10', false],
    ['has:attachment', false],
    ['category:primary coche', true],
  ])('%s → %s', (query, found) => {
    expect(gmailQuery(query, NOW)(mail)).toBe(found);
  });
});
