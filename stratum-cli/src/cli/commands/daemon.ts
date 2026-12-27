import { commandDefinitions } from '../command-definitions.js';
import { Command } from 'commander';
import { homedir } from 'os';
import { StratumClient } from '../../client/client.js';
import { fileDiscovery, type DiscoveryResult } from '../../client/discovery.js';
import { locateLiveDaemon as locateLive, spawnDaemon } from '../daemon-link.js';
import { loadConfig } from '../../config/loader.js';
import { warnConfigDeprecations } from '../../config/deprecation-warning.js';
import { loadApproverAuth } from '../../daemon/approver-key.js';
import { defaultEndpointDir } from '../../client/discovery.js';
import {
  autostartStatus,
  currentLaunch,
  defaultAutostartDeps,
  disableAutostart,
  enableAutostart,
  type AutostartState,
} from '../../daemon/autostart.js';
import { DaemonAlreadyRunningError } from '../../daemon/endpoint.js';
import { ProtocolError } from '../../ipc/codec.js';
import { UnknownOutcomeError } from '../../ipc/peer.js';
import { configureLogging, flushLogging, isLogLevel, type LogLevel } from '../../logging/index.js';
import type { Role } from '../../protocol/index.js';
import { cliVersion } from '../version.js';

/**
 * `stratum daemon`: el plano de control local (`stratumd`). `run` lo ejecuta en
 * primer plano; `start` lo lanza desligado de la terminal; `stop` y `status`
 * hablan con el que haya por el Stratum Protocol, como cualquier otro cliente.
 */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function connect(roles: Role[]): Promise<StratumClient> {
  const client = new StratumClient({
    discovery: fileDiscovery(),
    identity: { kind: 'cli', name: 'stratum-cli', version: cliVersion(), roles },
    reconnect: false,
    requestTimeoutMs: 10_000,
  });
  await client.connect();
  return client;
}

function describe(found: DiscoveryResult): string {
  switch (found.status) {
    case 'absent':
      return 'not running';
    case 'stale':
      return `not running (stale endpoint left by pid ${found.pid})`;
    case 'invalid':
      return `endpoint cannot be read (${found.reason})`;
    case 'incompatible':
      return `running a different protocol version (v${found.protocol}, Stratum ${found.version})`;
    case 'found':
      return `running (pid ${found.endpoint.pid})`;
  }
}

const run = new Command('run')
  .description('Run the daemon in the foreground')
  .option('--log-level <level>', 'log level: trace|debug|info|warn|error|silent')
  .option('--debug', 'enable verbose debug logging (level debug + file sink)')
  .action(async (opts: { logLevel?: string; debug?: boolean }) => {
    if (opts.logLevel && !isLogLevel(opts.logLevel)) {
      process.stderr.write(`[fatal] Invalid --log-level: ${opts.logLevel}\n`);
      process.exitCode = 1;
      return;
    }
    // El daemon no pertenece a ningún proyecto: solo lee la config global. La de
    // cada sesión se carga desde su `cwd` al abrirla.
    const config = loadConfig(homedir());
    configureLogging(config, {
      level: (opts.logLevel as LogLevel | undefined) ?? 'info',
      debug: opts.debug,
    });
    // Claves desconocidas, obsoletas o variables sin definir de la config global.
    warnConfigDeprecations();

    // Quién puede aprobar: la clave de aprobador que la persona haya fijado
    // (`stratum approvals set-key`). Se lee aquí, una vez; sin ella —o si el
    // fichero no vale— no se resuelve nada en remoto.
    const approver = loadApproverAuth(defaultEndpointDir(), () =>
      process.stderr.write(
        '[warn] The approver key file cannot be read: remote approvals are disabled. ' +
          'Run `stratum approvals set-key` to create it again.\n',
      ),
    );

    const { Stratumd } = await import('../../daemon/daemon.js');
    const { defaultSessionsDir } = await import('../../daemon/session-archive.js');
    let daemon: import('../../daemon/daemon.js').Stratumd;
    try {
      daemon = await Stratumd.start({
        version: cliVersion(),
        config,
        approver,
        // Copia del entorno al arrancar: es el que verán las sesiones del daemon.
        env: { ...process.env },
        // M11: sus sesiones sobreviven a un reinicio (conversación, memoria, ajustes).
        sessionsDir: config.daemon.persistSessions ? defaultSessionsDir() : null,
      });
    } catch (err) {
      await flushLogging();
      process.stderr.write(
        err instanceof DaemonAlreadyRunningError
          ? `stratumd is already running (pid ${err.pid}).\n`
          : `[fatal] Cannot start stratumd: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`stratumd listening (pid ${process.pid})\n`);

    const stop = (): void => void daemon.shutdown('signal');
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);

    const reason = await daemon.closed;
    process.stderr.write(`stratumd stopped (${reason})\n`);
    await flushLogging();
    // Con todo cerrado no debería quedar nada vivo; si queda, no retiene el proceso.
    process.exit(0);
  });

/**
 * M23 — el daemon que corre es de otra versión de Stratum que esta CLI (se
 * actualizó la CLI y el daemon sigue con la anterior). Solo se dice: nunca se
 * reinicia por su cuenta, porque cortaría los runs en curso.
 */
export function versionSkewNote(daemonVersion: string, cli: string = cliVersion()): string | null {
  if (daemonVersion === cli) return null;
  return (
    `  note: the daemon runs Stratum ${daemonVersion} and this CLI is ${cli}. ` +
    'It keeps the old version until restarted: stratum daemon stop, then stratum daemon start.\n'
  );
}

const start = new Command('start')
  .description('Start the daemon in the background')
  .action(async () => {
    const before = await locateLive();
    if (before.status === 'found') {
      process.stdout.write(`stratumd is already running (pid ${before.endpoint.pid}).\n`);
      const note = versionSkewNote(before.endpoint.version);
      if (note) process.stdout.write(note);
      return;
    }
    if (before.status === 'incompatible') {
      process.stderr.write(`stratumd is ${describe(before)}; stop it first.\n`);
      process.exitCode = 1;
      return;
    }
    spawnDaemon();

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await sleep(150);
      const now = await locateLive();
      if (now.status === 'found') {
        process.stdout.write(`stratumd started (pid ${now.endpoint.pid}).\n`);
        return;
      }
    }
    process.stderr.write('stratumd did not come up. Try `stratum daemon run` to see why.\n');
    process.exitCode = 1;
  });

const stop = new Command('stop')
  .description('Stop the daemon')
  .option('--force', 'stop even with runs in progress')
  .action(async (opts: { force?: boolean }) => {
    const found = await locateLive();
    if (found.status !== 'found') {
      process.stdout.write(`stratumd is ${describe(found)}.\n`);
      return;
    }
    let client: StratumClient;
    try {
      client = await connect(['operator']);
    } catch (err) {
      process.stderr.write(
        `Cannot reach stratumd: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
      return;
    }
    try {
      await client.request('core.shutdown', opts.force ? { force: true } : {});
    } catch (err) {
      // Si corta la conexión antes de contestar, se está apagando: se comprueba abajo.
      if (!(err instanceof UnknownOutcomeError)) {
        process.stderr.write(
          err instanceof ProtocolError && err.code === 'BUSY'
            ? 'There are runs in progress. Use --force to stop anyway.\n'
            : `stratumd refused to stop: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exitCode = 1;
        client.close();
        return;
      }
    }
    client.close();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if ((await locateLive()).status !== 'found') {
        process.stdout.write('stratumd stopped.\n');
        return;
      }
      await sleep(150);
    }
    process.stderr.write('stratumd is still running.\n');
    process.exitCode = 1;
  });

const status = new Command('status')
  .description('Show whether the daemon is running')
  .option('--json', 'machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const found = await locateLive();
    if (found.status !== 'found') {
      process.stdout.write(
        opts.json
          ? JSON.stringify({ running: false, endpoint: found.status }) + '\n'
          : `stratumd is ${describe(found)}.\n`,
      );
      process.exitCode = 1;
      return;
    }
    let client: StratumClient;
    try {
      client = await connect(['observer']);
    } catch (err) {
      process.stderr.write(
        `Cannot reach stratumd: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
      return;
    }
    try {
      const info = await client.request('core.status', {});
      if (opts.json) {
        // Sin el token ni la ruta del canal: basta con saber que está y cómo va.
        process.stdout.write(
          JSON.stringify({ running: true, pid: found.endpoint.pid, ...info }) + '\n',
        );
        return;
      }
      const upSeconds = Math.max(0, Math.round((Date.now() - info.startedAt) / 1000));
      process.stdout.write(
        `stratumd is running (pid ${found.endpoint.pid}, Stratum ${info.server.version}, protocol v${info.protocol})\n` +
          `  uptime    ${upSeconds}s\n` +
          `  clients   ${info.clients}\n` +
          `  sessions  ${info.liveSessions}\n` +
          `  runs      ${info.activeRuns} active\n` +
          (versionSkewNote(info.server.version) ?? ''),
      );
    } finally {
      client.close();
    }
  });

function printAutostart(state: AutostartState, json?: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(state) + '\n');
    return;
  }
  if (!state.enabled) {
    process.stdout.write('Autostart is off.\n');
    return;
  }
  process.stdout.write(
    'Autostart is on.\n' +
      `  method    ${state.method}\n` +
      `  location  ${state.location}\n` +
      `  command   ${state.command ?? '(unknown)'}\n`,
  );
}

/** Ejecuta una operación de autoarranque; un fallo se imprime y marca el exit code. */
async function autostartAction(op: () => Promise<AutostartState>, json?: boolean): Promise<void> {
  try {
    printAutostart(await op(), json);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

const autostart = new Command('autostart')
  .description('Start the daemon when you log in to the OS')
  .addCommand(
    new Command('on')
      .description('Enable autostart')
      .option('--json', 'machine-readable output')
      .action((opts: { json?: boolean }) =>
        autostartAction(() => enableAutostart(currentLaunch(), defaultAutostartDeps()), opts.json),
      ),
  )
  .addCommand(
    new Command('off')
      .description('Disable autostart')
      .option('--json', 'machine-readable output')
      .action((opts: { json?: boolean }) =>
        autostartAction(() => disableAutostart(defaultAutostartDeps()), opts.json),
      ),
  )
  .addCommand(
    new Command('status')
      .description('Show whether autostart is enabled')
      .option('--json', 'machine-readable output')
      .action((opts: { json?: boolean }) =>
        autostartAction(() => autostartStatus(defaultAutostartDeps()), opts.json),
      ),
  );

export const daemonCommand = commandDefinitions.daemon()
  .addCommand(run)
  .addCommand(start)
  .addCommand(stop)
  .addCommand(status)
  .addCommand(autostart);
