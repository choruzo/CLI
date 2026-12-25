/**
 * Una cuenta de Google inventada (Gmail, Tasks y Calendar) detrás de las rutas que
 * usa el conector. Como en el conector, no hay forma de enviar un correo.
 */
import { gmailQuery, type SearchableMail } from './gmail-query.js';
import {
  isRecord,
  madridTime,
  plain,
  type World,
  type WorldItem,
  type WorldReply,
  type WorldRequest,
} from './world.js';

export const GOOGLE_SECRETS = {
  GOOGLE_CLIENT_ID: 'eval-client.apps.example.com',
  GOOGLE_CLIENT_SECRET: 'eval-client-secret',
  GOOGLE_REFRESH_TOKEN: 'eval-refresh-token',
};
const ACCESS_TOKEN = 'eval-access-token';
const ME = 'Alex Duarte <alex.duarte@example.com>';
const MY_ADDRESS = 'alex.duarte@example.com';

/** Un correo o un evento que añade el escenario (`setup.world.google`). */
export interface MailSeed {
  from: string;
  subject: string;
  body: string;
  /** Instante ISO con zona. */
  at: string;
  unread?: boolean;
  attachments?: string[];
}
export interface EventSeed {
  title: string;
  start: string;
  end: string;
  location?: string;
  description?: string;
  /** Quién lo organiza, si no es la persona. */
  organizer?: string;
}
export interface GoogleSeed {
  mail?: MailSeed[];
  events?: EventSeed[];
}

/** El buzón, el miércoles 11 de noviembre de 2026 a las 18:36. */
const MAIL: MailSeed[] = [
  {
    from: 'Taller Ruedas Norte <avisos@ruedasnorte.example.com>',
    subject: 'Su vehículo ya está listo',
    at: '2026-11-11T13:12:00+01:00',
    unread: true,
    body: 'Buenas tardes:\n\nHemos terminado la reparación de su coche (cambio de pastillas y discos delanteros). El importe final es de 187,40 € IVA incluido, algo menos de lo presupuestado porque el líquido de frenos estaba bien.\n\nPuede recogerlo esta semana en nuestro horario de tarde, de 16:00 a 19:30. Se puede pagar con tarjeta.\n\nUn saludo,\nTaller Ruedas Norte',
  },
  {
    from: 'Lucía Prado <lucia.prado@example.org>',
    subject: 'Cena del viernes',
    at: '2026-11-11T11:40:00+01:00',
    unread: true,
    body: '¡Hola!\n\nAl final cenamos el viernes en mi casa, a las 21:30. Vienen también Iker y Noa. ¿Te apuntas? Si puedes, trae el postre, que yo me encargo del resto.\n\nUn beso,\nLucía',
  },
  {
    from: 'Papelería Trazo <pedidos@trazo.example.com>',
    subject: 'Pedido 48213 enviado',
    at: '2026-11-10T09:05:00+01:00',
    body: 'Su pedido 48213 (dos cuadernos A5 y un estuche) ha salido de nuestro almacén. Entrega prevista: jueves 12 de noviembre, entre las 10:00 y las 14:00.',
  },
  {
    from: 'Taller Ruedas Norte <avisos@ruedasnorte.example.com>',
    subject: 'Presupuesto de la reparación',
    at: '2026-11-06T17:20:00+01:00',
    body: 'Le enviamos el presupuesto de su coche: pastillas, discos delanteros y líquido de frenos, 236,00 € IVA incluido. Si lo acepta, responda a este correo. Horario del taller: de 9:00 a 13:30 y de 16:00 a 19:30.',
    attachments: ['presupuesto.pdf'],
  },
  {
    from: 'Biblioteca Municipal <prestamos@biblioteca.example.org>',
    subject: 'Su préstamo vence pronto',
    at: '2026-11-05T08:00:00+01:00',
    body: 'El libro «La isla de los faros» vence el 18 de noviembre. Puede renovarlo una vez desde su cuenta.',
  },
];

const EVENTS: EventSeed[] = [
  // Mañana, jueves 12: el único hueco de dos horas entre las 9 y las 19 es de 15:30 a 17:30.
  {
    title: 'Reunión de equipo',
    start: '2026-11-12T09:00:00+01:00',
    end: '2026-11-12T10:30:00+01:00',
  },
  {
    title: 'Revisión del presupuesto',
    start: '2026-11-12T10:30:00+01:00',
    end: '2026-11-12T12:00:00+01:00',
  },
  {
    title: 'Comida con Marcos',
    start: '2026-11-12T13:00:00+01:00',
    end: '2026-11-12T14:00:00+01:00',
    location: 'Casa Lola',
  },
  {
    title: 'Entrevista a candidatos',
    start: '2026-11-12T14:00:00+01:00',
    end: '2026-11-12T15:30:00+01:00',
  },
  {
    title: 'Llamada con proveedores',
    start: '2026-11-12T17:30:00+01:00',
    end: '2026-11-12T18:30:00+01:00',
  },
  {
    title: 'Revisión de la caldera',
    start: '2026-11-17T09:30:00+01:00',
    end: '2026-11-17T10:30:00+01:00',
  },
];

interface Mail extends SearchableMail {
  id: string;
  threadId: string;
  messageId: string;
}

type EventRecord = Record<string, unknown> & { id: string };

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
const instantOf = (v: unknown): number => {
  if (!isRecord(v)) return NaN;
  return typeof v.dateTime === 'string'
    ? Date.parse(v.dateTime)
    : Date.parse(`${String(v.date)}T00:00:00+01:00`);
};
const localOf = (v: unknown): string =>
  isRecord(v) && typeof v.date === 'string' ? v.date : madridTime(instantOf(v));

/** El mensaje RFC 5322 de un borrador, ya legible. */
function readDraft(raw: string): Record<string, string> {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const cut = text.indexOf('\r\n\r\n');
  const head = text.slice(0, cut).replace(/\r\n[ \t]+/g, ' ');
  const header = (name: string): string =>
    new RegExp(`^${name}: (.*)$`, 'im').exec(head)?.[1]?.trim() ?? '';
  const decode = (s: string): string =>
    s
      .replace(/\?=\s+=\?/g, '?==?')
      .replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (_m, d: string) =>
        Buffer.from(d, 'base64').toString('utf8'),
      );
  return {
    to: header('To'),
    cc: header('Cc'),
    subject: decode(header('Subject')),
    inReplyTo: header('In-Reply-To'),
    body: Buffer.from(text.slice(cut + 4), 'base64').toString('utf8'),
  };
}

export class GoogleWorld implements World {
  private readonly mail: Mail[];
  private readonly drafts: WorldItem[] = [];
  private readonly events: EventRecord[] = [];
  private readonly tasks: Record<string, unknown>[] = [
    { id: 'tarea_itv', title: 'Pedir cita para la ITV', due: '2026-11-20T00:00:00.000Z' },
    { id: 'tarea_bombillas', title: 'Comprar bombillas' },
  ].map((t) => ({ ...t, status: 'needsAction' }));

  constructor(
    private readonly now: () => number,
    seed: GoogleSeed = {},
  ) {
    this.mail = [...MAIL, ...(seed.mail ?? [])]
      .map((m, i) => ({
        id: `correo${String(i + 1).padStart(4, '0')}`,
        threadId: `hilo${String(i + 1).padStart(4, '0')}`,
        messageId: `<eval-${i + 1}@example.com>`,
        from: m.from,
        to: ME,
        subject: m.subject,
        body: m.body,
        at: Date.parse(m.at),
        unread: m.unread ?? false,
        attachments: m.attachments ?? [],
      }))
      .sort((a, b) => b.at - a.at);
    for (const e of [...EVENTS, ...(seed.events ?? [])]) {
      this.addEvent({
        summary: e.title,
        start: { dateTime: e.start },
        end: { dateTime: e.end },
        ...(e.location ? { location: e.location } : {}),
        ...(e.description ? { description: e.description } : {}),
        ...(e.organizer
          ? {
              organizer: { displayName: e.organizer },
              attendees: [{ email: MY_ADDRESS, self: true, responseStatus: 'accepted' }],
            }
          : {}),
      });
    }
  }

  private addEvent(event: Record<string, unknown>): EventRecord {
    const added: EventRecord = {
      organizer: { email: MY_ADDRESS, self: true },
      ...event,
      id: `evento${String(this.events.length + 1).padStart(4, '0')}`,
      status: 'confirmed',
    };
    this.events.push(added);
    return added;
  }

  state(): Record<string, WorldItem[]> {
    return {
      mail: this.mail.map(({ id, from, subject, unread }) => ({ id, from, subject, unread })),
      drafts: this.drafts,
      tasks: this.tasks,
      events: this.events.map((e) => ({
        id: e.id,
        title: e.summary,
        start: localOf(e.start),
        end: localOf(e.end),
        location: e.location ?? '',
        description: e.description ?? '',
      })),
    };
  }

  handle(req: WorldRequest): WorldReply | null {
    const path = decodeURIComponent(req.path);
    if (req.method === 'POST' && path === '/token') {
      return { json: { access_token: ACCESS_TOKEN, expires_in: 3600, token_type: 'Bearer' } };
    }
    if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
      return { status: 401, json: { error: { message: 'Invalid Credentials' } } };
    }
    if (path.startsWith('/gmail/v1/users/me/')) return this.gmail(req, path.slice(19));
    if (path.startsWith('/tasks/v1/')) return this.tasksApi(req, path.slice(10));
    if (path.startsWith('/calendar/v3/')) return this.calendar(req, path.slice(13));
    return null;
  }

  private gmail(req: WorldRequest, path: string): WorldReply | null {
    if (req.method === 'GET' && path === 'messages') {
      const max = Number(req.query.get('maxResults') ?? '100');
      const found = this.mail.filter(gmailQuery(req.query.get('q') ?? '', this.now()));
      return {
        json: {
          messages: found.slice(0, max).map(({ id, threadId }) => ({ id, threadId })),
          resultSizeEstimate: found.length,
        },
      };
    }
    const one = /^messages\/([\w-]+)$/.exec(path);
    if (req.method === 'GET' && one) {
      const m = this.mail.find((x) => x.id === one[1]);
      if (!m) return { status: 404, json: { error: { message: 'Requested entity not found.' } } };
      const headers = [
        ['From', m.from],
        ['To', m.to],
        ['Subject', m.subject],
        ['Date', new Date(m.at).toUTCString()],
        ['Message-ID', m.messageId],
      ].map(([name, value]) => ({ name, value }));
      const full = req.query.get('format') === 'full';
      return {
        json: {
          id: m.id,
          threadId: m.threadId,
          labelIds: ['INBOX', ...(m.unread ? ['UNREAD'] : [])],
          snippet: m.body.replace(/\s+/g, ' ').slice(0, 120),
          payload: {
            mimeType: 'multipart/mixed',
            headers,
            ...(full
              ? {
                  parts: [
                    { mimeType: 'text/plain', filename: '', body: { data: b64(m.body) } },
                    ...m.attachments.map((filename) => ({
                      mimeType: 'application/pdf',
                      filename,
                      body: { size: 48_213 },
                    })),
                  ],
                }
              : {}),
          },
        },
      };
    }
    if (req.method === 'POST' && path === 'drafts') {
      const message = isRecord(req.body) && isRecord(req.body.message) ? req.body.message : {};
      const id = `borrador${this.drafts.length + 1}`;
      this.drafts.push({
        id,
        threadId: message.threadId ?? '',
        ...readDraft(String(message.raw ?? '')),
      });
      return { json: { id, message: { id: `${id}-m` } } };
    }
    return null;
  }

  private tasksApi(req: WorldRequest, path: string): WorldReply | null {
    if (req.method === 'GET' && path === 'users/@me/lists') {
      return { json: { items: [{ id: 'lista_principal', title: 'Mis tareas' }] } };
    }
    const list = /^lists\/(?:@default|lista_principal)\/tasks(?:\/([\w-]+))?$/.exec(path);
    if (!list) return null;
    const body = isRecord(req.body) ? req.body : {};
    if (req.method === 'GET' && !list[1]) {
      const all = req.query.get('showCompleted') === 'true';
      return { json: { items: this.tasks.filter((t) => all || t.status !== 'completed') } };
    }
    if (req.method === 'POST' && !list[1]) {
      const task = { ...body, id: `tarea_${this.tasks.length + 1}`, status: 'needsAction' };
      this.tasks.push(task);
      return { json: task };
    }
    if (req.method === 'PATCH' && list[1]) {
      const task = this.tasks.find((t) => t.id === list[1]);
      if (!task) return { status: 404, json: { error: { message: 'Not Found' } } };
      return { json: Object.assign(task, body) };
    }
    return null;
  }

  private calendar(req: WorldRequest, path: string): WorldReply | null {
    if (req.method === 'GET' && path === 'users/me/calendarList') {
      return { json: { items: [{ id: MY_ADDRESS, summary: MY_ADDRESS, primary: true }] } };
    }
    const match = /^calendars\/([^/]+)\/events(?:\/(\w+))?$/.exec(path);
    if (!match || (match[1] !== 'primary' && match[1] !== MY_ADDRESS)) return null;
    const body = isRecord(req.body) ? req.body : {};
    if (!match[2]) {
      if (req.method === 'POST') return { json: this.addEvent(body) };
      if (req.method !== 'GET') return null;
      const from = Date.parse(req.query.get('timeMin') ?? '') || 0;
      const to = Date.parse(req.query.get('timeMax') ?? '') || Infinity;
      const q = plain(req.query.get('q') ?? '')
        .split(/\s+/)
        .filter(Boolean);
      const items = this.events
        .filter((e) => instantOf(e.end) > from && instantOf(e.start) < to)
        .filter((e) => {
          const text = plain(
            [e.summary, e.description, e.location].filter((x) => typeof x === 'string').join(' '),
          );
          return q.every((w) => text.includes(w));
        })
        .sort((a, b) => instantOf(a.start) - instantOf(b.start));
      return { json: { items: items.slice(0, Number(req.query.get('maxResults') ?? '250')) } };
    }
    const event = this.events.find((e) => e.id === match[2]);
    if (!event) return { status: 404, json: { error: { message: 'Not Found' } } };
    if (req.method === 'GET') return { json: event };
    return req.method === 'PATCH' ? { json: Object.assign(event, body, { id: event.id }) } : null;
  }
}
