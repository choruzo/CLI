/** Servidor ssh2 efímero en loopback. Las lecturas salen del nodo y el
 * contenedor de prueba. Nunca ejecutar la cadena que llegue al servidor. */
import { randomUUID } from 'node:crypto';
import { execa } from 'execa';
import { startTestServer } from '../../src/tools/ssh/test-server.js';
import { dockerStateFields } from '../../src/tools/infra/workloads.js';

export const labTarget = 'ssh:lab';

export async function bridge(
  cluster: {
    env: NodeJS.ProcessEnv;
    // Facultativo para el experimento pareado. El controlador congela las
    // lecturas de un fallo antes de presentar la primera de las dos ramas.
    system?: () => Readonly<Record<string, string>>;
    logs?: (minutes: number) => { stdout: string; stderr: string } | undefined;
    frozen?: () => ReadonlyMap<string, { stdout: string; stderr: string }> | undefined;
    exec: (args: string[]) => PromiseLike<{ stdout: string; stderr: string }>;
  },
  subject: { service: string } | { container: string },
) {
  const password = randomUUID();
  let denied = 0;
  const { exec, env } = cluster;
  async function read(command: string) {
    if (command === 'uname -s') return exec(['uname', '-s']);
    if (command === 'date +%s') return exec(['date', '+%s']);
    if ('service' in subject) {
      const unit = subject.service;
      if (
        cluster.system &&
        command.startsWith('export LC_ALL=C') &&
        command.endsWith('echo __stratum_end__')
      ) {
        const data = cluster.system();
        const keys = [...command.matchAll(/echo __stratum_(\w+)__/g)].map((m) => m[1]!);
        if (keys.length && keys.every((k) => k === 'end' || Object.hasOwn(data, k))) {
          return {
            stdout: keys.map((k) => '__stratum_' + k + '__\n' + (data[k] ?? '')).join('\n'),
            stderr: '',
          };
        }
      }
      const fields = 'LoadState,ActiveState,SubState,MainPID,Result,NRestarts,StateChangeTimestamp';
      for (const props of [fields, fields + ',InvocationID']) {
        if (command === `LC_ALL=C systemctl show --no-pager --property=${props} -- '${unit}'`)
          return exec([
            'env',
            'LC_ALL=C',
            'systemctl',
            'show',
            '--no-pager',
            '--property=' + props,
            '--',
            unit,
          ]);
      }
      const minutes = /--since '-(\d{1,5}) minutes'/.exec(command)?.[1];
      const output = '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT';
      if (
        minutes &&
        command ===
          `LC_ALL=C journalctl --no-pager -q -o json ${output} --since '-${minutes} minutes' -n 600 --unit '${unit}'`
      )
        return exec([
          'env',
          'LC_ALL=C',
          'journalctl',
          '--no-pager',
          '-q',
          '-o',
          'json',
          output,
          '--since',
          '-' + minutes + ' minutes',
          '-n',
          '600',
          '--unit',
          unit,
        ]);
    } else {
      const docker = (...args: string[]) => execa('docker', args, { env, timeout: 14000 });
      const name = subject.container;
      const frozen = cluster.frozen?.()?.get(command);
      if (frozen) return frozen;
      if (command === 'docker context show') return docker('context', 'show');
      if (command === "docker context inspect 'default' --format '{{.Endpoints.docker.Host}}'")
        return docker('context', 'inspect', 'default', '--format', '{{.Endpoints.docker.Host}}');
      if (command === `docker container inspect --format '${dockerStateFields}' ${name}`)
        return docker('container', 'inspect', '--format', dockerStateFields, name);
      if (command === 'docker stats --no-stream --format json ' + name)
        return docker('stats', '--no-stream', '--format', 'json', name);
      const minutes = /--since (\d{1,5})m /.exec(command)?.[1];
      if (minutes && command === `docker logs --timestamps --tail 500 --since ${minutes}m ${name}`)
        return (
          cluster.logs?.(Number(minutes)) ??
          docker('logs', '--timestamps', '--tail', '500', '--since', minutes + 'm', name)
        );
    }
    denied++;
    throw Error('Lectura fuera del laboratorio.');
  }
  const server = await startTestServer({
    password,
    allowForward: false,
    sftp: false,
    onExec({ command, stream }) {
      void read(command)
        .then(
          ({ stdout, stderr }) => {
            if (stdout) stream.write(stdout + '\n');
            if (stderr) stream.stderr.write(stderr + '\n');
            stream.exit(0);
          },
          () => {
            stream.stderr.write('Lectura no disponible.\n');
            stream.exit(1);
          },
        )
        .finally(() => stream.end());
    },
  });
  return {
    ssh: {
      hosts: {
        lab: {
          host: '127.0.0.1',
          port: server.port,
          user: 'tester',
          password,
          hostKeyPolicy: 'strict',
          hostKeyHash: server.fingerprint,
        },
      },
    },
    denied: () => denied,
    close: () => server.close(),
  };
}
