import { lstatSync, realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { classifySensitivePath } from '../../tools/guards.js';

const excluded = new Set([
  'node_modules',
  '.git',
  '.stratum',
  'dist',
  'dist-desktop',
  'coverage',
  'build',
  'target',
  '.next',
  '.turbo',
  '__pycache__',
  'venv',
  '.venv',
]);
const slash = (value: string) => value.replace(/\\/g, '/');
const allowed = (name: string) =>
  !/[\p{Cc}"]/u.test(name) &&
  !name.split('/').some((s) => s === '..' || excluded.has(s)) &&
  !classifySensitivePath(name);

/** Solo nombres. No sigue enlaces, no abre archivos y cede el hilo entre directorios. */
export async function listReferenceFiles(cwd: string, signal: AbortSignal): Promise<string[]> {
  const result: string[] = [];
  const dirs = [''];
  for (let i = 0; i < dirs.length && i < 1500 && result.length < 10000; i++) {
    if (signal.aborted) return [];
    const dir = dirs[i]!;
    const entries = await readdir(join(cwd, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (signal.aborted) return [];
      if (entry.isSymbolicLink() || excluded.has(entry.name) || /[\p{Cc}"\\]/u.test(entry.name))
        continue;
      const name = dir ? dir + '/' + entry.name : entry.name;
      if (entry.isDirectory() && dirs.length < 1500) dirs.push(name);
      if (entry.isFile() && allowed(name)) result.push(name);
      if (result.length >= 10000) break;
    }
  }
  return result;
}

export function referenceAtEnd(input: string): string | null {
  const match = /(?:^|\s)@("[^"\n]*|[^\s"@]*)$/.exec(input);
  return match ? match[1]! : null;
}

export function referenceMatches(files: readonly string[], query: string) {
  const needle = slash(query.replace(/^"/, '')).replace(/^\.\//, '').toLowerCase();
  const score = (path: string) => {
    const lower = path.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    if (lower === needle || base === needle) return 0;
    if (base.startsWith(needle)) return 1;
    return lower.startsWith(needle) ? 2 : 3;
  };
  return files
    .filter((p) => p.toLowerCase().includes(needle))
    .sort((a, b) => score(a) - score(b) || a.length - b.length || a.localeCompare(b))
    .slice(0, 30)
    .map((path) => ({
      name: '@' + (/[\s@]|[.,;:!?)\]]$/.test(path) ? '"' + path + '"' : './' + path),
      description: 'fichero',
      hasArgs: true,
      file: true,
    }));
}

export function completeReference(input: string, selected: string): string {
  const query = referenceAtEnd(input);
  return query === null ? input : input.slice(0, input.length - query.length - 1) + selected + ' ';
}

/** Las referencias nombran rutas, nunca inyectan el contenido. El modelo lee
 * con read_file y se mantienen las guardas, la redacción y los vetos de PL1. */
export function withFileReferences(input: string, cwd = process.cwd()): string {
  if (!input.includes('@')) return input;
  const paths = new Set<string>();
  let inspected = 0;
  let root: string | undefined;
  for (const match of input.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|([^\s"@]+))/g)) {
    if (++inspected > 64) break;
    const path = slash(match[1] ?? match[2]!.replace(/[.,;:!?)\]]+$/, '')).replace(/^\.\//, '');
    if (!path || /^(?:\/|[a-z]:)/i.test(path) || !allowed(path)) continue;
    try {
      const file = resolve(cwd, path);
      root ??= realpathSync(cwd);
      const rel = slash(relative(root, realpathSync(file)));
      if (!rel || isAbsolute(rel) || !allowed(rel) || !lstatSync(file).isFile()) continue;
      paths.add(rel);
      if (paths.size >= 12) break;
    } catch {
      /* Un paquete, un perfil o una ruta inexistente quedan como texto. */
    }
  }
  if (!paths.size) return input;
  return (
    input +
    '\n\nReferenced project files (use read_file to inspect them): ' +
    JSON.stringify([...paths])
  );
}
