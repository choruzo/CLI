import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';

export interface LocalReport {
  id: string;
  text: string;
}

export function archiveDirectory(cwd: string): string {
  const root = join(realpathSync(cwd), '.stratum');
  const dir = join(root, 'incidents');
  for (const path of [root, dir]) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw Error('Directorio de incidentes no seguro.');
  }
  return dir;
}

export function readLocalFile(path: string, limit = 128 * 1024): string {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > limit)
    throw Error('Fichero de incidente enlazado, inválido o demasiado grande.');
  const fd = openSync(path, 'r');
  try {
    const seen = fstatSync(fd);
    if (
      seen.dev !== info.dev ||
      seen.ino !== info.ino ||
      seen.nlink !== 1 ||
      !seen.isFile() ||
      seen.size > limit
    )
      throw Error('El fichero cambió durante la lectura.');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** Un solo barrido acotado para los dos índices del Markdown. Un informe
 * borrado durante el recorrido nunca impide leer los demás. */
export function recentReports(cwd: string, exclude?: string): LocalReport[] {
  try {
    const dir = archiveDirectory(cwd);
    const candidates = readdirSync(dir)
      .filter((n) => n !== exclude + '.md' && /^inc_\d{8}_[a-f0-9]{16}\.md$/.test(n))
      .map((name) => {
        try {
          const path = join(dir, name);
          const info = lstatSync(path);
          if (
            info.isFile() &&
            !info.isSymbolicLink() &&
            info.nlink === 1 &&
            info.size <= 128 * 1024
          )
            return { path, name, time: info.mtimeMs };
        } catch {
          /* borrado concurrente */
        }
      })
      .filter((row) => !!row)
      .sort((a, b) => b.time - a.time)
      .slice(0, 40);
    const result: LocalReport[] = [];
    for (const row of candidates) {
      try {
        result.push({ id: row.name.slice(0, -3), text: readLocalFile(row.path) });
      } catch {
        /* un informe inaccesible no invalida todo el archivo */
      }
    }
    return result;
  } catch {
    return [];
  }
}
