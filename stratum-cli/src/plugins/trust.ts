import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  readdirSync,
  lstatSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import Module from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { findConfigFile, GLOBAL_CONFIG_PATH, readConfigFile } from '../config/loader.js';
import { findWorktreeRoot } from '../config/paths.js';
import { PluginsConfigSchema, type PluginsConfig } from '../config/schema.js';
import { writeFileAtomic } from '../config/writer.js';

const decision = z.enum(['trusted', 'denied']);
type Decision = z.infer<typeof decision>;
const schema = z.object({
  schemaVersion: z.literal(1),
  projects: z.record(
    z.object({
      decision,
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      decidedAt: z.string().datetime(),
    }),
  ),
});

export interface ProjectPlugins {
  root: string;
  fingerprint: string;
  files: Map<string, string>;
  entries: PluginsConfig['entries'];
}
export interface TrustRequest {
  trustProject?: boolean;
  askTrust?: (project: ProjectPlugins) => Promise<Decision | 'skip'>;
  trustFile?: string;
}

export class TrustStore {
  constructor(readonly file = join(homedir(), '.stratum', 'trust.json')) {}
  private read(): z.infer<typeof schema> {
    if (!existsSync(this.file)) return { schemaVersion: 1, projects: {} };
    try {
      return schema.parse(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      throw new Error('Registro de confianza dañado. Revisa ' + this.file);
    }
  }
  verdict(project: ProjectPlugins) {
    const entry = this.read().projects[project.root];
    return entry?.fingerprint === project.fingerprint ? entry.decision : undefined;
  }
  save(project: ProjectPlugins, decision: Decision) {
    const data = this.read();
    data.projects[project.root] = {
      decision,
      fingerprint: project.fingerprint,
      decidedAt: new Date().toISOString(),
    };
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, JSON.stringify(data, null, 2));
  }
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function inside(root: string, file: string) {
  const rel = relative(root, file);
  return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
export function inspectProject(cwd: string): ProjectPlugins | undefined {
  const config = findConfigFile(cwd);
  const local = config && resolve(config) !== resolve(GLOBAL_CONFIG_PATH) ? config : null;
  const atCwd = ['plugins', 'commands'].some((name) => existsSync(join(cwd, '.stratum', name)));
  const root = realpathSync(atCwd ? cwd : local ? dirname(local) : findWorktreeRoot(cwd).worktree);
  if (root === realpathSync(homedir())) return;
  const section =
    local && realpathSync(dirname(local)) === root ? readConfigFile(local).plugins : undefined;
  const cfg = PluginsConfigSchema.parse(section ?? {});
  if (!cfg.enabled) return;
  const base = join(root, '.stratum');
  const files = new Map<string, string>();
  let size = 0;
  function visit(path: string) {
    const rel = relative(base, path).split(sep).join('/');
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !inside(base, realpathSync(path)))
      throw new Error('Enlace no permitido en plugins de proyecto: ' + rel);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name));
      return;
    }
    if (!stat.isFile() || /[\p{Cc}]/u.test(rel))
      throw new Error('Fichero no admitido: ' + JSON.stringify(rel));
    if ((size += stat.size) > 128 * 1024 * 1024 || files.size >= 20000)
      throw new Error('Los plugins del proyecto exceden 128 MiB o 20 000 ficheros.');
    files.set(rel, digest(readFileSync(path)));
  }
  for (const name of ['plugins', 'commands']) {
    const path = join(base, name);
    if (!existsSync(path)) continue;
    if (lstatSync(base).isSymbolicLink()) throw new Error('No se admite un enlace en .stratum');
    visit(path);
  }
  if (!files.size && !Object.keys(cfg.entries).length) return;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([section ?? null, ...files]))
    .digest('hex');
  return { root, files, fingerprint, entries: cfg.entries };
}

export async function allowed(project: ProjectPlugins, opts: TrustRequest) {
  if (opts.trustProject) return true;
  const store = new TrustStore(opts.trustFile);
  const saved = store.verdict(project);
  if (saved) return saved === 'trusted';
  const choice = (await opts.askTrust?.(project)) ?? 'skip';
  if (choice !== 'skip') store.save(project, choice);
  return choice === 'trusted';
}

export function projectEntries(project: ProjectPlugins, plugins: string) {
  const entries: PluginsConfig['entries'] = {};
  for (const [id, entry] of Object.entries(project.entries)) {
    if (entry.package)
      throw new Error('Instala los paquetes npm en tu perfil global con stratum plugin add.');
    if (!entry.path) {
      entries[id] = entry;
      continue;
    }
    const source = join(project.root, '.stratum', 'plugins');
    const target = resolve(project.root, entry.path);
    if (!inside(source, target))
      throw new Error('La ruta de ' + id + ' debe quedar dentro de .stratum/plugins/.');
    entries[id] = { ...entry, path: join(plugins, relative(source, target)) };
  }
  return entries;
}

/** Usa solo los bytes de la decisión. Un cambio posterior, incluido el de una
 * dependencia cargada de forma diferida, no altera una sesión ya abierta.
 * El filtro de imports delimita el árbol aprobado. No aísla el JS del proceso. */
export function projectCopy(project: ProjectPlugins) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stratum-plugins-')));
  const plugins = join(dir, 'plugins');
  let hook: ReturnType<typeof Module.registerHooks> | undefined;
  const dispose = () => {
    hook?.deregister();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    const entries = projectEntries(project, plugins);
    for (const [rel, hash] of project.files) {
      const bytes = readFileSync(join(project.root, '.stratum', rel));
      if (digest(bytes) !== hash)
        throw new Error('El proyecto ha cambiado desde la autorización. Vuelve a abrir la sesión.');
      const dest = join(dir, rel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, bytes, { flag: 'wx', mode: 0o600 });
    }
    if (existsSync(plugins)) {
      if (!Module.registerHooks)
        throw new Error(
          'Para plugins de proyecto hace falta Node con module.registerHooks (22.15+).',
        );
      const prefix = pathToFileURL(plugins + sep).href;
      hook = Module.registerHooks({
        resolve(specifier, context, next) {
          const result = next(specifier, context);
          if (!context.parentURL?.startsWith(prefix) || result.url.startsWith('node:'))
            return result;
          const parent = fileURLToPath(context.parentURL);
          const top = relative(plugins, parent).split(sep)[0]!;
          const boundary = dirname(parent) === plugins ? plugins : join(plugins, top);
          if (
            !result.url.startsWith('file:') ||
            !inside(boundary, realpathSync(fileURLToPath(result.url)))
          )
            throw new Error('El import sale del plugin de proyecto: ' + specifier);
          return result;
        },
      });
    }
    return { dir, plugins, entries, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}
