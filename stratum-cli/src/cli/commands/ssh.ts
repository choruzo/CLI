import { commandDefinitions } from '../command-definitions.js';
import { Command } from 'commander';
import { ZodError } from 'zod';
import { createInterface } from 'readline';
import { loadConfig } from '../../config/loader.js';
import type { StratumConfig, SSHHostConfig } from '../../config/schema.js';
import { SSHConnectionPool } from '../../tools/ssh/pool.js';
import { addHost, removeHost } from '../../tools/ssh/manage.js';
import { sysInspectTool } from '../../tools/infra/system.js';
import { ToolRegistry, ToolDispatcher } from '../../tools/registry.js';
import { closeSessionExecRuntime } from '../../tools/exec/runtime.js';
import { KnownHostsStore, KnownHostsCorruptError } from '../../tools/ssh/known-hosts.js';

/**
 * `stratum ssh` (Hito 9, §12.14). Plain text sin UI Ink, igual que
 * `stratum init` — sirve para inspeccionar el inventario y gestionar las host
 * keys antes de que el agente toque nada.
 */

function requireConfig(): StratumConfig {
  try {
    return loadConfig();
  } catch (err) {
    process.stderr.write(`Config error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

function requireHosts(config: StratumConfig): Record<string, SSHHostConfig> {
  const hosts = config.ssh?.hosts;
  if (!hosts || Object.keys(hosts).length === 0) {
    process.stdout.write('No hay hosts SSH configurados en .stratumrc.json.\n');
    process.stdout.write(
      'Añade hosts bajo la clave "ssh.hosts". Ejemplo:\n' +
        '  "ssh": { "hosts": { "dev": { "host": "10.0.0.5", "user": "javi", "privateKey": "~/.ssh/id_ed25519" } } }\n',
    );
    process.exit(0);
  }
  return hosts;
}

/** Pregunta sí/no por readline. Sin TTY devuelve false (nunca confía a ciegas). */
async function askYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
    return /^(s|si|sí|y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

const sshList = new Command('list')
  .description('List SSH hosts from the inventory with live connectivity status')
  .option('--offline', 'Show inventory without opening any connection')
  .option('--os', 'Read only the OS of trusted hosts that require no approval')
  .action(async (opts: { offline?: boolean; os?: boolean }) => {
    if (opts.offline && opts.os)
      sshList.error('Elige --offline o --os. Detectar el sistema operativo requiere conexión.');
    const config = requireConfig();
    const hosts = requireHosts(config);
    if (opts.offline) {
      for (const [alias, host] of Object.entries(hosts))
        process.stdout.write(
          `${alias}  ${host.user}@${host.host}:${host.port}  ${host.hostKeyPolicy}${host.confirmAll ? '  confirmAll' : ''}\n`,
        );
      return;
    }
    if (opts.os) {
      // Usar el mismo dispatcher que el agente. No confiar automáticamente
      // en claves nuevas, omitir confirmAll ni dejar un pool vivo al salir.
      const registry = new ToolRegistry();
      registry.register(sysInspectTool);
      const aliases = Object.keys(hosts);
      try {
        const results = await new ToolDispatcher(registry).dispatch(
          aliases.map((alias, i) => ({
            id: 'host-' + i,
            name: 'sys_inspect',
            input: { target: 'ssh:' + alias, sections: ['platform'] },
          })),
          {
            config,
            cwd: process.cwd(),
            readOnly: true,
            destructivePolicy: 'deny',
            signal: new AbortController().signal,
          },
        );
        for (const [i, { result }] of results.entries()) {
          const value = result.ok
            ? JSON.parse(result.output).platform
            : 'No disponible · ' +
              (hosts[aliases[i]!]!.confirmAll
                ? 'el host requiere confirmación (confirmAll)'
                : result.error.split('\n')[0]);
          process.stdout.write(`${aliases[i]}  ${value}\n`);
        }
      } finally {
        await closeSessionExecRuntime(config);
      }
      return;
    }
    const knownHosts = new KnownHostsStore();
    // Con known_hosts dañado se sigue listando: los hosts `strict`/`insecure`
    // no lo usan, y los `tofu` fallarán con el mismo error al conectar.
    let trusted: Record<string, unknown> | null;
    try {
      trusted = knownHosts.list();
    } catch (err) {
      if (!(err instanceof KnownHostsCorruptError)) throw err;
      process.stderr.write(`⚠  ${err.message}

`);
      trusted = null;
    }
    const pool = new SSHConnectionPool(config, knownHosts);

    const aliases = Object.keys(hosts);
    // En paralelo: cada host está acotado por su propio connectTimeout, así que
    // un host muerto no retrasa al resto.
    const results = await Promise.all(
      aliases.map(async (alias) => {
        const started = Date.now();
        try {
          await pool.getConnection(alias);
          return { alias, ok: true, ms: Date.now() - started, error: '' };
        } catch (err) {
          return { alias, ok: false, ms: Date.now() - started, error: (err as Error).message };
        }
      }),
    );

    const connected = results.filter((r) => r.ok).length;
    process.stdout.write(
      `SSH hosts: ${connected} connected, ${results.length - connected} unreachable\n\n`,
    );

    const width = Math.max(...aliases.map((a) => a.length));
    for (const result of results) {
      const host = hosts[result.alias]!;
      const target = `${host.user}@${host.host}:${host.port}`;
      const icon = result.ok ? '●' : '○';
      const status = result.ok
        ? `[connected, ${result.ms}ms]`
        : `[error: ${result.error.split('\n')[0]}]`;
      const via = host.jumpHost ? ` (via ${host.jumpHost})` : '';
      process.stdout.write(
        `${icon} ${result.alias.padEnd(width)}  ${target.padEnd(32)} ${status}${via}\n`,
      );
      // El aviso solo tiene sentido si la conexión llegó a ver la host key. Un
      // ECONNREFUSED no dice nada sobre si la clave es de fiar.
      const sawHostKey = result.ok || /host key/i.test(result.error);
      if (host.hostKeyPolicy === 'tofu' && trusted && !trusted[result.alias] && sawHostKey) {
        process.stdout.write(
          `  ${' '.repeat(width)}  (host key sin confiar — usa: stratum ssh trust ${result.alias})\n`,
        );
      }
    }

    await pool.closeAll();
  });

const sshTrust = new Command('trust')
  .description('Show and store the host key fingerprint of an inventory host')
  .argument('<alias>', 'Host alias from ssh.hosts')
  .option('--force', 'Replace the stored key (use after reinstalling the host)')
  .option('--remove', 'Delete the stored key for this alias')
  .action(async (alias: string, opts: { force?: boolean; remove?: boolean }) => {
    const config = requireConfig();
    const hosts = requireHosts(config);
    const host = hosts[alias];
    if (!host) {
      process.stderr.write(
        `El host "${alias}" no está en el inventario. Disponibles: ${Object.keys(hosts).join(', ')}\n`,
      );
      process.exit(1);
    }

    const store = new KnownHostsStore();
    try {
      store.list();
    } catch (err) {
      if (!(err instanceof KnownHostsCorruptError)) throw err;
      process.stderr.write(`✗ ${err.message}
`);
      process.exit(1);
    }

    if (opts.remove) {
      const removed = store.remove(alias);
      process.stdout.write(
        removed
          ? `Entrada de "${alias}" eliminada de known_hosts.\n`
          : `"${alias}" no tenía entrada en known_hosts.\n`,
      );
      return;
    }

    // Para descubrir el fingerprint hay que conectar. Con --force se descarta
    // primero la entrada previa; si no, una entrada que no coincide aborta como
    // debe (un mismatch nunca se resuelve preguntando).
    if (opts.force) store.remove(alias);

    const pool = new SSHConnectionPool(config, store);
    try {
      await pool.getConnection(alias, async (description) => {
        process.stderr.write(`\n⚠  ${description}\n`);
        return (await askYesNo('   ¿Confiar y añadir a known_hosts? (s/N) ')) ? 'approve' : 'deny';
      });
      const entry = store.read(alias);
      if (entry) {
        process.stdout.write(
          `\n✓ ${alias} (${entry.host})\n` +
            `  Fingerprint: ${entry.fingerprint} (${entry.algorithm})\n` +
            `  Confiada el: ${entry.addedAt}\n`,
        );
      } else {
        // hostKeyPolicy strict/insecure: la conexión funcionó sin pasar por TOFU.
        process.stdout.write(
          `\n✓ Conexión con "${alias}" establecida (hostKeyPolicy: ${host.hostKeyPolicy}).\n` +
            '  Esta política no usa known_hosts, así que no hay entrada que guardar.\n',
        );
      }
    } catch (err) {
      process.stderr.write(`\n✗ ${(err as Error).message}\n`);
      await pool.closeAll();
      process.exit(1);
    }
    await pool.closeAll();
  });

function updateInventory(command: Command, change: () => void): void {
  try {
    change();
  } catch (error) {
    const message =
      error instanceof ZodError
        ? error.issues
            .map((i) => [i.path.join('.'), i.message].filter(Boolean).join(' · '))
            .join('\n')
        : error instanceof Error
          ? error.message
          : 'No se pudo actualizar el inventario SSH.';
    command.error(message);
  }
}

const sshAdd = new Command('add')
  .description('Add a global SSH alias without connecting or storing a password')
  .argument('<alias>')
  .requiredOption('--host <address>')
  .requiredOption('--user <name>')
  .option('--port <port>')
  .option('--agent', 'Use the SSH agent')
  .option('--key <path>', 'Path of the private key')
  .option('--password-env <name>', 'Name of the environment variable holding the password')
  .option('--jump-host <alias>')
  .option('--fingerprint <sha256>', 'Pin a verified SHA256 fingerprint (otherwise TOFU)')
  .option('--confirm-all')
  .action((alias: string, opts: Record<string, unknown>) => {
    updateInventory(sshAdd, () => {
      if (Object.hasOwn(requireConfig().ssh?.hosts ?? {}, alias))
        throw new Error('El alias ya existe en la configuración activa.');
      addHost(alias, opts);
    });
    process.stdout.write(`Registrado ssh:${alias} en el inventario global.\n`);
  });

const sshRemove = new Command('remove')
  .description('Remove a global SSH alias, retaining the trusted host key')
  .argument('<alias>')
  .action((alias: string) => {
    updateInventory(sshRemove, () => removeHost(alias));
    process.stdout.write(`Alias ${alias} eliminado del inventario global.\n`);
  });

export const sshCommand = commandDefinitions
  .ssh()
  .addCommand(sshAdd)
  .addCommand(sshRemove)
  .addCommand(sshList)
  .addCommand(sshTrust);
