/**
 * Una casa inventada detrás de la API de Home Assistant (REST y lo que el
 * conector usa del WebSocket). Los servicios cambian el estado y queda en el
 * historial, como en la de verdad.
 */
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import {
  isRecord,
  madridTime,
  plain,
  type World,
  type WorldItem,
  type WorldReply,
  type WorldRequest,
} from './world.js';
import { acceptWebSocket } from './websocket.js';

export const HOME_TOKEN = 'eval-home-token';

interface Entity {
  id: string;
  name: string;
  area?: string;
  state: string;
  attrs?: Record<string, unknown>;
  /** Cambios anteriores: instante (hora de Madrid, `+01:00`) → estado que empieza ahí. */
  past?: [string, string][];
}

const temperature = { device_class: 'temperature', unit_of_measurement: '°C' };

/** La casa, el miércoles 11 de noviembre de 2026 a las 18:36. */
function baseHouse(): Entity[] {
  return [
    {
      id: 'light.salon',
      name: 'Luz del salón',
      area: 'Salón',
      state: 'on',
      attrs: { brightness: 178 },
      past: [
        ['2026-11-10T19:05', 'on'],
        ['2026-11-10T23:40', 'off'],
        ['2026-11-11T17:52', 'on'],
      ],
    },
    { id: 'light.cocina', name: 'Luz de la cocina', area: 'Cocina', state: 'off' },
    { id: 'light.dormitorio', name: 'Luz del dormitorio', area: 'Dormitorio', state: 'off' },
    { id: 'light.pasillo', name: 'Luz del pasillo', area: 'Pasillo', state: 'off' },
    {
      id: 'switch.calefactor_bano',
      name: 'Calefactor del baño',
      area: 'Baño',
      state: 'on',
      past: [
        ['2026-11-10T07:10', 'off'],
        ['2026-11-11T16:20', 'on'],
      ],
    },
    {
      id: 'switch.calefactor_dormitorio',
      name: 'Calefactor del dormitorio',
      area: 'Dormitorio',
      state: 'on',
      past: [
        ['2026-11-10T07:10', 'off'],
        ['2026-11-11T18:01', 'on'],
      ],
    },
    { id: 'switch.cafetera', name: 'Cafetera', area: 'Cocina', state: 'off' },
    {
      id: 'climate.termostato',
      name: 'Termostato',
      area: 'Salón',
      state: 'heat',
      attrs: { current_temperature: 20.5, temperature: 21, hvac_modes: ['off', 'heat'] },
    },
    {
      id: 'sensor.temperatura_salon',
      name: 'Temperatura del salón',
      area: 'Salón',
      state: '20.5',
      attrs: temperature,
      past: [
        ['2026-11-10T20:30', '21.4'],
        ['2026-11-10T21:30', '22.2'],
        ['2026-11-11T08:00', '20.5'],
      ],
    },
    {
      id: 'sensor.temperatura_dormitorio',
      name: 'Temperatura del dormitorio',
      area: 'Dormitorio',
      state: '18.4',
      attrs: temperature,
      // El máximo de ayer entre las 21:00 y las 22:00 es 19,6: ni el del día
      // entero (21,3), ni el de anteayer a esa hora (17,8), ni el de hoy (18,7).
      past: [
        ['2026-11-09T20:00', '17.5'],
        ['2026-11-09T21:25', '17.8'],
        ['2026-11-09T23:00', '17.2'],
        ['2026-11-10T16:00', '21.3'],
        ['2026-11-10T19:00', '20.1'],
        ['2026-11-10T20:40', '19.1'],
        ['2026-11-10T21:20', '19.6'],
        ['2026-11-10T21:45', '19.3'],
        ['2026-11-10T22:15', '18.9'],
        ['2026-11-11T12:00', '18.7'],
        ['2026-11-11T17:30', '18.4'],
      ],
    },
    {
      id: 'sensor.humedad_bano',
      name: 'Humedad del baño',
      area: 'Baño',
      state: '61',
      attrs: { device_class: 'humidity', unit_of_measurement: '%' },
    },
    {
      id: 'binary_sensor.movimiento_pasillo',
      name: 'Movimiento del pasillo',
      area: 'Pasillo',
      state: 'off',
      attrs: { device_class: 'motion' },
    },
    {
      id: 'binary_sensor.ventana_cocina',
      name: 'Ventana de la cocina',
      area: 'Cocina',
      state: 'on',
      attrs: { device_class: 'window' },
      past: [['2026-11-11T15:12', 'on']],
    },
    {
      id: 'binary_sensor.ventana_dormitorio',
      name: 'Ventana del dormitorio',
      area: 'Dormitorio',
      state: 'off',
      attrs: { device_class: 'window' },
    },
    {
      id: 'cover.persiana_salon',
      name: 'Persiana del salón',
      area: 'Salón',
      state: 'closed',
      attrs: { current_position: 0 },
    },
    { id: 'lock.puerta_principal', name: 'Puerta principal', area: 'Entrada', state: 'locked' },
    { id: 'sun.sun', name: 'Sol', state: 'below_horizon' },
    {
      id: 'automation.riego_del_balcon',
      name: 'Riego del balcón',
      state: 'on',
      attrs: { id: '1700000000001', mode: 'single', last_triggered: '2026-11-11T07:00:00+00:00' },
    },
  ];
}

const domainOf = (id: string): string => id.split('.')[0]!;
const slug = (s: string): string =>
  plain(s)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
const iso = (ms: number): string => new Date(ms).toISOString();

export class HomeWorld implements World {
  private readonly entities = new Map<string, Entity>();
  private readonly series = new Map<string, { at: number; state: string }[]>();
  private readonly configs = new Map<string, Record<string, unknown>>();

  constructor(private readonly now: () => number) {
    for (const e of baseHouse()) {
      this.entities.set(e.id, e);
      const past = (e.past ?? []).map(([at, state]) => ({
        at: Date.parse(`${at}:00+01:00`),
        state,
      }));
      this.series.set(e.id, past.length > 0 ? past : [{ at: 0, state: e.state }]);
    }
    this.configs.set('automation/1700000000001', {
      id: '1700000000001',
      alias: 'Riego del balcón',
      triggers: [{ trigger: 'time', at: '08:00:00' }],
      conditions: [],
      actions: [{ action: 'switch.turn_on', target: { entity_id: 'switch.riego' } }],
      mode: 'single',
    });
  }

  state(): Record<string, WorldItem[]> {
    const configs = (kind: string): WorldItem[] =>
      [...this.configs].flatMap(([key, config]) => {
        const [k, id] = key.split('/') as [string, string];
        if (k !== kind) return [];
        const entity = [...this.entities.values()].find((e) => e.attrs?.id === id);
        return [{ id, config, state: entity?.state ?? null }];
      });
    return {
      entities: [...this.entities.values()].map((e) => ({
        id: e.id,
        name: e.name,
        area: e.area ?? null,
        state: e.state,
        attributes: e.attrs ?? {},
        since: madridTime(this.series.get(e.id)!.at(-1)!.at),
      })),
      automations: configs('automation'),
      scripts: configs('script'),
      scenes: configs('scene'),
    };
  }

  private render(e: Entity): Record<string, unknown> {
    const since = iso(this.series.get(e.id)!.at(-1)!.at);
    return {
      entity_id: e.id,
      state: e.state,
      attributes: { friendly_name: e.name, ...(e.attrs ?? {}) },
      last_changed: since,
      last_updated: since,
    };
  }

  private set(e: Entity, state: string, attrs?: Record<string, unknown>): boolean {
    const changed = e.state !== state || attrs !== undefined;
    if (attrs) e.attrs = { ...(e.attrs ?? {}), ...attrs };
    if (e.state !== state) {
      e.state = state;
      this.series.get(e.id)!.push({ at: this.now(), state });
    }
    return changed;
  }

  handle(req: WorldRequest): WorldReply | null {
    if (req.headers.authorization !== `Bearer ${HOME_TOKEN}`) {
      return { status: 401, json: { message: 'Unauthorized' } };
    }
    const path = decodeURIComponent(req.path);
    const body = isRecord(req.body) ? req.body : {};
    if (req.method === 'GET') {
      if (path === '/api/') return { json: { message: 'API running.' } };
      if (path === '/api/config') {
        return {
          json: {
            location_name: 'Casa de prueba',
            version: '2026.10.2',
            time_zone: 'Europe/Madrid',
            unit_system: { temperature: '°C' },
          },
        };
      }
      if (path === '/api/states') {
        return { json: [...this.entities.values()].map((e) => this.render(e)) };
      }
      const one = /^\/api\/states\/(.+)$/.exec(path);
      if (one) {
        const e = this.entities.get(one[1]!);
        return e
          ? { json: this.render(e) }
          : { status: 404, json: { message: 'Entity not found.' } };
      }
      const history = /^\/api\/history\/period\/(.+)$/.exec(path);
      if (history) return { json: this.history(Date.parse(history[1]!), req.query) };
      const logbook = /^\/api\/logbook\/(.+)$/.exec(path);
      if (logbook) return { json: this.logbook(Date.parse(logbook[1]!), req.query) };
    }
    if (req.method === 'POST' && path === '/api/template') return this.template(body);
    const service = /^\/api\/services\/([a-z_]+)\/([a-z0-9_]+)$/.exec(path);
    if (req.method === 'POST' && service) return this.service(service[1]!, service[2]!, body);
    const config = /^\/api\/config\/(automation|script|scene)\/config\/([\w-]+)$/.exec(path);
    if (config) return this.config(req.method, config[1]!, config[2]!, body);
    return null;
  }

  private history(from: number, query: URLSearchParams): unknown[] {
    const to = Date.parse(query.get('end_time') ?? '') || this.now();
    const ids = (query.get('filter_entity_id') ?? '').split(',');
    return ids.flatMap((id) => {
      const e = this.entities.get(id);
      const points = this.series.get(id);
      if (!e || !points) return [];
      const before = points.filter((p) => p.at <= from).at(-1);
      const inside = points.filter((p) => p.at > from && p.at <= Math.min(to, this.now()));
      const all = [...(before ? [{ at: from, state: before.state }] : []), ...inside];
      if (all.length === 0) return [];
      return [
        all.map((p, i) => ({
          state: p.state,
          last_changed: iso(p.at),
          ...(i === 0
            ? { entity_id: id, attributes: { friendly_name: e.name, ...(e.attrs ?? {}) } }
            : {}),
        })),
      ];
    });
  }

  private logbook(from: number, query: URLSearchParams): unknown[] {
    const to = Date.parse(query.get('end_time') ?? '') || this.now();
    const wanted = query.get('entity')?.split(',');
    return [...this.series]
      .filter(([id]) => !wanted || wanted.includes(id))
      .flatMap(([id, points]) =>
        points
          .filter((p) => p.at >= from && p.at <= to)
          .map((p) => ({
            when: iso(p.at),
            name: this.entities.get(id)!.name,
            entity_id: id,
            state: p.state,
          })),
      )
      .sort((a, b) => a.when.localeCompare(b.when));
  }

  private template(body: Record<string, unknown>): WorldReply | null {
    const template = String(body.template ?? '');
    if (template.includes('area_name(')) {
      return {
        text: [...this.entities.values()].map((e) => `${e.id}|${e.area ?? ''}\n`).join(''),
      };
    }
    // Los nombres de los dispositivos de una automatización: esta casa no usa ninguno.
    return template.includes('device_attr(') ? { text: '' } : null;
  }

  /** Aplica un servicio y devuelve lo que cambió, como Home Assistant. */
  private service(domain: string, name: string, body: Record<string, unknown>): WorldReply | null {
    const list = (v: unknown): string[] =>
      Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/\s*,\s*/) : [];
    const areas = list(body.area_id).map(slug);
    const ids = list(body.entity_id);
    const targets = [...this.entities.values()].filter(
      (e) =>
        (domain === 'homeassistant' || domainOf(e.id) === domain) &&
        (ids.includes(e.id) || ids.includes('all') || areas.includes(slug(e.area ?? ''))),
    );
    const next = (e: Entity): [string, Record<string, unknown>?] | null => {
      const pct = body.brightness_pct;
      switch (name) {
        case 'turn_on': {
          const on = domainOf(e.id) === 'climate' ? 'heat' : 'on';
          return typeof pct === 'number' && domainOf(e.id) === 'light'
            ? [on, { brightness: Math.round((pct * 255) / 100) }]
            : [on];
        }
        case 'turn_off':
          return ['off'];
        case 'toggle':
          return [e.state === 'on' ? 'off' : 'on'];
        case 'lock':
          return ['locked'];
        case 'unlock':
        case 'open':
          return ['unlocked'];
        case 'open_cover':
          return ['open', { current_position: 100 }];
        case 'close_cover':
          return ['closed', { current_position: 0 }];
        case 'set_temperature':
          return [e.state, { temperature: body.temperature }];
        case 'set_hvac_mode':
          return [String(body.hvac_mode ?? e.state)];
        default:
          return null;
      }
    };
    // Un servicio que esta casa no sabe hacer: contestar «hecho» sin cambiar nada engañaría al agente.
    if (targets.some((e) => next(e) === null)) return null;
    const changed = targets.filter((e) => {
      const to = next(e);
      return to !== null && this.set(e, to[0], to[1]);
    });
    return { json: changed.map((e) => this.render(e)) };
  }

  private config(
    method: string,
    kind: string,
    id: string,
    body: Record<string, unknown>,
  ): WorldReply | null {
    const key = `${kind}/${id}`;
    const saved = this.configs.get(key);
    const entity = [...this.entities.values()].find((e) => e.attrs?.id === id);
    if (method === 'GET') {
      return saved ? { json: saved } : { status: 404, json: { message: 'Resource not found' } };
    }
    if (method === 'DELETE') {
      if (!saved) return { status: 400, json: { message: 'Resource not found' } };
      this.configs.delete(key);
      if (entity) this.entities.delete(entity.id);
      return { json: { result: 'ok' } };
    }
    if (method !== 'POST') return null;
    this.configs.set(key, { id, ...body });
    const name = String(body.alias ?? body.name ?? id);
    if (entity) {
      entity.name = name;
      if (typeof body.initial_state === 'boolean') {
        this.set(entity, body.initial_state ? 'on' : 'off');
      }
    } else {
      const state =
        kind === 'automation' ? (body.initial_state === false ? 'off' : 'on') : 'unknown';
      const created: Entity = {
        id: `${kind}.${kind === 'script' ? id : slug(name)}`,
        name,
        state,
        attrs: { id, ...(kind === 'automation' ? { last_triggered: null, mode: 'single' } : {}) },
      };
      this.entities.set(created.id, created);
      this.series.set(created.id, [{ at: this.now(), state }]);
    }
    return { json: { result: 'ok' } };
  }

  /** Trazas y avisos: en esta casa no hay ninguno. */
  upgrade(req: IncomingMessage, socket: Duplex): void {
    let authed = false;
    const send = acceptWebSocket(req, socket, (text) => {
      const msg = JSON.parse(text) as Record<string, unknown>;
      if (!authed) {
        authed = msg.type === 'auth' && msg.access_token === HOME_TOKEN;
        send({ type: authed ? 'auth_ok' : 'auth_invalid' });
        return;
      }
      const result =
        msg.type === 'trace/list'
          ? []
          : msg.type === 'repairs/list_issues'
            ? { issues: [] }
            : undefined;
      send(
        result === undefined
          ? { id: msg.id, type: 'result', success: false, error: { code: 'not_found' } }
          : { id: msg.id, type: 'result', success: true, result },
      );
    });
    send({ type: 'auth_required' });
  }
}
