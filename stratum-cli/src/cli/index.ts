#!/usr/bin/env node
import { Command } from 'commander';
import { commandDefinitions } from './command-definitions.js';
import { cliVersion } from './version.js';

type CommandName = keyof typeof commandDefinitions;
const commands = {
  chat: () => import('./commands/chat.js').then((m) => m.chatCommand),
  run: () => import('./commands/run.js').then((m) => m.runCommand),
  memory: () => import('./commands/memory.js').then((m) => m.memoryCommand),
  skills: () => import('./commands/skills.js').then((m) => m.skillsCommand),
  sessions: () => import('./commands/sessions.js').then((m) => m.sessionsCommand),
  config: () => import('./commands/config.js').then((m) => m.configCommand),
  init: () => import('./commands/init.js').then((m) => m.initCommand),
  provider: () => import('./commands/provider.js').then((m) => m.providerCommand),
  mcp: () => import('./commands/mcp.js').then((m) => m.mcpCommand),
  logs: () => import('./commands/logs.js').then((m) => m.logsCommand),
  ssh: () => import('./commands/ssh.js').then((m) => m.sshCommand),
  incidents: () => import('./commands/incidents.js').then((m) => m.incidentsCommand),
  agents: () => import('./commands/agents.js').then((m) => m.agentsCommand),
  auditor: () => import('./commands/auditor.js').then((m) => m.auditorCommand),
  eval: () => import('./commands/eval.js').then((m) => m.evalCommand),
  stats: () => import('./commands/stats.js').then((m) => m.statsCommand),
  daemon: () => import('./commands/daemon.js').then((m) => m.daemonCommand),
  ps: () => import('./commands/ps.js').then((m) => m.psCommand),
  attach: () => import('./commands/attach.js').then((m) => m.attachCommand),
  detach: () => import('./commands/detach.js').then((m) => m.detachCommand),
  desktop: () => import('./commands/desktop.js').then((m) => m.desktopCommand),
  approvals: () => import('./commands/approvals.js').then((m) => m.approvalsCommand),
  plugin: () => import('./commands/plugin.js').then((m) => m.pluginCommand),
  box: () => import('./commands/box.js').then((m) => m.boxCommand),
  voice: () => import('./commands/voice.js').then((m) => m.voiceCommand),
  routines: () => import('./commands/routines.js').then((m) => m.routinesCommand),
  reminders: () => import('./commands/reminders.js').then((m) => m.remindersCommand),
  channels: () => import('./commands/channels.js').then((m) => m.channelsCommand),
  connectors: () => import('./commands/connectors.js').then((m) => m.connectorsCommand),
  watches: () => import('./commands/watches.js').then((m) => m.watchesCommand),
  doctor: () => import('./commands/doctor.js').then((m) => m.doctorCommand),
} satisfies Record<CommandName, () => Promise<Command>>;

const program = new Command();

program
  .name('stratum')
  .description('Extensible CLI agent powered by a ReAct loop')
  .version(cliVersion(), '-v, --version');

const [first, second] = process.argv.slice(2);
// Las fábricas solo declaran la interfaz. Commander sigue analizando los
// argumentos y generando la ayuda, incluidos alias y sugerencias.
const target = first === 'help' || first === '--' ? second : first;
const names = Object.keys(commandDefinitions) as CommandName[];
for (const name of names) {
  const definition = commandDefinitions[name]();
  const selected = definition.name() === target || definition.aliases().includes(target);
  const leafHelp =
    (name === 'chat' || name === 'run') &&
    process.argv.length === 4 &&
    (first === 'help' || second === '--help' || second === '-h');
  program.addCommand(selected && !leafHelp ? await commands[name]() : definition);
}

// Una config rota se explica con su mensaje (fichero, línea o clave), no con
// la traza: los comandos que no capturan `loadConfig()` llegan aquí.
await program.parseAsync().catch(async (err: unknown) => {
  const { ConfigError } = await import('../config/loader.js');
  const { SchemaVersionError } = await import('../config/schema-version.js');
  if (err instanceof ConfigError || err instanceof SchemaVersionError) {
    process.stderr.write(`Config error: ${err.message}\n`);
    process.exit(1);
  }
  throw err;
});
