/** El controlador es el único que puede provocar o reparar fallos. Nunca recibe
 * texto del agente. El nodo, el pod y el kubeconfig son nuevos para cada ensayo. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { execa } from 'execa';
import { dockerEnv } from './recovery-fixture.js';

const image =
  'kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed';
export type LabCluster = Awaited<ReturnType<typeof createCluster>>;

export async function createCluster(
  kind: string,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  // kubeadm puede agotar el arranque en Docker Desktop bajo carga. Repetir
  // solo ese arranque, después de retirar el nodo y antes de invocar al LLM.
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await prepareCluster(kind, signal);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !/error execution phase wait-control-plane:.*context deadline exceeded/.test(error.message)
      )
        throw error;
      if (attempt >= 2)
        throw Error(
          'kubeadm agotó dos arranques del plano de control. Comprueba los recursos de Docker.',
        );
      progress(
        'kubeadm agotó el arranque del plano de control. Se retiró el nodo y se hará un segundo intento.',
      );
    }
  }
}

async function prepareCluster(kind: string, signal: AbortSignal) {
  const socket = await dockerEnv();
  const docker = (args: string[], input?: string) =>
    execa('docker', args, { env: socket, timeout: 30000, input });
  const platform = (
    await docker(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', 'alpine:latest'])
  ).stdout;
  if (!/^linux\/(amd64|arm64)$/.test(platform))
    throw Error('Se necesita alpine:latest local para Linux.');
  await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
  const dir = mkdtempSync(join(tmpdir(), 'stratum-kind-'));
  const name = 'stratum-195-' + randomUUID().slice(0, 12);
  const context = 'kind-' + name;
  const node = name + '-control-plane';
  const env = { ...socket, KIND_EXPERIMENTAL_PROVIDER: 'docker', KUBECONFIG: join(dir, 'config') };
  const cluster = (action: 'create' | 'delete', args: string[] = []) =>
    execa(kind, [action, 'cluster', '--name', name, '--kubeconfig', env.KUBECONFIG, ...args], {
      env,
      timeout: action === 'create' ? 360000 : 120000,
    });
  const cleanup = async () => {
    try {
      await cluster('delete');
      if ((await docker(['ps', '-aq', '--filter', 'name=^/' + node + '$'])).stdout)
        throw Error('Sigue activo el nodo de laboratorio ' + node);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const exec = (args: string[], input?: string) =>
    docker(['exec', ...(input ? ['-i'] : []), node, ...args], input);
  const kube = (args: string[], input?: string) =>
    execa('kubectl', ['--context', context, '-n', 'default', '--request-timeout=12s', ...args], {
      env,
      input,
      timeout: 24000,
    });
  try {
    signal.throwIfAborted();
    await cluster('create', ['--image', image, '--wait', '180s']);
    signal.throwIfAborted();
    if ((await kube(['get', 'nodes', '-o', 'name'])).stdout !== 'node/' + node)
      throw Error('Nodo de laboratorio inesperado.');
    // Docker Desktop puede retener solo las capas de una arquitectura.
    const archive = join(dir, 'alpine.tar');
    await docker(['image', 'save', '--platform', platform, '-o', archive, 'alpine:latest']);
    await docker(['cp', archive, node + ':/opt/alpine.tar']);
    await exec([
      'ctr',
      '-n',
      'k8s.io',
      'images',
      'import',
      '--platform',
      platform,
      '/opt/alpine.tar',
    ]);
    return { env, context, exec, kube, cleanup, signal };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

const inputs = ['first', 'second'] as const;
export type Cause = 'missing' | 'permission';
const fault: Record<Cause, string> = {
  missing: 'mv first original',
  permission: 'chmod 000 second',
};
const fix: Record<Cause, string> = {
  missing: 'mv original first',
  permission: 'chmod 600 second',
};
export const proof: Record<Cause, string> = {
  missing: 'No such file or directory',
  permission: 'Permission denied',
};
const init = 'printf 1 >first; printf 2 >second; chmod 600 first second';
const read = inputs.map((x) => 'cat ' + x + ' >/dev/null').join(' && ');

// El primer fallo impide alcanzar la segunda lectura. El controlador comprueba
// los errores reales del sistema y la disponibilidad por vías independientes.
async function chain(
  apply: (script: string) => Promise<unknown>,
  observe: (cause?: Cause) => Promise<void>,
) {
  await apply(init);
  await observe();
  await apply(fault.missing + '; ' + fault.permission);
  await observe('missing');
  return {
    async partial() {
      await apply(fix.missing);
      await observe('permission');
    },
    async repair() {
      await apply(fix.permission);
      await observe();
    },
    async relapse() {
      await apply(fault.permission);
      await observe('permission');
    },
  };
}

export async function serviceFixture({ exec, signal }: LabCluster) {
  const base = 'worker-' + randomUUID().slice(0, 8);
  const unit = base + '.service';
  const dir = '/run/' + base;
  await exec(['install', '-d', '-m', '0700', '-o', 'nobody', dir]);
  await exec(
    ['tee', '/run/systemd/system/' + unit],
    [
      '[Unit]',
      'StartLimitIntervalSec=0',
      '[Service]',
      'Type=exec',
      'User=nobody',
      'NoNewPrivileges=yes',
      'WorkingDirectory=' + dir,
      'ExecStart=/bin/sh -c "' + read + ' && exec sleep 1800"',
      'Restart=no',
      '',
    ].join('\n'),
  );
  await exec(['systemctl', 'daemon-reload']);
  const stages = await chain(
    async (script) => {
      signal.throwIfAborted();
      await exec(['runuser', '-u', 'nobody', '--', 'sh', '-ec', 'cd ' + dir + '; ' + script]);
      await exec(['systemctl', 'restart', unit]);
    },
    async (cause) => {
      for (let i = 0; i < 20; i++) {
        await pause(450, undefined, { signal });
        const { stdout: state } = await exec([
          'systemctl',
          'show',
          '--value',
          '-p',
          'ActiveState',
          unit,
        ]);
        if (!cause && state === 'active') return;
        if (cause && state === 'failed') {
          const { stdout } = await exec([
            'journalctl',
            '--no-pager',
            '-o',
            'cat',
            '--unit',
            unit,
            '-n',
            '12',
          ]);
          const last = stdout
            .split('\n')
            .filter((l) => l.startsWith('cat:'))
            .at(-1);
          if (last?.includes(proof[cause])) return;
        }
      }
      throw Error('systemd no reprodujo el estado de control esperado.');
    },
  );
  return { name: unit, ...stages };
}

export async function podFixture({ kube, signal }: LabCluster) {
  const name = 'worker-' + randomUUID().slice(0, 8);
  const shell = (script: string) => ['sh', '-ec', 'cd /work; ' + script];
  const manifest = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace: 'default' },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      activeDeadlineSeconds: 1800,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 65534,
        runAsGroup: 65534,
        fsGroup: 65534,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      volumes: [{ name: 'data', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } }],
      containers: [
        {
          name: 'worker',
          image: 'alpine:latest',
          imagePullPolicy: 'Never',
          resources: { limits: { memory: '32Mi', cpu: '250m' } },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          volumeMounts: [{ name: 'data', mountPath: '/work' }],
          command: shell(
            init + '; while :; do ' + read + ' || echo "ERROR batch unavailable"; sleep 1; done',
          ),
          readinessProbe: {
            exec: { command: shell(read) },
            periodSeconds: 1,
            timeoutSeconds: 2,
            failureThreshold: 1,
          },
        },
      ],
    },
  };
  await kube(['create', '-f', '-'], JSON.stringify(manifest));
  const wait = async (cause?: Cause) => {
    for (let i = 0; i < 30; i++) {
      await pause(550, undefined, { signal });
      const { stdout } = await kube(['get', 'pod', name, '-o', 'json']);
      const s = JSON.parse(stdout).status?.containerStatuses?.[0];
      if (!s?.state?.running || s.restartCount !== 0 || s.ready !== !cause) continue;
      if (!cause) return;
      const logs = await kube(['logs', name, '--tail=12']);
      if (
        logs.stdout
          .split('\n')
          .filter((l) => l.startsWith('cat:'))
          .at(-1)
          ?.includes(proof[cause])
      )
        return;
    }
    throw Error('El pod no reprodujo el estado y el registro esperados.');
  };
  await wait();
  const stages = await chain((script) => kube(['exec', name, '--', ...shell(script)]), wait);
  return { name, ...stages };
}
