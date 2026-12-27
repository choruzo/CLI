import { installPlugin, removePlugin, listInstalled } from '../../plugins/packages.js';
import { defaultPluginsDir, loadPlugins } from '../../plugins/index.js';
import { inspectProject, TrustStore } from '../../plugins/trust.js';
import { describeProject } from '../plugin-trust.js';
import { commandDefinitions } from '../command-definitions.js';
import { Command } from 'commander';
import { loadConfig } from '../../config/loader.js';
import { formatPluginsReport, pluginsToJson } from '../../plugins/report.js';
import { cliVersion } from '../version.js';

/**
 * `stratum plugin list`: qué plugins cargaría una sesión aquí y por qué no los
 * demás. Carga de verdad (corre el `setup` de cada uno, como al abrir una
 * sesión) y los cierra al terminar.
 */
const pluginList = new Command('list')
  .description('List the plugins a session would load here, and why the others are skipped')
  .option('--trust-project-plugins', 'trust project plugins for this invocation only')
  .option('--json', 'output as JSON')
  .option(
    '--plugin <path>',
    'also load this plugin file or folder (repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .action(async (opts: { json?: boolean; plugin?: string[]; trustProjectPlugins?: boolean }) => {
    const cwd = process.cwd();
    const plugins = await loadPlugins({
      cwd,
      config: loadConfig(cwd),
      version: cliVersion(),
      paths: opts.plugin ?? [],
      trustProject: opts.trustProjectPlugins,
    });
    const report = plugins.report();
    await plugins.dispose('closed');
    process.stdout.write(`${opts.json ? pluginsToJson(report) : formatPluginsReport(report)}\n`);
  });

async function operation(action: () => Promise<string> | string) {
  try {
    process.stdout.write((await action()) + '\n');
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  }
}

export const pluginCommand = commandDefinitions.plugin()
  .addCommand(pluginList);
pluginCommand
  .command('add <spec>')
  .description('Install an npm plugin without lifecycle scripts')
  .action((spec: string) =>
    operation(async () => {
      const p = await installPlugin(defaultPluginsDir(), spec);
      return 'Instalado ' + p.id + ' ' + p.version + '. Disponible al abrir otra sesión.';
    }),
  );
pluginCommand
  .command('remove <id>')
  .description('Remove a managed plugin')
  .action((id: string) =>
    operation(() => {
      removePlugin(defaultPluginsDir(), id);
      return 'Eliminado ' + id;
    }),
  );
pluginCommand
  .command('update [id]')
  .description('Update managed plugins within their requested versions')
  .action((id?: string) =>
    operation(async () => {
      const root = defaultPluginsDir();
      const targets = listInstalled(root).filter((p) => !id || id === p.id);
      if (!targets.length) throw new Error('No hay plugins gestionados que coincidan.');
      const results: string[] = [];
      for (const p of targets) {
        const next = await installPlugin(root, p.package, { update: true });
        results.push(p.id + ' ' + p.version + ' → ' + next.version);
      }
      return results.join('\n');
    }),
  );
for (const name of ['trust', 'untrust']) {
  pluginCommand
    .command(name)
    .description(
      name === 'trust'
        ? 'Trust this exact version of project plugins'
        : 'Deny this version of project plugins',
    )
    .action(() =>
      operation(() => {
        const project = inspectProject(process.cwd());
        if (!project) throw new Error('No hay plugins ni comandos de proyecto.');
        new TrustStore().save(project, name === 'trust' ? 'trusted' : 'denied');
        return (
          describeProject(project) +
          '\n' +
          (name === 'trust' ? 'Confianza guardada.' : 'Confianza revocada.') +
          ' Se aplica a las sesiones nuevas.'
        );
      }),
    );
}
