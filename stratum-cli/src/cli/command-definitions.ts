import { Command } from 'commander';

// Superficie pública de los comandos raíz. Cada fábrica crea una instancia
// nueva para que la ayuda no comparta estado con acciones ni subcomandos.
export const commandDefinitions = {
  chat: () =>
    new Command('chat')
      .description('Start an interactive REPL session with the agent')
      .option('--provider <name>', 'use a specific provider from config')
      .option('--model <id>', 'start with a specific model of the provider (this session only)')
      .option('--daemon', 'host this code session in stratumd and connect as an interactive client')
      .option('--resume <session-id>', 'resume a previous session')
      .option(
        '--fork',
        'with --resume: continue a copy of that session under a new id (the original is left as is)',
      )
      .option('--read-only', 'observation only: no file writes and only read-only commands')
      .option('--profile <name>', 'session profile: auto | code | infra | full | <custom>')
      .option('--infra', 'shortcut for --profile infra')
      .option('--code', 'shortcut for --profile code')
      .option('--trust-project-plugins', 'trust this project’s plugins for this invocation only')
      .option('--no-plugins', 'load no plugins, not even the global ones')
      .option(
        '--plugin <path>',
        'load this plugin file or folder for this session (repeatable)',
        (value: string, previous: string[]) => [...previous, value],
        [] as string[],
      )
      .option('--log-level <level>', 'log level: trace|debug|info|warn|error|silent')
      .option('--debug', 'enable verbose debug logging (level debug + file sink)'),
  run: () =>
    new Command('run')
      .description('Run a one-shot task with the agent')
      .argument('<task>', 'task to execute')
      .option('--provider <name>', 'use a specific provider from config')
      .option('--model <id>', 'use a specific model of the provider for this run')
      .option('--allow-destructive', 'approve all destructive operations without prompting')
      .option('--deny-destructive', 'block all destructive operations automatically')
      .option('-b, --background', 'start in stratumd and return the session and run ids')
      .option('--plan', 'plan-and-execute mode: produce a plan, approve, then execute step by step')
      .option('--yes, --approve-plan', 'auto-approve the plan in --plan mode (no prompt)')
      .option(
        '--agent <profile>',
        'use an agent profile (mode primary/all) as the main agent, or "companion" (the assistant of Stratum Dot)',
      )
      .option(
        '--delegate <profile>',
        'hand the task straight to a subagent profile (mode subagent/all), without the main agent',
      )
      .option(
        '--then <task>',
        'follow-up turn in the same session, after the task (repeatable)',
        (value: string, previous: string[]) => [...previous, value],
        [] as string[],
      )
      .option('--read-only', 'observation only: no file writes and only read-only commands')
      .option(
        '--diagnose',
        'investigate an incident read-only and save the local report in .stratum/incidents/',
      )
      .option(
        '--output-format <format>',
        'stdout format: text (default) | json | stream-json (JSON Lines)',
        'text',
      )
      .option('--profile <name>', 'session profile: auto | code | infra | full | <custom>')
      .option('--infra', 'shortcut for --profile infra')
      .option('--code', 'shortcut for --profile code')
      .option('--trust-project-plugins', 'trust this project’s plugins for this invocation only')
      .option('--no-plugins', 'load no plugins, not even the global ones')
      .option(
        '--plugin <path>',
        'load this plugin file or folder for this run (repeatable)',
        (value: string, previous: string[]) => [...previous, value],
        [] as string[],
      )
      .option('--log-level <level>', 'log level: trace|debug|info|warn|error|silent')
      .option('--debug', 'enable verbose debug logging (level debug + file sink)'),
  memory: () => new Command('memory').description('Manage agent memory and stored decisions'),
  skills: () => new Command('skills').description('Inspect the skills available to the agent'),
  sessions: () => new Command('sessions').description('Manage saved conversation sessions'),
  config: () =>
    new Command('config').description(
      'Edit .stratumrc.json in an interactive menu, or get/set a value by key',
    ),
  init: () =>
    new Command('init')
      .description('Explore the project and create or update STRATUM.md')
      .argument(
        '[focus]',
        'Optional focus or constraints for the agent (e.g. "focus on the test setup")',
      )
      .option('--provider <name>', 'use a specific provider from config')
      .option('--model <id>', 'use a specific model of the provider for this run')
      .option('--allow-destructive', 'approve all destructive operations without prompting'),
  provider: () =>
    new Command('provider')
      .alias('providers')
      .description(
        'Gestión de providers LLM (add/list/use/remove) sin editar .stratumrc.json a mano',
      ),
  mcp: () =>
    new Command('mcp').description('Manage MCP (Model Context Protocol) server connections'),
  logs: () => new Command('logs').description('Inspect the Stratum log file (path, tail)'),
  ssh: () => new Command('ssh').description('Manage the SSH host inventory and their host keys'),
  incidents: () =>
    new Command('incidents').description(
      'Consult incident reports, verify service, Docker or pod recovery and record operator-verified fixes',
    ),
  agents: () =>
    new Command('agents').description(
      'Inspect agent profiles from ~/.stratum/agents and <project>/.stratum/agents',
    ),
  auditor: () =>
    new Command('auditor')
      .description(
        'Open the trajectory viewer (timeline of everything the agent did) for a session',
      )
      .argument('[sessionId]', 'session to inspect (default: the most recent one)')
      .option('--no-open', 'do not launch the browser, just print the URL')
      .option('--port <n>', 'port to listen on (default: a free one)')
      .option('--file <path>', 'open a trace file directly (e.g. one saved by "stratum eval")'),
  eval: () =>
    new Command('eval').description(
      'Run reproducible scenarios, score them from the trace and compare runs',
    ),
  stats: () =>
    new Command('stats')
      .description(
        'Local aggregate statistics from the recorded session traces (nothing leaves this machine)',
      )
      .option('--days <n>', 'only sessions touched in the last N days')
      .option('--session <id>', 'only this session')
      .option('--dir <path>', 'read the traces under this folder instead of trace.dir')
      .option('--top <n>', 'rows in the tools and models tables', '10')
      .option('--json', 'machine-readable output'),
  daemon: () =>
    new Command('daemon').description(
      'Local control plane (stratumd): run, start, stop, status, autostart',
    ),
  ps: () =>
    new Command('ps')
      .description('List the live sessions known to stratumd (daemon-hosted and CLI-hosted)')
      .option('--json', 'machine-readable output: protocol DTOs')
      .option('-w, --watch', 'keep running and refresh as sessions change'),
  attach: () =>
    new Command('attach')
      .description(
        'Talk to a live session of stratumd (daemon- or terminal-hosted) from this terminal, as a client',
      )
      .argument('<session-id>', 'id of a live session (see `stratum ps`)'),
  detach: () =>
    new Command('detach')
      .description(
        'Hand a terminal-hosted session over to stratumd (same id and context): it survives its terminal',
      )
      .argument('<session-id>', 'id of a live session (see `stratum ps`)')
      .option('--json', 'machine-readable output'),
  desktop: () => new Command('desktop').description('Stratum Desktop helpers'),
  approvals: () =>
    new Command('approvals').description('See and resolve what the live sessions are waiting on'),
  plugin: () => new Command('plugin').description('Manage npm plugins and project trust'),
  box: () =>
    new Command('box').description(
      'Manage the box: an isolated container sessions can run commands in (container:<box>)',
    ),
  voice: () =>
    new Command('voice').description(
      'Local voice model: download it, check it and transcribe a WAV (M25)',
    ),
  routines: () =>
    new Command('routines').description(
      'Manage the routines of the assistant (run by stratumd on a schedule)',
    ),
  reminders: () =>
    new Command('reminders').description(
      'Manage the reminders the assistant leaves for you (delivered by stratumd)',
    ),
  channels: () =>
    new Command('channels').description('External channels to the Dot assistant (Telegram)'),
  connectors: () =>
    new Command('connectors').description(
      'Manage the connectors of the assistant (services it can reach from its box)',
    ),
  watches: () =>
    new Command('watches').description(
      'Manage the watches of the assistant (it checks on its own and notifies you)',
    ),
  doctor: () =>
    new Command('doctor')
      .description(
        "Check the assistant's setup: daemon, box, connectors, Telegram, model and voice (reads only, fixes nothing)",
      )
      .option('--json', 'output as JSON'),
};
