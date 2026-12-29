import type { StratumConfig } from '../config/schema.js';
import { redactText } from './redact-output.js';

/** Redacción antes de recortar, también dentro de cadenas que después irán en JSON. */
export function cleanText(text: string, config: StratumConfig): string {
  const mask = (_match: string, prefix: string, value: string) => {
    const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : '';
    return prefix + quote + '[redacted: credential]' + quote;
  };
  // Cabeceras de varias palabras (incluidas las cookies separadas por ;),
  // cadenas entrecomilladas y credenciales cortas sin prefijo reconocible.
  const clean = redactText(text, config)
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\n' || c === '\t' ? c : ''))
    .replace(
      /(\b(?:authorization|cookie|set-cookie)["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\r\n"']+)/gi,
      mask,
    )
    .replace(
      /(\b(?:password|passwd|(?:client[_-]?)?secret|(?:(?:access|refresh)[_-]?)?token|api[_-]?key)["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\[redacted: [^\]\n]*\]|[^\s,;"'}]+)/gi,
      mask,
    )
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted: credential]@');
  return redactText(clean, config);
}
