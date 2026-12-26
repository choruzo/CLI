import { watch, existsSync, type FSWatcher } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { GLOBAL_CONFIG_PATH, findConfigFile } from '../config/loader.js';
import { findWorktreeRoot } from '../config/paths.js';
import {
  defaultPluginsDir,
  loadPlugins,
  type LoadPluginsOptions,
  type PluginHost,
} from './index.js';
import { TrustStore, type TrustRequest } from './trust.js';

export async function prepareReload(
  host: PluginHost,
  opts: LoadPluginsOptions,
  id?: string,
  askTrust?: TrustRequest['askTrust'],
) {
  if (opts.disabled) throw new Error('Plugins desactivados con --no-plugins.');
  const current = host.report().loaded.find((p) => p.id === id);
  if (id && !current) throw new Error('Plugin no cargado: ' + id);
  // Los recursos del proyecto comparten una única huella y copia verificada.
  const target = current?.source === 'project' ? undefined : current;
  const next = await loadPlugins({
    ...opts,
    trustProject: false,
    askTrust,
    refresh: {
      target,
      trustedFingerprint: host.temporaryTrust,
    },
  });
  const report = next.report();
  // Desactivar globalmente retira también las contribuciones de la sesión.
  // Una configuración ilegible se puede corregir y reintentar sin perder el host.
  if (!report.enabled && report.skipped.length) {
    await next.dispose('discarded');
    for (const skip of report.skipped) host.noteSkipped(skip);
    throw new Error(report.skipped[0]!.reason);
  }
  return { next, target: report.enabled ? target?.id : undefined };
}

export function watchPlugins(
  host: PluginHost,
  opts: LoadPluginsOptions,
  changed: () => void,
  failed: (msg: string) => void,
) {
  const handles: FSWatcher[] = [];
  const global = opts.globalConfigPath ?? GLOBAL_CONFIG_PATH;
  const local = findConfigFile(opts.cwd);
  const roots = new Set([opts.cwd, findWorktreeRoot(opts.cwd).worktree]);
  if (local && local !== global) roots.add(dirname(local));
  const paths = new Set([
    global,
    new TrustStore(opts.trustFile).file,
    join(dirname(global), 'commands'),
  ]);
  if (opts.pluginsDir !== null) paths.add(opts.pluginsDir ?? defaultPluginsDir());
  for (const root of roots) {
    paths.add(join(root, '.stratumrc.json'));
    for (const dir of ['plugins', 'commands']) paths.add(join(root, '.stratum', dir));
  }
  for (const path of opts.paths ?? []) paths.add(resolve(opts.cwd, path));
  for (const p of host.report().loaded) if (p.source !== 'project') paths.add(p.entry);
  for (const path of host.resourceRoots) if (!path.includes('stratum-plugins-')) paths.add(path);
  // Si el directorio todavía no existe, vigilar solo su creación en el padre.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(changed, 350);
  };
  for (const path of paths) {
    let base = path;
    while (!existsSync(base) && dirname(base) !== base) base = dirname(base);
    try {
      const tree = base === path && !/\.(?:[cm]?[jt]s|json)$/i.test(path);
      if (!tree && base === path) base = dirname(path);
      const watcher = watch(base, { persistent: false, recursive: tree }, (_, file) => {
        if (!file) return schedule();
        if (file.split(/[\\/]/).some((s) => s === 'node_modules' || s === '.git')) return;
        const rel = relative(resolve(base, file), path);
        if (tree || !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)))
          schedule();
      });
      handles.push(watcher);
      watcher.on('error', (e) => failed(e.message));
    } catch (error) {
      failed(String(error));
    }
  }
  return () => {
    clearTimeout(timer);
    for (const w of handles) w.close();
  };
}
