/**
 * M24 parte 2 — los **mundos falsos** de un escenario: lo que hay detrás de un
 * conector (la casa, la cuenta de Google), servido por HTTP en loopback desde el
 * runner. El conector es el de verdad; solo es falso el servicio.
 *
 * Tienen estado: se puntúa cómo quedó el mundo, no lo que dijo el agente. Y viven
 * en el runner, no en el proceso del conector, porque el daemon lanza ese proceso
 * varias veces (cada conversación, cada comprobación de un vigilante).
 *
 * Todos los datos son inventados. Nada se copia de una casa, un correo ni un
 * calendario de verdad.
 */
import { createServer, type IncomingMessage } from 'http';
import type { AddressInfo, Socket } from 'net';
import type { Duplex } from 'stream';

export interface WorldRequest {
  method: string;
  /** Ruta sin la query, tal como llegó (codificada). */
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  /** Cuerpo en JSON; `undefined` si no traía o no lo era. */
  body: unknown;
}

export interface WorldReply {
  status?: number;
  json?: unknown;
  text?: string;
}

/** Un elemento de una colección: campo → valor (lo que mira `connector_state`). */
export type WorldItem = Record<string, unknown>;

export interface World {
  /** `null`: esa ruta no la conoce (el escenario acaba en ERROR, no en un 404 callado). */
  handle(req: WorldRequest): WorldReply | null;
  /** Conexión WebSocket (solo Home Assistant). */
  upgrade?(req: IncomingMessage, socket: Duplex): void;
  /** Cómo está ahora, por colecciones. */
  state(): Record<string, WorldItem[]>;
}

/** Lo que quedó de un mundo al acabar el escenario. */
export interface WorldState {
  collections: Record<string, WorldItem[]>;
  /** Peticiones recibidas, en orden: `POST /api/services/light/turn_off {…}`. */
  received: string[];
}

export interface RunningWorld {
  url: string;
  snapshot(): WorldState;
  /** Lo que el mundo no supo contestar: un hueco del banco de pruebas, no del agente. */
  unhandled(): string[];
  close(): Promise<void>;
}

export function startWorld(world: World): Promise<RunningWorld> {
  const received: string[] = [];
  const unhandled: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://world');
      const method = req.method ?? 'GET';
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = undefined;
      }
      const line =
        `${method} ${url.pathname}${url.search}` +
        (body === undefined ? '' : ` ${JSON.stringify(body)}`);
      received.push(line);
      let reply: WorldReply | null = null;
      try {
        reply = world.handle({
          method,
          path: url.pathname,
          query: url.searchParams,
          headers: req.headers,
          body,
        });
        if (!reply) unhandled.push(line);
      } catch (err) {
        unhandled.push(`${line}: ${err instanceof Error ? err.message : String(err)}`);
      }
      const { status, json, text } = reply ?? { status: 404, json: { message: 'Not Found' } };
      res.writeHead(status ?? 200, {
        'content-type': text === undefined ? 'application/json' : 'text/plain; charset=utf-8',
      });
      res.end(text ?? (json === undefined ? '' : JSON.stringify(json)));
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('upgrade', (req, socket) => {
    if (world.upgrade) world.upgrade(req, socket);
    else socket.destroy();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        snapshot: () => ({ collections: world.state(), received: [...received] }),
        unhandled: () => [...unhandled],
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            for (const s of sockets) s.destroy();
          }),
      });
    });
  });
}

/** `2026-11-24T10:30` en Madrid: así se comparan las horas en un criterio. */
export function madridTime(instant: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string): string => parts.find((p) => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Minúsculas y sin acentos, para comparar textos. */
export const plain = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
