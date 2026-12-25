/**
 * La sintaxis de búsqueda de Gmail que un modelo usa de verdad, sobre los correos
 * del mundo falso: operadores, `OR`, `{a b}`, paréntesis, comillas y `-`. Un
 * operador que no se conoce no filtra: es preferible enseñar de más que dejar
 * al agente sin un correo que Gmail sí le daría.
 */
import { plain } from './world.js';

export interface SearchableMail {
  from: string;
  to: string;
  subject: string;
  body: string;
  at: number;
  unread: boolean;
  attachments: readonly string[];
}

type Match = (m: SearchableMail) => boolean;

const DAY = 86_400_000;
const UNIT_DAYS: Record<string, number> = { d: 1, m: 30, y: 365 };

const words = (s: string): string[] => plain(s).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Todas las palabras de `text`, en cualquier orden (como Gmail: palabras enteras). */
function hasWords(haystack: string, text: string): boolean {
  const have = new Set(words(haystack));
  return words(text).every((w) => have.has(w));
}

/** Una frase entre comillas: seguida y en orden. */
const hasPhrase = (haystack: string, text: string): boolean =>
  ` ${words(haystack).join(' ')} `.includes(` ${words(text).join(' ')} `);

/** Medianoche de Madrid (la batería vive en horario de invierno). */
function dateOf(value: string): number {
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
  if (!m) return /^\d{9,}$/.test(value) ? Number(value) * 1000 : NaN;
  return Date.parse(`${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}T00:00:00+01:00`);
}

function operator(name: string, value: string, now: number): Match {
  const has = value.startsWith('"') ? hasPhrase : hasWords;
  const text = value.replace(/^"|"$/g, '');
  const ago = /^(\d+)([dmy])$/.exec(text);
  const span = ago ? Number(ago[1]) * UNIT_DAYS[ago[2]!]! * DAY : NaN;
  switch (name) {
    case 'from':
      return (m) => has(m.from, text);
    case 'to':
      return (m) => has(m.to, text);
    case 'subject':
      return (m) => has(m.subject, text);
    case 'is':
      if (text === 'unread') return (m) => m.unread;
      if (text === 'read') return (m) => !m.unread;
      return () => text !== 'starred';
    case 'in':
      return () => /^(inbox|anywhere|all)$/i.test(text);
    case 'has':
      return (m) => text !== 'attachment' || m.attachments.length > 0;
    case 'newer_than':
      return (m) => Number.isNaN(span) || m.at >= now - span;
    case 'older_than':
      return (m) => Number.isNaN(span) || m.at < now - span;
    case 'after':
    case 'newer':
      return (m) => Number.isNaN(dateOf(text)) || m.at >= dateOf(text);
    case 'before':
    case 'older':
      return (m) => Number.isNaN(dateOf(text)) || m.at < dateOf(text);
    default:
      return () => true;
  }
}

export function gmailQuery(query: string, now: number): Match {
  const tokens = query.match(/-?[a-z_]+:"[^"]*"|-?"[^"]*"|-?[a-z_]+:\(|[(){}]|[^\s(){}]+/gi) ?? [];
  let i = 0;

  /** Hasta `end`: un grupo entre paréntesis (todos) o entre llaves (alguno). */
  const group = (end: string | null, any: boolean, prefix: string): Match => {
    const terms: Match[] = [];
    let or = false;
    while (i < tokens.length && tokens[i] !== end) {
      const token = tokens[i++]!;
      if (/^(OR|\|)$/.test(token)) {
        or = true;
        continue;
      }
      if (token === 'AND') continue;
      const next = term(token, prefix);
      const last = terms.at(-1);
      if (or && last) terms[terms.length - 1] = (m) => last(m) || next(m);
      else terms.push(next);
      or = false;
    }
    i++;
    return (m) => (any && terms.length > 0 ? terms.some((t) => t(m)) : terms.every((t) => t(m)));
  };

  const term = (token: string, prefix: string): Match => {
    if (token.length > 1 && token.startsWith('-')) {
      const inner = term(token.slice(1), prefix);
      return (m) => !inner(m);
    }
    if (token === '(') return group(')', false, prefix);
    if (token === '{') return group('}', true, prefix);
    const op = /^([a-z_]+):(.*)$/i.exec(token);
    if (op) {
      // `from:(ana luis)`: el operador vale para todo el grupo.
      if (op[2] === '(') return group(')', false, op[1]!.toLowerCase());
      return operator(op[1]!.toLowerCase(), op[2]!, now);
    }
    if (prefix) return operator(prefix, token, now);
    const all = (m: SearchableMail): string => `${m.from} ${m.to} ${m.subject} ${m.body}`;
    return token.startsWith('"') ? (m) => hasPhrase(all(m), token) : (m) => hasWords(all(m), token);
  };
  return group(null, false, '');
}
