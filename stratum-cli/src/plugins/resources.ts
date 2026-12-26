import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { splitFrontmatter } from '../agent/frontmatter.js';
import type { PluginAPI } from './api.js';

/** Las plantillas son texto, no ejecutan el shell ni reinterpretan los argumentos. */
export function registerMarkdown(
  dir: string,
  api: Pick<PluginAPI, 'registerCommand'>,
  warn: (text: string) => void,
) {
  if (!existsSync(dir)) return;
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .sort();
  } catch {
    warn('No se puede leer ' + dir);
    return;
  }
  for (const file of files) {
    try {
      const { body, frontmatter } = splitFrontmatter(readFileSync(join(dir, file), 'utf8'));
      const template = body.trim();
      const name = basename(file, '.md');
      if (!template) throw new Error('Plantilla vacía');
      api.registerCommand(name, {
        description: typeof frontmatter.description === 'string' ? frontmatter.description : name,
        handler: (args) => ({
          prompt: template.includes('$ARGUMENTS')
            ? template.replaceAll('$ARGUMENTS', () => args)
            : [template, args].filter(Boolean).join('\n\n'),
        }),
      });
    } catch {
      warn('Comando Markdown inválido: ' + file);
    }
  }
}
