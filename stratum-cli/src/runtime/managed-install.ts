import { execa } from 'execa';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeFileAtomic } from '../config/writer.js';
import { renameWithRetry } from '../tools/fs/file-io.js';

export const MARKER_FILE = '.stratum-install.json';
export const NPM_TIMEOUT_MS = 5 * 60_000;
const STALE_LEFTOVER_MS = 60 * 60_000;

export interface InstallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  runNpm?: (spec: string, prefix: string, args: string[]) => Promise<void>;
}
/**
 * Borra restos de instalaciones de procesos que murieron: carpetas de staging
 * y papeleras de más de una hora. Best-effort: en Windows una papelera con
 * ficheros aún abiertos no se puede borrar y se reintenta la próxima vez.
 */
function sweepLeftovers(root: string): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith('.staging-') && !name.startsWith('.trash-')) continue;
    const p = join(root, name);
    try {
      if (now - statSync(p).mtimeMs < STALE_LEFTOVER_MS) continue;
      rmSync(p, { recursive: true, force: true });
    } catch {
      /* se reintenta en la próxima instalación */
    }
  }
}

/** Prepara fuera del destino. Solo publica una instalación validada con marcador. */
export async function managedInstall(
  kind: 'mcp' | 'plugin',
  root: string,
  segment: string,
  spec: string,
  opts: InstallOptions,
  validate: (staging: string) => object,
  alreadyInstalled: () => boolean,
  onLog?: (line: string) => void,
): Promise<boolean> {
  mkdirSync(root, { recursive: true });
  sweepLeftovers(root);
  const dir = join(root, segment);
  const staging = join(
    root,
    `.staging-${segment}-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  const timeoutMs = opts.timeoutMs ?? NPM_TIMEOUT_MS;

  try {
    mkdirSync(staging, { recursive: true });
    // package.json mínimo para aislar la instalación (npm no escala al padre).
    writeFileAtomic(
      join(staging, 'package.json'),
      JSON.stringify({ name: `stratum-${kind}-${segment}`, private: true }, null, 2),
    );

    onLog?.(`Instalando '${spec}' en ${dir} ...`);
    const args = [
      'install',
      spec,
      '--prefix',
      staging,
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
    ];
    if (kind === 'plugin') args.push('--ignore-scripts', '--package-lock=true', '--no-bin-links');
    try {
      if (opts.runNpm) {
        await opts.runNpm(spec, staging, args);
      } else {
        await execa('npm', args, {
          cwd: staging,
          timeout: timeoutMs,
          cancelSignal: opts.signal,
          forceKillAfterDelay: 2000,
        });
      }
    } catch (err) {
      const e = err as { timedOut?: boolean; isCanceled?: boolean; shortMessage?: string };
      if (e.timedOut) {
        throw new Error(
          `npm install de '${spec}' superó ${Math.round(timeoutMs / 1000)} s y se abortó.`,
        );
      }
      if (e.isCanceled) throw new Error(`Instalación de '${spec}' cancelada.`);
      throw new Error(`npm install de '${spec}' falló: ${e.shortMessage ?? String(err)}`);
    }

    const marker = validate(staging);
    writeFileAtomic(join(staging, MARKER_FILE), JSON.stringify(marker, null, 2));
    return promote(staging, dir, segment, root, alreadyInstalled);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Sustituye `dir` por `staging`. Devuelve `false` si se descartó `staging`
 * porque otro proceso terminó antes la misma instalación. Si `dir` no se puede
 * apartar (Windows con el server en ejecución), la instalación anterior queda
 * intacta y se lanza.
 */
function promote(
  staging: string,
  dir: string,
  segment: string,
  root: string,
  alreadyInstalled: () => boolean,
): boolean {
  if (!existsSync(dir)) {
    try {
      renameWithRetry(staging, dir);
      return true;
    } catch (err) {
      // Otro proceso promovió entre medias: vale si es la misma instalación.
      if (alreadyInstalled()) return false;
      throw err;
    }
  }
  if (alreadyInstalled()) return false;

  const trash = join(root, `.trash-${segment}-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    renameWithRetry(dir, trash);
  } catch (err) {
    throw new Error(
      `No se pudo reemplazar la instalación de '${segment}' en ${dir}: ` +
        `${(err as Error).message}. ¿Está el paquete en uso por otra sesión de Stratum? ` +
        'Ciérrala y repite la instalación.',
    );
  }
  try {
    renameWithRetry(staging, dir);
  } catch (err) {
    // Devolver la instalación anterior a su sitio antes de fallar.
    try {
      renameWithRetry(trash, dir);
    } catch {
      /* queda en la papelera; sin carpeta, el siguiente arranque reinstala */
    }
    throw err;
  }
  rmSync(trash, { recursive: true, force: true, maxRetries: 3 });
  return true;
}
