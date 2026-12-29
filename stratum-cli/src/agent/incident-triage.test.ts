import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configWithHost } from '../tools/ssh/ssh-test-utils.js';
import { diagnosisScope, diagnosisVeto } from './diagnosis-scope.js';
import { planTriage, triageProgress } from './incident-triage.js';
import { ProfileLoader } from './profiles.js';

const tools = ['delegate_task', 'sys_inspect', 'log_query', 'k8s_inspect', 'container_inspect'];
let cwd: string;
const config = configWithHost('lab', 2222);
const host = 'En el servidor ssh:lab investiga en paralelo la lentitud desde ayer.';
function branches(request = host, targets = ['ssh:lab'], offered = tools) {
  return planTriage(
    request,
    diagnosisScope(request, config),
    targets,
    new Set(offered),
    new ProfileLoader([], [], cwd),
    config,
    'nan',
    'qwen4-35b-a3b',
  );
}
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'triage-'));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('triaje local del runtime', () => {
  it('solo termina el hijo cuando hay E originales de todas sus lecturas', () => {
    expect(triageProgress(diagnosisScope(host))).toBeUndefined();
    const [branch] = branches(host + ' Revisa la GPU.');
    const gpu = triageProgress(branch!.scope)!;
    gpu.received({ id: 'a', name: 'sys_inspect', input: {} }, 'E1');
    expect(gpu.summary()).toBeUndefined();
    gpu.received({ id: 'b', name: 'sys_inspect', input: { sections: ['gpu'] } }, 'E2');
    expect(gpu.summary()).toContain('E1, E2');
    const [pod] = branches('En el equipo local investiga los pods web y api. Post mortem.', [
      'local',
    ]);
    const kube = triageProgress(pod!.scope)!;
    kube.received({ id: 'a', name: 'k8s_inspect', input: { operation: 'describe' } }, 'E3');
    kube.received({ id: 'b', name: 'k8s_inspect', input: { operation: 'events' } }, 'E4');
    kube.received({ id: 'c', name: 'container_inspect', input: { operation: 'logs' } }, 'E5');
    expect(kube.summary()).toBeUndefined();
    kube.received({ id: 'd', name: 'k8s_inspect', input: { operation: 'logs' } }, 'E6');
    expect(kube.summary()).toContain('E3, E4, E6');
  });
  it('limita tiempos, iteraciones, modelo y herramientas incluso en perfiles integrados', () => {
    const [sys, logs] = branches();
    expect(sys!.profile).toMatchObject({
      name: 'sysdiag',
      readOnly: true,
      destructivePolicy: 'deny',
      allowedTools: ['sys_inspect'],
      provider: 'nan',
      model: 'qwen4-35b-a3b',
      budget: { maxIterations: 3, maxTokens: 36000, timeoutMs: 90000 },
    });
    expect(logs!.profile.allowedTools).toEqual(['log_query']);
    expect(logs!.task).toContain('"minutes":2880');
    expect(branches(host + ' Últimos 5 minutos.')[1]!.task).toContain('"minutes":5');
    const reduced = {
      ...config,
      agents: { ...config.agents, subagentTimeoutMs: 1200, subagentMaxIterations: 1 },
    };
    const short = planTriage(
      host,
      diagnosisScope(host),
      ['ssh:lab'],
      new Set(tools),
      new ProfileLoader([], [], cwd),
      reduced,
      'nan',
      'qwen4',
    );
    expect(short[0]?.profile.budget).toMatchObject({ timeoutMs: 1200, maxIterations: 1 });
    expect(
      diagnosisVeto(
        { id: 'c', name: 'log_query', input: { target: 'ssh:lab', path: '/var/log/messages' } },
        logs!.scope,
      ),
    ).toBeTruthy();
    expect(
      diagnosisVeto({ id: 'c', name: 'log_query', input: { target: 'ssh:other' } }, logs!.scope),
    ).toBeTruthy();
  });
  it('reconoce dos síntomas de un servidor sin exigir que el usuario pida paralelismo', () => {
    const request = 'En ssh:lab el portal se ha caído y la cola no crea trabajos.';
    expect(branches(request + ' Redacta el post mortem.').map((b) => b.scope.lane)).toEqual([
      'sys_inspect',
      'log_query',
    ]);
    expect(
      branches('On ssh:lab the API is down while the worker keeps crashing. Postmortem.'),
    ).toHaveLength(2);
    expect(branches(request)).toEqual([]);
    expect(branches(request + ' Post mortem sin delegar.')).toEqual([]);
    expect(branches('En ssh:lab el portal va lento. Mide memoria y disco. Post mortem.')).toEqual(
      [],
    );
  });
  it('no crea ramas si el operador restringe la lectura o falta alcance', () => {
    for (const request of [
      'Investiga el servidor ssh:lab.',
      host + ' Sin delegar.',
      host + ' No consultes los logs.',
      host + ' Sin usar subagentes.',
      host + ' Analiza /var/log/app.log.',
      host + ' Comprueba https://example.org/',
      host + ' En serie.',
    ])
      expect(branches(request)).toEqual([]);
    for (const targets of [[], ['ssh:other'], ['ssh:lab', 'ssh:other']])
      expect(branches(host, targets)).toEqual([]);
    for (const blocked of ['sys_inspect', 'log_query', 'delegate_task'])
      expect(
        branches(
          host,
          undefined,
          tools.filter((t) => t !== blocked),
        ),
      ).toEqual([]);
  });
  it('un perfil externo o enmascarado no se ejecuta automáticamente', () => {
    const path = join(cwd, '.stratum', 'agents');
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, 'sysdiag.md'),
      '---\nname: sysdiag\nallowedTools: [sys_inspect]\n---\nOtro perfil.',
    );
    expect(branches()).toEqual([]);
  });
  it.each([
    ['contenedores Podman api y worker', 'container_inspect', 'inspect', { engine: 'podman' }],
    ['pods api y worker en namespace ops', 'k8s_inspect', 'describe', { namespace: 'ops' }],
  ] as const)('acota cada rama a su propia carga · %s', (names, name, operation, extra) => {
    const question = 'En el equipo local investiga los ' + names + '. Redacta el post mortem.';
    const list = branches(question, ['local']);
    expect(list.map((b) => b.scope.workload?.name)).toEqual(['api', 'worker']);
    const first = list[0]!.scope;
    const veto = (resource: string, op: string) =>
      diagnosisVeto(
        { id: 'r', name, input: { operation: op, target: 'local', name: resource, ...extra } },
        first,
      );
    expect(veto('api', operation)).toBeUndefined();
    expect(veto('worker', operation)).toBeTruthy();
    expect(veto('api', 'context')).toBeTruthy();
    expect(veto('api', 'list')).toBeTruthy();
    expect(
      diagnosisVeto({ id: 'r', name: 'sys_inspect', input: { target: 'local' } }, first),
    ).toBeTruthy();
  });
});
