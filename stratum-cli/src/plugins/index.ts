/**
 * Punto de entrada único de los plugins (PL1): de la config y los flags a un
 * `PluginHost` con lo que se pudo cargar y el porqué de lo que no. Nunca lanza:
 * un plugin roto no impide arrancar, queda en el informe.
 *
 * La config global define los límites. El proyecto solo aporta plugins
 * después de comprobar el consentimiento para su huella.
 */
import {
  TrustStore,
  projectEntries,
  allowed,
  inspectProject,
  projectCopy,
  type TrustRequest,
} from './trust.js';
import { basename, relative } from 'node:path';
import { validatePluginExport } from './load-module.js';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { GLOBAL_CONFIG_PATH, readConfigFile, validateConfigLayer } from '../config/loader.js';
import { findWorktreeRoot } from '../config/paths.js';
import type { PluginsConfig, StratumConfig } from '../config/schema.js';
import { PluginsConfigSchema } from '../config/schema.js';
import { getLogger } from '../logging/index.js';
import { configDirOf, discoverPlugins } from './discover.js';
import { PluginHost } from './host.js';
import { loadPluginModule } from './load-module.js';

export { PluginHost } from './host.js';
export type { PluginReport, VetoRequest, PluginVeto } from './host.js';

const log = getLogger('plugins');

export interface LoadPluginsOptions extends TrustRequest {
  /** Directorio de la sesión (rutas relativas de `--plugin`, `project.cwd`). */
  cwd: string;
  /** Config ya cargada (fusionada): solo se mira qué ids declara el proyecto. */
  config: StratumConfig;
  /** `--no-plugins`. */
  disabled?: boolean;
  /** `--plugin <ruta>` (repetible). */
  paths?: readonly string[];
  /** Versión de Stratum que ve el plugin. */
  version?: string;
  /** Inyectables para tests. */
  globalConfigPath?: string;
  /** `null` no recorre ningún directorio. */
  pluginsDir?: string | null;
  refresh?: { target?: { entry: string; id: string }; trustedFingerprint?: string };
}

/** Opciones de carga que deciden quien aloja la sesión (flags de `run`/`chat`). */
export interface PluginLoadRequest extends TrustRequest {
  disabled?: boolean;
  paths?: readonly string[];
}

export function defaultPluginsDir(): string {
  return join(homedir(), '.stratum', 'plugins');
}

/** La sección `plugins` de la config global, validada; los defaults si no hay. */
function globalPluginsConfig(path: string): PluginsConfig {
  if (!existsSync(path)) return PluginsConfigSchema.parse({});
  return validateConfigLayer(path, readConfigFile(path), path).plugins;
}

/** ¿El Node que corre quita tipos de TypeScript de forma nativa? */
function nodeStripsTypes(): boolean {
  return Boolean((process.features as { typescript?: unknown }).typescript);
}

export async function loadPlugins(opts: LoadPluginsOptions): Promise<PluginHost> {
  const globalPath = opts.globalConfigPath ?? GLOBAL_CONFIG_PATH;
  let global: PluginsConfig;
  try {
    global = globalPluginsConfig(globalPath);
  } catch (err) {
    // `loadConfig` ya habría fallado con esta config; aquí, por si se llama sola.
    log.warn('global plugins config unreadable', { err });
    const host = PluginHost.empty(false);
    host.noteSkipped({
      source: 'config',
      reason: `la config global no es válida: ${err instanceof Error ? err.message : String(err)}`,
    });
    return host;
  }
  if (opts.disabled || !global.enabled) return PluginHost.empty(false);

  const host = new PluginHost(
    {
      hookTimeoutMs: global.hookTimeoutMs,
      setupTimeoutMs: global.setupTimeoutMs,
      batchTimeoutMs: global.batchTimeoutMs,
    },
    {
      cwd: opts.cwd,
      worktree: findWorktreeRoot(opts.cwd).worktree,
      version: opts.version ?? '',
      redactions: opts.config.tools?.redaction?.extraPatterns,
    },
  );

  // `STRATUM_NO_PLUGINS=1` (tests, evals) no carga los plugins del usuario: ni
  // su config global ni su `~/.stratum/plugins/`. Lo explícito sí: `--plugin` y
  // una config o un directorio que se pasen a propósito.
  const userPlugins = process.env.STRATUM_NO_PLUGINS !== '1';
  const globalEntries = userPlugins || opts.globalConfigPath !== undefined ? global.entries : {};
  const pluginsDir =
    opts.pluginsDir !== undefined ? opts.pluginsDir : userPlugins ? defaultPluginsDir() : null;
  const projectOnlyIds = Object.keys(opts.config.plugins?.entries ?? {}).filter(
    (id) => !(id in global.entries),
  );
  let project: ReturnType<typeof projectCopy> | undefined;
  let root: string | undefined;
  if (
    !opts.refresh?.target &&
    (userPlugins || opts.trustFile || opts.trustProject || opts.refresh?.trustedFingerprint)
  ) {
    try {
      const inspection = inspectProject(opts.cwd);
      if (inspection) {
        root = inspection.root;
        if (
          await allowed(inspection, {
            ...opts,
            trustProject: opts.refresh
              ? opts.refresh.trustedFingerprint === inspection.fingerprint
              : opts.trustProject,
          })
        ) {
          host.projectFingerprint = inspection.fingerprint;
          if (opts.trustProject || opts.refresh?.trustedFingerprint === inspection.fingerprint)
            host.temporaryTrust = inspection.fingerprint;
          project = projectCopy(inspection);
          host.releaseProject = project.dispose;
        } else
          host.noteSkipped({
            source: 'project',
            entry: root,
            reason: 'Plugins y comandos de proyecto sin autorización. Usa stratum plugin trust.',
          });
      }
    } catch (error) {
      host.noteSkipped({ source: 'project', reason: String(error) });
    }
  }
  const discovery = discoverPlugins({
    flagPaths: opts.paths ?? [],
    globalEntries,
    globalConfigDir: configDirOf(globalPath),
    pluginsDir,
    projectOnlyIds: root ? [] : projectOnlyIds,
    cwd: opts.cwd,
    typescript: nodeStripsTypes(),
  });
  if (project) {
    const local = discoverPlugins({
      flagPaths: [],
      globalEntries: project.entries,
      globalConfigDir: project.dir,
      pluginsDir: project.plugins,
      projectOnlyIds: [],
      cwd: opts.cwd,
      typescript: nodeStripsTypes(),
    });
    const original = (path: string) => join(root!, '.stratum', relative(project!.dir, path));
    for (const c of local.candidates) {
      if (c.expectedId && discovery.disabled.has(c.expectedId)) continue;
      discovery.candidates.push({ ...c, source: 'project', requireId: c.source === 'config' });
    }
    for (const skip of local.skipped)
      discovery.skipped.push({
        ...skip,
        source: 'project',
        entry: skip.entry ? original(skip.entry) : root,
      });
  }
  for (const skip of discovery.skipped) host.noteSkipped(skip);

  const entries = new Map<string, string>();
  for (const candidate of discovery.candidates) {
    const target = opts.refresh?.target;
    if (target && candidate.entry !== target.entry) continue;
    const originalEntry =
      candidate.source === 'project'
        ? join(root!, '.stratum', relative(project!.dir, candidate.entry))
        : candidate.entry;
    const loaded = candidate.declarative
      ? validatePluginExport({
          id: candidate.expectedId ?? basename(candidate.entry),
          apiVersion: 1,
          setup: () => undefined,
        })
      : await loadPluginModule(candidate.entry, !!opts.refresh && candidate.source !== 'project');
    if (!loaded.ok) {
      host.noteSkipped({
        source: candidate.source,
        ...(candidate.expectedId ? { id: candidate.expectedId } : {}),
        entry: originalEntry,
        reason: loaded.reason,
      });
      continue;
    }
    const { plugin } = loaded;
    const skip = (reason: string): void =>
      host.noteSkipped({ source: candidate.source, id: plugin.id, entry: originalEntry, reason });
    if (target && plugin.id !== target.id) {
      skip('El id del plugin ha cambiado. Usa /plugins reload.');
      continue;
    }
    if (
      (candidate.source === 'config' || candidate.requireId) &&
      candidate.expectedId !== plugin.id
    ) {
      skip(
        `el plugin se llama "${plugin.id}" y la config lo declara como "${candidate.expectedId}"`,
      );
      continue;
    }
    if (candidate.source !== 'flag' && discovery.disabled.has(plugin.id)) {
      skip('desactivado en la config');
      continue;
    }
    const first = entries.get(plugin.id);
    if (first !== undefined) {
      if (first !== candidate.entry) skip(`id duplicado: ya se cargó desde ${first}`);
      continue;
    }
    entries.set(plugin.id, candidate.entry);
    await host.add(plugin, {
      source: candidate.source,
      entry: originalEntry,
      folder: candidate.folder,
      options: candidate.options,
    });
  }
  if (!opts.refresh?.target && (userPlugins || opts.globalConfigPath))
    host.addTemplates(join(configDirOf(globalPath), 'commands'), 'user');
  if (project) host.addTemplates(join(project.dir, 'commands'), 'project');
  return host;
}

/** Catálogos de skills y perfiles. Listar nunca importa código ni pide confianza. */
export function pluginResourceRoots(cwd?: string): string[] {
  if (process.env.STRATUM_NO_PLUGINS === '1') return [];
  const roots = new Set<string>();
  try {
    const config = globalPluginsConfig(GLOBAL_CONFIG_PATH);
    if (!config.enabled) return [];
    const common = {
      flagPaths: [],
      cwd: cwd ?? homedir(),
      projectOnlyIds: [],
      typescript: nodeStripsTypes(),
    };
    const global = discoverPlugins({
      ...common,
      globalEntries: config.entries,
      globalConfigDir: configDirOf(GLOBAL_CONFIG_PATH),
      pluginsDir: defaultPluginsDir(),
    });
    for (const c of global.candidates) if (c.folder) roots.add(c.folder);
    const local = cwd ? inspectProject(cwd) : undefined;
    if (local && new TrustStore().verdict(local) === 'trusted') {
      const pluginsDir = join(local.root, '.stratum', 'plugins');
      const discovery = discoverPlugins({
        ...common,
        globalEntries: projectEntries(local, pluginsDir),
        globalConfigDir: local.root,
        pluginsDir,
      });
      for (const c of discovery.candidates)
        if (c.folder && c.expectedId && !global.disabled.has(c.expectedId)) roots.add(c.folder);
    }
  } catch (error) {
    log.warn('plugin resources skipped', { error });
  }
  return [...roots];
}
