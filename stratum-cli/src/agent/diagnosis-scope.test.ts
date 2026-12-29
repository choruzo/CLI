import { it, expect, describe } from 'vitest';
import {
  diagnosisSchemas,
  diagnosisScope,
  diagnosisVeto,
  availableInDiagnosis,
  diagnosisLimits,
  workloadNames,
} from './diagnosis-scope.js';
import { configWithHost } from '../tools/ssh/ssh-test-utils.js';
import { StratumConfigSchema } from '../config/schema.js';
import { ToolRegistry } from '../tools/registry.js';
import { diagnosisTool } from '../tools/infra/diagnosis.js';
import { sysInspectTool } from '../tools/infra/system.js';
import { logQueryTool } from '../tools/infra/logs.js';
import { serviceStatusTool } from '../tools/infra/service.js';
import { createExecTool } from '../tools/exec/exec.js';
import { recallDecisionsTool } from '../tools/memory/recall-decisions.js';
import { containerInspectTool, kubeInspectTool } from '../tools/infra/workloads.js';

describe('destinos de diagnóstico', () => {
  it('ofrece solo el contenedor Docker pedido, sin alterar el contrato para otras sesiones', () => {
    const registry = new ToolRegistry();
    registry.register(containerInspectTool);
    const tools = registry.toToolSchemas();
    const original = structuredClone(tools);
    const request =
      'En el equipo local investiga el contenedor Docker api.1 --context=lab y redacta el post mortem.';
    const scope = diagnosisScope(request);
    const narrowed = diagnosisSchemas(tools, scope);
    expect(narrowed[0]?.function.parameters).toMatchObject({
      properties: {
        name: { enum: ['api.1'] },
        context: { enum: ['lab'] },
        engine: { enum: ['docker'] },
        operation: { enum: ['context', 'inspect', 'stats', 'logs'] },
        minutes: { description: expect.stringMatching(/Only for logs/) },
      },
    });
    expect(tools).toEqual(original);
    expect(
      diagnosisSchemas(
        tools,
        diagnosisScope('Investiga el contenedor Podman portal. Redacta el post mortem.'),
      ),
    ).toEqual(original);
    expect(
      diagnosisVeto(
        {
          id: 'c',
          name: 'container_inspect',
          input: { name: 'api.1', operation: 'logs', context: 'lab', engine: 'podman' },
        },
        scope,
      ),
    ).toContain('engine=docker');
    expect(
      containerInspectTool.schema.safeParse({ name: 'api.1', operation: 'inspect', minutes: 1 })
        .success,
    ).toBe(false);
  });
  it('acota el pod y los lectores del post mortem conservando las propuestas pedidas y el registro general', () => {
    const registry = new ToolRegistry();
    registry.register(kubeInspectTool);
    registry.register(containerInspectTool);
    registry.register(diagnosisTool);
    const tools = registry.toToolSchemas();
    const original = structuredClone(tools);
    const request =
      'En este equipo local investiga el pod api-0 de Kubernetes en el contexto dev y namespace ops. Redacta el post mortem.';
    const scope = diagnosisScope(request);
    const narrowed = (task: string) =>
      diagnosisSchemas(tools, diagnosisScope(task)).map(
        (t) => t.function.parameters.properties as Record<string, { enum: string[] }>,
      );
    const [pod, ledger] = narrowed(request);
    expect(scope.workload?.name).toBe('api-0');
    expect(pod).toMatchObject({
      name: { enum: ['api-0'] },
      context: { enum: ['dev'] },
      namespace: { enum: ['ops'] },
      operation: { enum: ['context', 'pods', 'events', 'describe', 'logs'] },
    });
    expect(ledger!.action!.enum).not.toContain('remediation');
    expect(ledger!.check!.enum).toEqual(['k8s_inspect']);
    expect(narrowed(request + ' Incluye un plan de reversión.')[1]!.action!.enum).toContain(
      'remediation',
    );
    expect(tools).toEqual(original);
  });
  it('distingue el alias SSH del contexto activo sin inventar un contexto', () => {
    const registry = new ToolRegistry();
    registry.register(containerInspectTool);
    const tools = registry.toToolSchemas();
    const scope = diagnosisScope(
      'El contenedor Docker web en ssh:lab ha dejado de responder. Redacta el post mortem.',
    );
    const params = diagnosisSchemas(tools, scope)[0]!.function.parameters.properties;
    expect(params).toMatchObject({ name: { enum: ['web'] }, target: { enum: ['ssh:lab'] } });
    expect(params).not.toHaveProperty('context');
    expect(tools[0]!.function.parameters.properties).toHaveProperty('context');
  });
  it('ofrece assess sin duplicar la creación de hipótesis y permite completar las que sigan abiertas', () => {
    const registry = new ToolRegistry();
    registry.register(diagnosisTool);
    const tools = registry.toToolSchemas();
    const before = structuredClone(tools);
    const request = 'Investiga en ssh:lab el fallo de api.service. Prepara el post mortem.';
    const view = (canObserve = false, extra = '') =>
      diagnosisSchemas(tools, diagnosisScope(request + extra), { active: true, canObserve })[0]!
        .function.parameters.properties as Record<string, { enum: string[] }>;
    const fresh = view();
    expect(fresh.action!.enum).toEqual(
      expect.arrayContaining(['assess', 'history', 'close', 'inconclusive']),
    );
    for (const action of ['hypothesis', 'observe', 'confirm', 'refute', 'defer'])
      expect(fresh.action!.enum).not.toContain(action);
    expect(fresh).not.toHaveProperty('evidence');
    expect(fresh).not.toHaveProperty('hypothesis');
    expect(fresh).toHaveProperty('observations.items.properties.evidence');
    expect(fresh.verdict!.enum).toEqual(['confirm', 'refute', 'defer']);
    expect(view(true).action!.enum).toContain('observe');
    expect(view(true)).toHaveProperty('evidence');
    expect(view(true)).toHaveProperty('hypothesis');
    expect(view(false, ' Incluye un plan de reversión.')).toHaveProperty('hypothesis');
    expect(tools).toEqual(before);
  });
  it('solo ofrece la elección de antecedentes tras la recuperación y respeta la exclusión del operador', () => {
    const registry = new ToolRegistry();
    registry.register(containerInspectTool);
    registry.register(diagnosisTool);
    const tools = registry.toToolSchemas();
    const before = structuredClone(tools);
    const request = 'Analiza el contenedor Docker web en local y redacta el post mortem.';
    const view = (recall: boolean | 'context', extra = '') =>
      diagnosisSchemas(tools, diagnosisScope(request + extra), { active: true, recall })[1]!
        .function.parameters.properties as Record<string, { enum: string[] }>;
    expect(view(false).action!.enum).not.toContain('symptom');
    expect(view(false).precedent).toBeUndefined();
    for (const scope of [
      undefined,
      diagnosisScope('Investiga el fallo local y compara con soluciones anteriores.'),
    ]) {
      const current = diagnosisSchemas(tools, scope, { active: true, recall: true }).find(
        (t) => t.function.name === 'diagnosis',
      );
      expect(current?.function.parameters.properties).toBeDefined();
      expect(current?.function.parameters.properties).not.toHaveProperty('precedent');
    }
    expect(view(false, ' Sin usar la memoria.').action!.enum).not.toContain('history');
    expect(view(true, ' Sin usar la memoria.').precedent).toBeUndefined();
    expect(view(true).verification).toMatchObject({
      description: expect.stringMatching(/health checks/),
    });
    expect(view(true).precedent).toBeDefined();
    expect(view('context').precedent).toMatchObject({
      description: expect.stringMatching(/unique favorable M/),
    });
    expect(view('context', ' Sin historial.').precedent).toBeUndefined();
    expect(tools).toEqual(before);
  });
  it('guía el post mortem de una unidad por los lectores que dejan evidencias comparables', () => {
    const registry = new ToolRegistry();
    registry.register(createExecTool(configWithHost('lab', 22)));
    registry.register(recallDecisionsTool);
    registry.register(diagnosisTool);
    registry.register(serviceStatusTool);
    registry.register(logQueryTool);
    registry.register(sysInspectTool);
    const tools = registry.toToolSchemas();
    const before = structuredClone(tools);
    const request =
      'En ssh:lab el servicio cola@azul.service ha dejado de responder. Investiga y redacta el post mortem sin modificar nada.';
    const view = (prompt: string, offered = tools) =>
      diagnosisSchemas(offered, diagnosisScope(prompt), { active: true });
    for (const suffix of ['', ' Sin usar la memoria de incidentes.']) {
      const shown = view(request + suffix);
      expect(shown.map((t) => t.function.name).sort()).toEqual([
        'diagnosis',
        'log_query',
        'service_status',
        'sys_inspect',
      ]);
      const sys = shown.find((t) => t.function.name === 'sys_inspect')!;
      expect(sys.function.description).toMatch(/ENOSPC.*disks/);
      expect(sys.function.parameters).toEqual(tools.at(-1)!.function.parameters);
      const diagnosis = shown.find((t) => t.function.name === 'diagnosis')!;
      expect(diagnosis.function.parameters.properties).toMatchObject({
        check: { enum: expect.not.arrayContaining(['exec']) },
      });
    }
    for (const prompt of [
      request.replace('post mortem', 'informe'),
      request + ' Ejecuta df -i /var.',
      request + ' Usa exec para comprobar el reloj.',
      request + ' Comprueba también api.service.',
    ])
      expect(view(prompt).map((t) => t.function.name)).toContain('exec');
    expect(
      view(request + ' Consulta también las decisiones del proyecto.').map((t) => t.function.name),
    ).toContain('recall_decisions');
    expect(view(request, tools.slice(0, -1)).map((t) => t.function.name)).toContain('exec');
    expect(
      veto(request, { target: 'ssh:lab', command: 'systemctl restart cola@azul.service' }, 'exec'),
    ).toBeTruthy();
    expect(tools).toEqual(before);
  });

  it('distingue la falta de RAM de la exclusión de antecedentes', () => {
    for (const symptom of [
      'Se quedó sin memoria.',
      'El servidor se ha quedado sin memoria',
      'Está sin memoria disponible.',
      'Pod sin memoria RAM.',
    ]) {
      expect(diagnosisLimits(symptom).history).toBeUndefined();
      expect(diagnosisLimits(symptom + ' Sin memoria de incidentes.').history).toBe('off');
      expect(diagnosisLimits(symptom + ' No uses el historial.').history).toBe('off');
    }
  });
  const veto = (request: string, input: Record<string, unknown>, name = 'net_probe') =>
    diagnosisVeto({ id: 'c', name, input }, diagnosisScope(request));
  it.each([
    'el contenedor Docker api.1 y el contenedor Docker task-2',
    'los contenedores Docker api.1 y task-2',
    'los contenedores Docker api.1, task-2',
    'Docker containers api.1 and task-2',
  ])('mantiene una lista cerrada incluso al reanudar · %s', (named) => {
    const request = 'En el equipo local investiga ' + named + '. Redacta el post mortem.';
    const prior = diagnosisLimits(request);
    const scope = diagnosisScope('ahora el contenedor Docker db', undefined, prior);
    expect(workloadNames(scope.workload)).toEqual(['api.1', 'task-2']);
    for (const name of ['api.1', 'task-2']) {
      expect(veto(request, { operation: 'logs', name }, 'container_inspect')).toBeUndefined();
    }
    for (const input of [
      { operation: 'list' },
      { operation: 'logs', name: 'db' },
      { operation: 'inspect', engine: 'podman', name: 'api.1' },
    ]) {
      expect(diagnosisVeto({ id: 'c', name: 'container_inspect', input }, scope)).toBeTruthy();
    }
    for (const name of ['sys_inspect', 'log_query', 'exec', 'net_probe', 'k8s_inspect'])
      expect(availableInDiagnosis(name, diagnosisScope(request))).toBe(false);
  });
  it('admite varios pods concretos en un mismo contexto y namespace', () => {
    const request = 'Analiza pods a, b y c en namespace frontend --context lab, en serie.';
    const scope = diagnosisScope(request);
    expect(scope.workload).toMatchObject({
      name: 'a',
      additional: ['b', 'c'],
      namespace: 'frontend',
      context: 'lab',
    });
    expect(availableInDiagnosis('delegate_task', scope)).toBe(false);
    const base = { name: 'b', context: 'lab', namespace: 'frontend', operation: 'logs' };
    expect(veto(request, base, 'k8s_inspect')).toBeUndefined();
    for (const extra of [
      { name: 'c1' },
      { context: 'other' },
      { namespace: 'other' },
      { operation: 'deployments' },
    ])
      expect(veto(request, { ...base, ...extra }, 'k8s_inspect')).toBeTruthy();
  });
  it.each([
    'el contenedor Docker api y el contenedor Podman worker',
    'el pod api en namespace ops y el pod api en namespace prod',
    'el pod a --context qa y el pod b --context prod',
    'el contenedor Docker api en ssh:one y el contenedor Docker worker en ssh:two',
    'los pods a, b, c, d y e',
    'los pods a,b,c,d,e',
    'pods a, b, c, d, and e',
  ])('exige aclaración antes de consultar un ámbito ambiguo · %s', (request) => {
    const scope = diagnosisScope(request);
    expect(scope.ambiguousWorkload).toBe(true);
    for (const name of [
      'delegate_task',
      'exec',
      'log_query',
      'k8s_inspect',
      'container_inspect',
      'net_probe',
    ])
      expect(availableInDiagnosis(name, scope)).toBe(false);
    expect(availableInDiagnosis('question', scope)).toBe(true);
  });
  it('impone el contenedor y el motor escritos por la persona incluso si se inventa una llamada', () => {
    const request = 'El contenedor Docker web-1 no arranca. Investiga sin modificar nada.';
    const scope = diagnosisScope(request);
    expect(scope.workload).toMatchObject({ name: 'web-1', engine: 'docker' });
    for (const name of ['sys_inspect', 'exec', 'log_query', 'k8s_inspect', 'grep', 'read_file'])
      expect(availableInDiagnosis(name, scope)).toBe(false);
    for (const input of [
      { operation: 'list' },
      { operation: 'logs', name: 'db' },
      { operation: 'inspect', engine: 'podman', name: 'web-1' },
    ])
      expect(veto(request, input, 'container_inspect')).toBeTruthy();
    expect(
      veto(request, { operation: 'inspect', name: 'web-1' }, 'container_inspect'),
    ).toBeUndefined();
    expect(
      availableInDiagnosis(
        'sys_inspect',
        diagnosisScope(request + ' Revisa también los recursos del host.'),
      ),
    ).toBe(true);
    expect(diagnosisScope('Investiga el contenedor Docker que falla').workload).toBeUndefined();
  });
  it('comprueba el pod y namespace en las lecturas, incluso al reanudar', () => {
    const p = 'Investiga el pod Kubernetes portal-0 en el namespace ops. Redacta el post mortem.';
    const scope = diagnosisScope(p);
    expect(diagnosisScope('Prepara el post-mortem.').postMortem).toBe(true);
    expect(diagnosisScope('Escribe un post monten.').postMortem).toBe(true);
    expect(scope.postMortem).toBe(true);
    expect(scope.workload).toMatchObject({ name: 'portal-0', namespace: 'ops' });
    for (const input of [
      { operation: 'pods' },
      { operation: 'describe', name: 'portal-0' },
      { operation: 'logs', name: 'api', namespace: 'ops' },
      { operation: 'events', name: 'portal-0', namespace: 'admin' },
      { operation: 'services', name: 'portal-0', namespace: 'ops' },
    ])
      expect(veto(p, input, 'k8s_inspect')).toBeTruthy();
    expect(
      veto(p, { operation: 'events', name: 'portal-0', namespace: 'ops' }, 'k8s_inspect'),
    ).toBeUndefined();
    expect(veto(p, { operation: 'context' }, 'k8s_inspect')).toBeUndefined();
    expect(diagnosisScope('continúa', undefined, { workload: scope.workload }).workload).toEqual(
      scope.workload,
    );
  });
  it('fija el contexto literal y el namespace del operador sin adivinar otros al reanudar', () => {
    for (const selector of [
      '--namespace=ops',
      '-n ops',
      'namespace:ops',
      'espacio de nombres ops',
    ]) {
      const request = 'Investiga el pod web-0 ' + selector + ' --context lab/eu-1.';
      const input = { operation: 'events', name: 'web-0', namespace: 'ops', context: 'lab/eu-1' };
      expect(veto(request, input, 'k8s_inspect')).toBeUndefined();
      expect(veto(request, { ...input, context: undefined }, 'k8s_inspect')).toBeTruthy();
      expect(veto(request, { ...input, context: 'otro' }, 'k8s_inspect')).toBeTruthy();
      expect(veto(request, { ...input, namespace: 'otro' }, 'k8s_inspect')).toBeTruthy();
      const { workload } = diagnosisScope(request);
      expect(diagnosisScope('continúa', undefined, { workload }).workload).toMatchObject({
        context: 'lab/eu-1',
        namespace: 'ops',
      });
    }
    const pod = 'Investiga el pod web-0 en el contexto actual local';
    const read = { operation: 'describe', name: 'web-0' };
    expect(veto(pod, read, 'k8s_inspect')).toBeUndefined();
    expect(veto(pod, { ...read, namespace: 'inventado' }, 'k8s_inspect')).toBeTruthy();
    const docker = 'Investiga el contenedor Docker web contexto=desktop-linux';
    expect(veto(docker, { operation: 'logs', name: 'web' }, 'container_inspect')).toBeTruthy();
    expect(
      veto(
        docker,
        { operation: 'logs', name: 'web', context: 'desktop-linux' },
        'container_inspect',
      ),
    ).toBeUndefined();
  });
  it('no sustituye un servidor remoto sin resolver por el equipo local o por un alias cualquiera', () => {
    const guard = (scope: ReturnType<typeof diagnosisScope>, target: string) =>
      diagnosisVeto({ id: 'x', name: 'sys_inspect', input: { target } }, scope);
    const request = 'Investiga el servidor de producción. Guarda un informe local.';
    const none = diagnosisScope(request, StratumConfigSchema.parse({}));
    expect(guard(none, 'local')).toBeTruthy();
    const single = configWithHost('prod-main', 22);
    expect(guard(diagnosisScope(request, single), 'ssh:prod-main')).toBeUndefined();
    const many = configWithHost(
      'prod-main',
      22,
      {},
      { 'prod-west': { host: '192.0.2.55', user: 'ops', useAgent: true } },
    );
    expect(guard(diagnosisScope(request, many), 'ssh:prod-main')).toBeTruthy();
    const literal = diagnosisScope('Investiga el servidor 192.0.2.55', many);
    expect(guard(literal, 'ssh:prod-west')).toBeUndefined();
    expect(guard(literal, 'ssh:prod-main')).toBeTruthy();
  });
  it('excluye las sondas inventadas y otras vías de red durante un incidente', () => {
    const prompt =
      'Investiga el servidor ssh:web sin modificar nada. La aplicación es portal.service.';
    expect(availableInDiagnosis('net_probe', diagnosisScope(prompt))).toBe(false);
    expect(veto(prompt, { operation: 'dns', host: 'example.org' })).toBeTruthy();
    for (const name of ['web_fetch', 'browser_navigate', 'web_search', 'mcp__test__fetch'])
      expect(veto(prompt, {}, name)).toBeTruthy();
    const target = 'ssh:web';
    expect(veto(prompt, { target, command: 'curl example.org' }, 'exec')).toBeTruthy();
    expect(veto(prompt, { command: 'df -i /var' }, 'exec')).toMatch(/target/);
    expect(veto(prompt, { target, command: 'df -i /var' }, 'exec')).toBeUndefined();
    for (const command of [
      'systemctl status nginx --no-pager',
      'journalctl -u nginx -n 20 --no-pager',
      'ss -ltnp',
    ])
      expect(veto(prompt, { target, command }, 'exec')).toBeUndefined();
    expect(veto(prompt, { target, command: 'uptime', cwd: '/tmp' }, 'exec')).toBeTruthy();
    for (const command of [
      'systemctl restart nginx --no-pager',
      'systemctl status --host=otro --no-pager',
      'systemctl status nginx --no-pager; date',
      'systemctl status nginx --no-pager | cat',
      'journalctl -u nginx -n 201 --no-pager',
      'journalctl -u * -n 20 --no-pager',
      'journalctl -u nginx -n 20 --no-pager --file=/tmp/demo',
      'ss -K',
      'ss -ltnp -K',
      'hostname nuevo',
      'systemctl --host=otro status portal',
      'journalctl --machine=otro',
      'date -s 00:00',
      'ip netns exec otro uptime',
    ])
      expect(veto(prompt, { target, command }, 'exec')).toBeTruthy();
    const resumed = diagnosisScope('continúa', undefined, undefined, ['ssh:web']);
    expect(availableInDiagnosis('read_file', resumed)).toBe(false);
    const fixed = diagnosisScope('Es ssh:web', undefined, { remote: [] });
    expect(fixed.remote).toEqual(['ssh:web']);
    expect(diagnosisScope('Ahora ssh:other', undefined, { remote: ['ssh:web'] }).remote).toEqual([
      'ssh:web',
    ]);
    expect(veto(prompt, { target, source: 'system' }, 'log_query')).toBeUndefined();
    expect(
      veto(prompt, { target, source: 'file', path: '/var/log/syslog' }, 'log_query'),
    ).toBeTruthy();
    expect(
      veto(
        prompt + ' Lee /var/log/syslog.',
        { target, source: 'file', path: '/var/log/syslog' },
        'log_query',
      ),
    ).toBeUndefined();
    expect(veto(prompt, { target, command: 'cat /var/log/syslog' }, 'exec')).toBeTruthy();
    expect(veto(prompt, { path: 'data.md' }, 'read_file')).toBeTruthy();
  });
  it('enlaza puerto y host e impide cambios de destino, ruta o resolvedor', () => {
    const p = 'Investiga https://api.example.org/health y db.example.org:5432';
    expect(veto(p, { operation: 'http', url: 'https://api.example.org/health' })).toBeUndefined();
    expect(veto(p, { operation: 'http', url: 'https://api.example.org/admin' })).toBeTruthy();
    expect(veto(p, { operation: 'tcp', host: 'db.example.org', port: 5432 })).toBeUndefined();
    expect(veto(p, { operation: 'tcp', host: 'api.example.org', port: 5432 })).toBeTruthy();
    expect(veto(p, { operation: 'dns', host: 'db.example.org', server: '192.0.2.1' })).toBeTruthy();
    expect(
      veto('SSH en 192.0.2.55 puerto 22', { operation: 'tcp', host: '192.0.2.55', port: 22 }),
    ).toBeUndefined();
  });
});
