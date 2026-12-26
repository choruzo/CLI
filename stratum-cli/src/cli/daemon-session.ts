import { randomUUID } from 'node:crypto';
import { StratumClient } from '../client/client.js';
import { fileDiscovery } from '../client/discovery.js';
import { UnknownOutcomeError } from '../ipc/peer.js';
import { LIMITS } from '../protocol/version.js';
import { cliVersion } from './version.js';
import { locateLiveDaemon, startDaemonAndWait } from './daemon-link.js';
import { withFileReferences } from './ui/file-references.js';

interface Options {
  provider?: string;
  model?: string;
  readOnly?: boolean;
  agent?: string;
  resume?: string;
  fork?: boolean;
  plugins?: boolean;
  plugin?: string[];
  trustProjectPlugins?: boolean;
  allowDestructive?: boolean;
  denyDestructive?: boolean;
  approvePlan?: boolean;
  then?: string[];
  delegate?: string;
  plan?: boolean;
  outputFormat?: string;
}

export function daemonSettings(opts: Options, sessionProfile?: string) {
  if (opts.plugins === false || opts.plugin?.length || opts.trustProjectPlugins)
    throw new Error(
      'El daemon carga sus propios plugins. Configura la confianza con stratum plugin trust antes de abrir la sesión.',
    );
  if (opts.allowDestructive || opts.denyDestructive || opts.approvePlan)
    throw new Error(
      'Las decisiones se resuelven desde un cliente del daemon. No se admiten flags de aprobación automática.',
    );
  if (
    opts.fork ||
    opts.delegate ||
    opts.then?.length ||
    opts.outputFormat === 'stream-json' ||
    opts.agent === 'assistant' ||
    opts.agent === 'companion'
  )
    throw new Error(
      'Solo se admiten sesiones de código sin --fork, --delegate, --then ni stream-json.',
    );
  if (opts.resume) {
    if (opts.provider || opts.model || opts.agent || opts.readOnly || sessionProfile)
      throw new Error('Al reanudar se conservan los ajustes de la sesión.');
    return { resume: opts.resume };
  }
  return {
    cwd: process.cwd(),
    provider: opts.provider,
    model: opts.model,
    readOnly: opts.readOnly,
    sessionProfile,
    agent: opts.agent,
  };
}

/** La CLI es solo cliente. Desconectar del socket nunca cancela el run ni
 * cierra la sesión. No se repite una operación cuyo resultado se desconoce. */
export async function daemonSession(opts: Options, sessionProfile?: string, task?: string) {
  let sessionId: string | undefined;
  const client = new StratumClient({
    discovery: fileDiscovery(),
    identity: {
      kind: 'cli',
      name: task === undefined ? 'stratum chat' : 'stratum run',
      version: cliVersion(),
      roles: ['operator'],
    },
    reconnect: false,
  });
  try {
    const parameters = daemonSettings(opts, sessionProfile);
    if (task !== undefined && (!task.trim() || task.length > LIMITS.inputChars))
      throw new Error('La tarea está vacía o es demasiado larga.');
    if ((await locateLiveDaemon()).status !== 'found') await startDaemonAndWait(15000);
    await client.connect();
    const { session } = await client.request(
      'sessions.open',
      { ...parameters, operationId: randomUUID() },
      { timeoutMs: 150000 },
    );
    sessionId = session.id;
    if (task !== undefined) {
      const input = withFileReferences(task, session.cwd);
      const { run } = await client.request(
        'runs.start',
        { sessionId, operationId: randomUUID(), input, mode: opts.plan ? 'plan' : 'normal' },
        { timeoutMs: 30000 },
      );
      const info = { sessionId, runId: run.id, host: 'daemon', status: 'started' };
      process.stdout.write(
        opts.outputFormat === 'json'
          ? JSON.stringify(info) + '\n'
          : 'Turno en segundo plano · ' +
              run.id +
              '\nSesión ' +
              sessionId +
              ' · ' +
              session.cwd +
              '\nContinúa en Desktop → Código o con stratum attach ' +
              sessionId +
              '\n',
      );
    }
    return sessionId;
  } catch (error) {
    const detail =
      error instanceof UnknownOutcomeError
        ? 'Resultado desconocido. Comprueba stratum ps antes de repetir.'
        : error instanceof Error
          ? error.message
          : String(error);
    process.stderr.write(
      'stratumd · ' +
        detail +
        (sessionId ? '\nSesión abierta · stratum attach ' + sessionId : '') +
        '\n',
    );
    process.exitCode = 1;
    return;
  } finally {
    client.close();
  }
}
