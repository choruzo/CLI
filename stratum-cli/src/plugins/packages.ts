import {
  existsSync,
  readFileSync,
  readdirSync,
  lstatSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { join, basename, relative, isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PLUGIN_ID_RE } from '../config/schema.js';
import { managedInstall, MARKER_FILE, type InstallOptions } from '../runtime/managed-install.js';
import { PLUGIN_API_VERSION } from './api.js';

const markerSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('plugin'),
  id: z.string().regex(PLUGIN_ID_RE),
  package: z.string(),
  version: z.string().min(1),
  integrity: z.string().regex(/^sha(?:1|256|384|512)-[a-zA-Z0-9+/=]+$/),
  installedAt: z.string(),
});
export type InstalledPlugin = z.infer<typeof markerSchema>;

// Un nombre npm, opcionalmente con scope y versión o etiqueta. Nunca flags,
// alias de npm, directorios, URL, repositorios ni tarballs.
export function packageSpec(spec: string) {
  const match =
    /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@[a-zA-Z0-9*~^][a-zA-Z0-9*~^.+-]*)?$/.exec(
      spec,
    );
  if (!match) throw new Error('Indica un paquete npm, por ejemplo stratum-plugin-jira@1.2.0.');
  const name = match[1]!;
  const id = basename(name).replace(/^stratum-plugin-/, '');
  if (!PLUGIN_ID_RE.test(id))
    throw new Error('El nombre del paquete no da un id de plugin válido.');
  return { name, id };
}

export function readManifest(folder: string) {
  const path = join(folder, 'package.json');
  if (!existsSync(path)) return {};
  const data = JSON.parse(readFileSync(path, 'utf8'));
  const version = data.stratum?.apiVersion;
  if (
    version !== undefined &&
    (!Number.isSafeInteger(version) || version < 1 || version > PLUGIN_API_VERSION)
  )
    throw new Error('Versión de API de plugin incompatible en package.json: ' + String(version));
  if (
    data.stratum?.plugin !== undefined &&
    (typeof data.stratum.plugin !== 'string' || !data.stratum.plugin.trim())
  )
    throw new Error('stratum.plugin inválido en package.json');
  return data as {
    name?: string;
    version?: string;
    stratum?: { plugin?: string; apiVersion?: number };
    main?: string;
  };
}

export function installedPackage(dir: string) {
  try {
    if (lstatSync(dir).isSymbolicLink()) return;
    const marker = markerSchema.parse(JSON.parse(readFileSync(join(dir, MARKER_FILE), 'utf8')));
    const { name, id } = packageSpec(marker.package);
    if (id !== basename(dir) || id !== marker.id) return;
    const folder = join(dir, 'node_modules', name);
    if (relative(realpathSync(dir), realpathSync(folder)) !== relative(dir, folder)) return;
    const data = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
    if (data.name !== name || data.version !== marker.version) return;
    return { marker, folder };
  } catch {
    return;
  }
}
export function listInstalled(root: string): InstalledPlugin[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort()
    .flatMap((name) => installedPackage(join(root, name))?.marker ?? []);
}
export async function installPlugin(
  root: string,
  spec: string,
  opts: InstallOptions & { update?: boolean } = {},
) {
  const { name, id } = packageSpec(spec);
  const dir = join(root, id);
  const check = () => {
    const current = installedPackage(dir);
    if (existsSync(dir) && (!current || packageSpec(current.marker.package).name !== name))
      throw new Error('La carpeta ya pertenece a otro plugin: ' + dir);
    if (current && !opts.update) throw new Error('Ya instalado. Usa stratum plugin update ' + id);
    if (!current && opts.update) throw new Error('El plugin ya no está instalado: ' + id);
    return false;
  };
  check();
  await managedInstall(
    'plugin',
    root,
    id,
    spec,
    opts,
    (staging) => {
      const folder = join(staging, 'node_modules', name);
      const pkg = readManifest(folder);
      const lock = JSON.parse(readFileSync(join(staging, 'package-lock.json'), 'utf8'));
      const record = lock.packages?.['node_modules/' + name];
      if (pkg.name !== name || !pkg.version || record?.version !== pkg.version || record.link)
        throw new Error('El paquete no coincide con su registro de npm.');
      const entry = pkg.stratum?.plugin ?? pkg.main;
      if (entry) {
        const path = resolve(folder, entry);
        const rel = relative(realpathSync(folder), realpathSync(path));
        if (!rel || rel.startsWith('..') || isAbsolute(rel) || !lstatSync(path).isFile())
          throw new Error('Entry de plugin inválido.');
      } else if (
        !['index.js', 'index.mjs', 'skills', 'commands', 'agents'].some((f) =>
          existsSync(join(folder, f)),
        )
      )
        throw new Error('El paquete no contiene un plugin ni recursos.');
      return markerSchema.parse({
        schemaVersion: 1,
        kind: 'plugin',
        id,
        package: spec,
        version: pkg.version,
        integrity: record.integrity,
        installedAt: new Date().toISOString(),
      });
    },
    check,
  );
  return installedPackage(dir)!.marker;
}
export function removePlugin(root: string, id: string) {
  const dir = join(root, id);
  if (!PLUGIN_ID_RE.test(id) || !installedPackage(dir))
    throw new Error('No hay instalación gestionada de ' + id);
  const trash = join(root, '.trash-' + randomUUID());
  renameSync(dir, trash);
  rmSync(trash, { recursive: true, force: true, maxRetries: 3 });
}
