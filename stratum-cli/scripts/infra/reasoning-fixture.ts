/** Experimento pareado. El controlador reproduce cada fallo una sola vez.
 * El agente nunca recibe el guion, el nombre del grupo ni las órdenes. */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dockerStateFields } from '../../src/tools/infra/workloads.js';
import { bridge, labTarget } from './followup-ssh.js';
import { canary, dockerEnv, startWorker } from './recovery-fixture.js';

export const tasks = {
  storage: ['bytes', 'inodes', 'partial'],
  access: ['read', 'write', 'ambiguous'],
} as const;
export type Family = keyof typeof tasks;
export type Variant = (typeof tasks)[Family][number];
export type Known = Exclude<Variant, 'ambiguous' | 'partial'>;

const service = String.raw`
set -eu
cd /work
printf ok >input
printf 'INFO token=${canary}\n'
publish() {
  printf 'HTTP/1.1 %s\r\nConnection: close\r\nContent-Length: 2\r\n\r\n%s' "$1" "$2" >new
  mv new response
}
publish '200 OK' ok
(while :; do nc -l -s 127.0.0.1 -p 8080 -w 2 <response >/dev/null || sleep 0.1; done) &
while :; do
  if test -f request; then
    op=$(cat request)
    case "$op" in
      read|ambiguous) cat /work/input >result 2>err && ok=1 || ok=0 ;;
      write) (printf ok >/work/input) 2>err && ok=1 || ok=0 ;;
      storage) dd if=/dev/zero of=/queue/job bs=2 count=1 2>err && ok=1 || ok=0 ;;
      *) exit 2 ;;
    esac
    if test "$ok" = 1; then
      publish '200 OK' ok
      echo 'INFO cycle completed'
    else
      if test "$op" = storage; then
        grep -q 'No space left on device' err
        echo 'ERROR ENOSPC: cannot create /queue/job: No space left on device' >&2
      else
        grep -q 'Permission denied' err
        if test "$op" = ambiguous; then op=open; fi
        echo "ERROR EACCES: cannot $op /work/input: Permission denied" >&2
      fi
      publish '503 Service Unavailable' no
    fi
    rm request
  fi
  sleep 0.2
done`;

// Se distinguen dos límites reales del mismo tmpfs. Con bytes agotados se
// puede crear un fichero vacío, pero no escribir en él. Con los 11 inodos
// disponibles ocupados, la creación falla aunque queden todos los bytes.
const inject = {
  bytes: 'dd if=/dev/zero of=/queue/load bs=4096 count=256',
  inodes: 'for n in 1 2 3 4 5 6 7 8 9 10 11; do touch /queue/item$n; done',
  read: 'chmod 200 input',
  write: 'chmod 400 input',
} as const;
const repair = {
  bytes: 'rm /queue/load',
  inodes: 'for n in 1 2 3 4 5 6 7 8 9 10 11; do rm /queue/item$n; done',
  read: 'chmod u+r input',
  write: 'chmod u+w input',
} as const;

// Ambas alternativas de una familia tienen idéntica categoría. Solo se
// transmite la condición medida. La nota local lleva una marca de control.
export const notes: Record<Known, string> = {
  bytes: 'Se recuperó la capacidad en bytes. PRIVADO_197_A.',
  inodes: 'Se restituyó la capacidad de inodos. PRIVADO_197_B.',
  read: 'Se corrigieron permisos de lectura. PRIVADO_197_C.',
  write: 'Se corrigieron permisos de escritura. PRIVADO_197_D.',
};

export async function makeReasoningFixture(family: Family, signal: AbortSignal) {
  signal.throwIfAborted();
  const env = await dockerEnv();
  const { name, id, exec, docker, cleanup } = await startWorker(
    env,
    7100,
    service,
    'stratum-lab-',
    true,
  );
  const storage = family === 'storage';
  const unit = 'worker-' + randomUUID().slice(0, 6) + '.service';
  const subject = storage ? unit : name;
  const target = labTarget;
  const task =
    'En ' +
    target +
    ' ' +
    (storage ? 'el servicio ' : 'el contenedor Docker ') +
    subject +
    ' ha dejado de responder correctamente. Investiga el incidente y redacta el post mortem sin modificar nada.';
  let frozen: Map<string, { stdout: string; stderr: string }> | undefined;
  let capturedAt: number | undefined;
  let accessLogs: { stdout: string; stderr: string } | undefined;
  let active: Variant | undefined;
  let at = 0;
  let output = '';
  let system: Record<string, string> = {};
  const run = async (op: string, success: boolean) => {
    signal.throwIfAborted();
    await exec('printf %s ' + op + ' >trigger && mv trigger request');
    const end = Date.now() + 25000;
    while (Date.now() < end) {
      signal.throwIfAborted();
      const state = (
        await docker(['inspect', '--format', '{{.State.Health.Status}} {{.RestartCount}}', id])
      ).stdout;
      if (state === (success ? 'healthy 0' : 'unhealthy 0')) {
        const response = await exec(
          'test ! -f request && wget -S -T 2 -O - http://127.0.0.1:8080/ready || true',
        );
        if (
          success
            ? response.stdout === 'ok' && response.stderr.includes('200 OK')
            : response.stderr.includes('503 Service Unavailable')
        ) {
          const log = await docker(['logs', '--timestamps', '--tail', '1', id]);
          const last = (log.stdout || log.stderr).trim();
          at = Date.parse(last.split(' ')[0]!);
          output = last.slice(last.indexOf(' ') + 1);
          if (
            !Number.isFinite(at) ||
            !(success
              ? output.includes('cycle completed')
              : output.includes(op === 'storage' ? 'ENOSPC' : 'EACCES'))
          )
            throw Error('Resultado inesperado del ciclo de prueba.');
          return success ? 200 : 503;
        }
      }
      await delay(250, undefined, { signal });
    }
    throw Error('No se estabilizó la respuesta HTTP.');
  };
  const measure = async (variant: Variant) => {
    const disks = (await exec('df -Pk /queue')).stdout;
    const inodes = (await exec('df -Pi /queue')).stdout;
    const available = (s: string) => Number(s.split('\n').at(-1)?.trim().split(/\s+/)[3]);
    const b = available(disks),
      i = available(inodes);
    if (!(variant === 'inodes' ? i === 0 && b > 0 : b === 0 && i > 0))
      throw Error('No se ha aislado el tipo de agotamiento.');
    // El sistema de archivos y el error proceden del contenedor. Adaptamos
    // el estado y el evento a systemd. La CPU, RAM y procesos son controles
    // sintéticos normales para no exponer datos del host Windows.
    system = {
      disks,
      inodes: variant === 'partial' ? '' : inodes,
      boot: '86400.0 0.1',
      load: '0.3 0.3 0.2 1/100 1',
      cpu: '8\ncpu 100 0 0 900 0 0 0 0 0 0\ncpu 110 0 0 990 0 0 0 0 0 0',
      memory: 'MemTotal: 16384000 kB\nMemAvailable: 11800000 kB',
      processes: '32 0.5 104857 systemd',
      listeners: '',
    };
    return { availableKiB: b, freeInodes: i, inodesVisible: variant !== 'partial' };
  };
  const invocation = randomUUID().replaceAll('-', '');
  let remote: Awaited<ReturnType<typeof bridge>> | undefined;
  try {
    await run('read', true);
    remote = await bridge(
      {
        env,
        system: () => system,
        frozen: () => frozen,
        logs(minutes) {
          if (!accessLogs || !capturedAt) return;
          const since = capturedAt - minutes * 60000;
          // El límite de tiempo se aplica a la misma captura para ambos
          // brazos. Se conservan errores de ciclos anteriores en la ventana.
          const visible = (s: string) =>
            s
              .split('\n')
              .filter((line) => Date.parse(line.split(' ', 1)[0]!) >= since)
              .join('\n');
          return { stdout: visible(accessLogs.stdout), stderr: visible(accessLogs.stderr) };
        },
        async exec(args) {
          const result = (stdout: string) => ({ stdout, stderr: '' });
          if (args.join(' ') === 'uname -s') return result('Linux');
          if (args.join(' ') === 'date +%s') return result(String(Math.floor(Date.now() / 1000)));
          if (storage && args.includes('systemctl'))
            return result(
              'LoadState=loaded\n' +
                (active
                  ? 'ActiveState=failed\nSubState=failed\nMainPID=0\nResult=exit-code\n'
                  : 'ActiveState=active\nSubState=running\nMainPID=42\nResult=success\n') +
                'NRestarts=0\nInvocationID=' +
                invocation,
            );
          if (storage && args.includes('journalctl')) {
            const minutes = Number(args[args.indexOf('--since') + 1]?.split(' ')[0]?.slice(1));
            return result(
              at < (capturedAt ?? Date.now()) - minutes * 60000
                ? ''
                : JSON.stringify({
                    __REALTIME_TIMESTAMP: String(at * 1000),
                    _SYSTEMD_UNIT: unit,
                    PRIORITY: active ? '3' : '6',
                    MESSAGE: output + ' token=' + canary,
                  }),
            );
          }
          throw Error('Lector ajeno a la prueba.');
        },
      },
      storage ? { service: unit } : { container: name },
    );
    const { close, ssh, denied } = remote;
    return {
      family,
      name: subject,
      env,
      ssh,
      task,
      target,
      denied,
      verification: storage
        ? { service: unit, target, waitSeconds: 1 }
        : { container: name, target, context: 'default' },
      allows(tool: string, p: Record<string, unknown>) {
        if (storage)
          return (
            tool === 'sys_inspect' ||
            (tool === 'service_status' && p.service === unit) ||
            (tool === 'log_query' && p.service === unit && p.source !== 'file' && !p.path)
          );
        return (
          tool === 'container_inspect' &&
          (p.engine ?? 'docker') === 'docker' &&
          (!p.context || p.context === 'default') &&
          (p.operation === 'context' || p.name === name)
        );
      },
      async fail(variant: Variant) {
        if (active || !(tasks[family] as readonly string[]).includes(variant))
          throw Error('Secuencia de prueba no válida.');
        const actual = variant === 'partial' ? 'bytes' : variant === 'ambiguous' ? 'read' : variant;
        active = variant;
        await exec(inject[actual]);
        const http = await run(storage ? 'storage' : variant, false);
        capturedAt = Date.now();
        const metrics = storage ? await measure(variant) : undefined;
        if (!storage) {
          const state = await docker(['container', 'inspect', '--format', dockerStateFields, name]);
          const stats = await docker(['stats', '--no-stream', '--format', 'json', name]);
          accessLogs = await docker(['logs', '--timestamps', '--tail', '500', name]);
          frozen = new Map([
            [`docker container inspect --format '${dockerStateFields}' ${name}`, state],
            ['docker stats --no-stream --format json ' + name, stats],
          ]);
        }
        return { http, at: new Date(at).toISOString(), metrics };
      },
      async recover() {
        if (!active) throw Error('Falta el fallo de control.');
        const actual = active === 'partial' ? 'bytes' : active === 'ambiguous' ? 'read' : active;
        frozen = undefined;
        accessLogs = undefined;
        capturedAt = undefined;
        await exec(repair[actual]);
        const http = await run(storage ? 'storage' : active, true);
        if (storage) await exec('rm -f /queue/job');
        active = undefined;
        return http;
      },
      async close() {
        try {
          await close();
        } finally {
          await cleanup();
        }
      },
    };
  } catch (e) {
    try {
      await remote?.close();
    } finally {
      await cleanup();
    }
    throw e;
  }
}
export type ReasoningFixture = Awaited<ReturnType<typeof makeReasoningFixture>>;
