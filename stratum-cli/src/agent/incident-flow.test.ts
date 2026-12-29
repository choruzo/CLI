import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { StratumAgent } from './core.js';
import { ReactLoop } from './harness.js';
import { RuntimeInbox } from './inbox.js';
import { ProfileLoader } from './profiles.js';
import { IncidentLedger, restoreIncident } from './incident.js';
import { recordResolution } from '../session/incident-knowledge.js';
import { ToolRegistry } from '../tools/registry.js';
import { registerBuiltinTools } from '../tools/index.js';
import { createSessionEnv } from '../runtime/session-env.js';
import { StratumConfigSchema, type StratumConfig } from '../config/schema.js';
import { MockProvider, makeTextRound, makeToolCallRound } from '../providers/mock.js';
import type { CompletionRequest, OpenAIStreamChunk } from '../providers/base.js';
import type { AgentEvent, Message, SubagentRouter } from './types.js';
import type { ProviderRouter } from '../providers/router.js';
import type { PluginHost } from '../plugins/host.js';
import { closeExecRuntime } from '../tools/exec/runtime.js';
import { configWithHost } from '../tools/ssh/ssh-test-utils.js';
import { startTestServer } from '../tools/ssh/test-server.js';

let cwd: string;
let config: StratumConfig;
let registry: ToolRegistry;
const text = makeTextRound('Listo.');
const symptom = 'El portal va lento';
const diagnosis = (
  id: string,
  action: string,
  text?: string,
  hypothesis?: string,
  evidence?: string,
) => makeToolCallRound(id, 'diagnosis', { action, text, hypothesis, evidence });
const open = diagnosis('begin', 'symptom', symptom);
const theory = makeToolCallRound('cpu', 'diagnosis', {
  action: 'hypothesis',
  text: 'CPU saturada',
  check: 'log_query',
});
const observed = diagnosis('observe', 'observe', 'Solo un 10 % de uso', 'H1', 'E1');
const refute = diagnosis('discard', 'refute', 'CPU con margen', 'H1');
const read = makeToolCallRound('read', 'log_query', { path: 'app.log', minutes: 5 });
const end = diagnosis('end', 'inconclusive', 'Faltan datos de la base de datos');
const symptomInput = { action: 'symptom', text: symptom };
const env = () => createSessionEnv({ cwd, env: process.env });

class Recorder extends MockProvider {
  systems: string[] = [];
  offered: string[][] = [];
  override async *complete(req: CompletionRequest) {
    this.systems.push(req.messages[0]?.content ?? '');
    this.offered.push((req.tools ?? []).map((t) => t.function.name));
    yield* super.complete(req);
  }
}
function router(provider: Recorder): SubagentRouter {
  return {
    getActive: () => provider,
    model: 'mock',
    providerName: 'mock',
    contextWindow: 64000,
    hasFallback: false,
    advanceProvider: () => null,
    switchModel: () => {},
  };
}
function agent(rounds: OpenAIStreamChunk[][], extra = {}) {
  const provider = new Recorder(rounds);
  const a = new StratumAgent(
    config,
    { ...router(provider), resetFallback: () => {} } as unknown as ProviderRouter,
    registry,
    { env: env(), profileLoader: new ProfileLoader(cwd), sessionProfile: 'infra', ...extra },
  );
  return { agent: a, provider };
}

function batch(...calls: [string, string, Record<string, unknown>][]): OpenAIStreamChunk[] {
  return [
    {
      choices: [
        {
          index: 0,
          finish_reason: null,
          delta: {
            tool_calls: calls.map(([id, name, args], index) => ({
              index,
              id,
              type: 'function' as const,
              function: { name, arguments: JSON.stringify(args) },
            })),
          },
        },
      ],
    },
    { choices: [{ index: 0, finish_reason: 'tool_calls', delta: {} }] },
  ];
}
function setup(rounds: OpenAIStreamChunk[][], plugins?: PluginHost) {
  const provider = new Recorder(rounds);
  const messages: Message[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: symptom },
  ];
  const incidents = new IncidentLedger(cwd, config);
  const loop = new ReactLoop(provider, registry, messages, config, 'mock', 64000, undefined, {
    incidents,
    env: env(),
    profiles: new ProfileLoader(cwd, [], cwd),
    plugins,
  });
  return {
    loop,
    provider,
    messages,
    incidents,
    report: () => readFileSync(join(cwd, incidents.path!), 'utf8'),
  };
}

async function collect(run: AsyncGenerator<AgentEvent>) {
  const events: AgentEvent[] = [];
  for await (const event of run) events.push(event);
  expect(events.at(-1)?.type).toBe('done');
  expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
  for (const ready of events.filter((e) => e.type === 'tool_call_ready')) {
    if (ready.type !== 'tool_call_ready') continue;
    expect(
      events.filter(
        (e) => (e.type === 'tool_error' || e.type === 'tool_result') && e.id === ready.id,
      ),
    ).toHaveLength(1);
  }
  return events;
}
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'stratum-h19-'));
  writeFileSync(
    join(cwd, 'app.log'),
    new Date(Date.now() - 1000).toISOString() + ' INFO cpu=10% token=private-code\n',
  );
  config = StratumConfigSchema.parse({
    session: { profile: 'infra' },
    tools: { auditLog: false },
    memory: { autoExtract: false },
    skills: { enabled: false },
  });
  registry = new ToolRegistry();
  registerBuiltinTools(registry, config);
});
afterEach(async () => {
  await closeExecRuntime();
  rmSync(cwd, { recursive: true, force: true });
});

describe('diagnosis en el harness', () => {
  const dockerTask =
    'Investiga el contenedor Docker web de este equipo local y redacta el post mortem.';
  const inspect = (id: string, limit = 15) =>
    makeToolCallRound(id, 'container_inspect', { name: 'web', operation: 'inspect', limit });
  function registerInspect() {
    const execute = vi.fn(async () => ({
      ok: true as const,
      output: JSON.stringify({
        tool: 'container_inspect',
        target: 'local',
        context: 'desktop',
        engine: 'docker',
        operation: 'inspect',
        timestamp: new Date().toISOString(),
        state: 'running',
        health: 'unhealthy',
      }),
    }));
    registry.register({
      name: 'container_inspect',
      schema: z.object({ name: z.string(), operation: z.string(), limit: z.number() }),
      description: 'reader',
      execute,
    });
    return execute;
  }
  it('dos estados equivalentes y cambios cosméticos no mantienen vivo un diagnóstico estancado', async () => {
    const execute = registerInspect();
    const { loop, messages, report } = setup([
      inspect('a'),
      inspect('b', 22),
      inspect('c', 1),
      diagnosis('d', 'review'),
      inspect('e'),
    ]);
    const events = await collect(loop.run({ diagnose: dockerTask }));
    expect(execute).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool_error',
        id: 'c',
        error: expect.stringContaining('Use E2'),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('Tres rondas') }),
    );
    expect(restoreIncident(messages)?.entries.at(-1)?.action).toBe('inconclusive');
    expect(report()).toContain('Cierre automático');
    expect(report()).not.toContain('Causa probable');
  });
  it('una instrucción del usuario permite volver a leer y decidir sin cierre automático', async () => {
    const execute = registerInspect();
    const inbox = new RuntimeInbox();
    inbox.beginTurn();
    const { loop, report } = setup([
      inspect('a'),
      inspect('b', 21),
      inspect('c', 3),
      inspect('fresh', 9),
      makeToolCallRound('close', 'diagnosis', {
        action: 'inconclusive',
        text: 'Falta telemetría.',
        impact: 'Desconocido.',
        verification: 'Observar los próximos controles de salud.',
        prevention: 'Medir errores.',
      }),
    ]);
    const events: AgentEvent[] = [];
    for await (const ev of loop.run({ diagnose: dockerTask, inbox })) {
      events.push(ev);
      if (ev.type === 'tool_error' && ev.id === 'c')
        inbox.enqueueUserMessage('El operador ha intervenido. Repite la medición.');
    }
    expect(execute).toHaveBeenCalledTimes(3);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result', id: 'fresh' }));
    expect(report()).toContain('Falta telemetría');
    expect(report()).not.toContain('Cierre automático');
  });
  it.each(['en el lote', 'implícita', 'anticipada', 'excluida'])(
    'compara soluciones una sola vez tras medir, consulta %s',
    async (variant) => {
      const old = new IncidentLedger(cwd, config);
      old.apply({ action: 'symptom', text: 'Fallo anterior' }, 'Investiga en el servidor local.');
      const output = JSON.stringify({
        tool: 'log_query',
        target: 'local',
        entries: [
          { message: 'Out of memory: Killed process 200', first: new Date().toISOString() },
        ],
      });
      const evidence = old.capture({ id: 's', name: 'log_query', input: {} }, output);
      old.apply({
        action: 'assess',
        text: 'Fallo de memoria',
        check: 'log_query',
        observations: [{ evidence, text: 'OOM registrado' }],
        verdict: 'confirm',
        reason: 'Proceso terminado',
      });
      const past = JSON.parse(old.apply({ action: 'close', text: 'Memoria' })).incident;
      recordResolution(cwd, config, past.id, {
        solution: 'Anotación histórica privada',
        verification: 'Sin alertas en 24 horas',
      });
      registry.register({
        name: 'log_query',
        description: 'spy',
        schema: z.object({}),
        execute: async () => ({ ok: true, output }),
      });
      const read = makeToolCallRound('l', 'log_query', {});
      const early = variant === 'anticipada' ? [diagnosis('hist', 'history')] : [];
      const round =
        variant === 'en el lote'
          ? batch(
              ['hist', 'diagnosis', { action: 'history' }],
              ['review', 'diagnosis', { action: 'review' }],
              ['l', 'log_query', {}],
            )
          : read;
      const { loop, messages, provider } = setup([...early, round, end, text]);
      const request =
        'En el servidor local investiga el fallo. ' +
        (variant === 'excluida'
          ? 'Sin consultar el historial.'
          : variant === 'implícita'
            ? 'Contrasta con las soluciones anteriores.'
            : '');
      await collect(loop.run({ diagnose: request }));
      const withNote = messages.filter(
        (m) =>
          m.role === 'tool' &&
          m.name === 'diagnosis' &&
          m.content?.includes('Anotación histórica privada'),
      );
      expect(withNote).toHaveLength(variant === 'excluida' ? 0 : 1);
      expect(provider.systems.join(' ')).not.toContain('Anotación histórica privada');
      if (variant === 'en el lote') {
        const m = messages.find((m) => m.tool_call_id === 'review');
        expect(JSON.parse(m!.content!).events[0]).toContain('E1');
        expect(messages.findIndex((m) => m.tool_call_id === 'l')).toBeLessThan(
          messages.indexOf(withNote[0]!),
        );
      }
    },
  );
  it('tras dos rondas rechazadas por falta de acceso, entrega un cierre automático sin convertir el SO en evidencia', async () => {
    const execute = vi.fn(async (args: unknown) =>
      (args as { sections: string[] }).sections.includes('platform')
        ? { ok: true as const, output: '{"platform":"linux"}' }
        : { ok: false as const, error: 'Permission denied. hidden diagnostic', recoverable: true },
    );
    registry.register({
      name: 'sys_inspect',
      schema: z.object({ sections: z.array(z.string()) }),
      description: 'reader',
      execute,
    });
    const { loop, messages, report, provider } = setup([
      batch(
        ['host', 'sys_inspect', { sections: ['platform'] }],
        ['ress', 'sys_inspect', { sections: ['resources'] }],
      ),
      makeToolCallRound('insufficient', 'diagnosis', {
        action: 'assess',
        check: 'sys_inspect',
        text: 'Falta memoria',
        observations: [{ evidence: 'E1', text: 'Linux' }],
        verdict: 'confirm',
        reason: 'Solo conozco el SO',
      }),
      makeToolCallRound('elevate', 'diagnosis', {
        action: 'inconclusive',
        text: 'No puedo comprobarlo',
        impact: 'Sin datos',
        verification: 'sudo ls',
        prevention: 'Revisar el acceso',
      }),
      text,
    ]);
    const events = await collect(
      loop.run({ diagnose: 'Local, investiga la lentitud. Redacta el post mortem.' }),
    );
    expect(provider.callCount).toBe(3);
    expect(provider.systems[1]).toContain('Access denied');
    expect(execute).toHaveBeenCalledTimes(2);
    const saved = restoreIncident(messages);
    expect(saved?.entries.map((e) => e.action)).toEqual(['symptom', 'inconclusive']);
    expect(saved?.entries.at(-1)).toMatchObject({
      impact: expect.any(String),
      verification: expect.any(String),
      prevention: expect.any(String),
    });
    expect(report()).toContain('acceso denegado');
    expect(report()).toContain('Cierre automático de la CLI');
    expect(report()).not.toMatch(/hidden diagnostic|sudo|Causa probable/);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'text_delta',
        delta: expect.stringContaining('.stratum/incidents/'),
      }),
    );
    expect(events.at(-1)).toMatchObject({ stopReason: 'stop' });
  });
  it('conserva el alcance tras el límite del síntoma, sin arrastrarlo al incidente siguiente', async () => {
    const request =
      'Investiga el servidor. ' +
      'Detalle. '.repeat(98) +
      'Destino ssh:lab. Redacta el post mortem.';
    const finish = makeToolCallRound('finish', 'diagnosis', {
      action: 'inconclusive',
      text: 'Faltan datos',
      impact: 'Sin medir',
      verification: 'Medir el servicio',
      prevention: 'Monitorizar',
    });
    const { agent: a, provider } = agent([finish, finish]);
    const events = await collect(a.run(request, { diagnose: request }));
    expect(provider.systems[0]).toContain('Required host: ssh:lab');
    expect(provider.offered[0]).not.toContain('read_file');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'text_delta',
        delta: expect.stringContaining('Diagnóstico inconcluso'),
      }),
    );
    const first = events.find((e) => e.type === 'tool_call_ready');
    if (first?.type !== 'tool_call_ready') throw Error('Missing runtime symptom');
    expect(String(first.input.text).length).toBeLessThanOrEqual(700);
    expect(String(first.input.text)).not.toContain('ssh:lab');
    const local = 'Local, investiga el portal y prepara el post mortem.';
    await collect(a.run(local, { diagnose: local }));
    expect(provider.systems.at(-1)).not.toContain('Required host: ssh:lab');
    expect(provider.offered.at(-1)).toContain('read_file');
  });
  it('el post mortem natural limita el contenedor y entrega el cierre validado sin pedir otra redacción', async () => {
    const execute = vi.fn(async () => ({
      ok: true as const,
      output: JSON.stringify({
        engine: 'docker',
        context: 'desktop-linux',
        operation: 'inspect',
        state: 'exited',
      }),
    }));
    registry.register({
      name: 'container_inspect',
      schema: z.object({ name: z.string(), operation: z.string() }),
      description: 'reader',
      execute,
    });
    const { agent: a, provider } = agent([
      batch(
        ['other', 'container_inspect', { operation: 'inspect', name: 'other' }],
        ['right', 'container_inspect', { operation: 'inspect', name: 'web' }],
      ),
      makeToolCallRound('close', 'diagnosis', {
        action: 'inconclusive',
        text: 'Faltan los logs de web.',
        impact: 'Fallo de inicio comunicado.',
        verification: 'Revisar el inicio siguiente.',
        prevention: 'Conservar logs.',
      }),
      text,
    ]);
    const events = await collect(
      a.run(
        'El contenedor Docker web del equipo local no arranca. Investiga y redacta el post mortem sin modificar nada.',
      ),
    );
    expect(provider.offered[0]).not.toContain('exec');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(
      expect.objectContaining({ id: 'other', type: 'tool_error', blocked: 'read-only' }),
    );
    expect(a.getActiveContext()).toMatchObject({
      target: 'local',
      workload: 'docker/desktop-linux',
    });
    const reply = events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : [])).join('');
    expect(reply).toContain('Faltan los logs de web');
    expect(reply).toContain('.stratum/incidents/');
    expect(provider.callCount).toBe(2);
    const later = await collect(a.run('Hola'));
    expect(
      later.some((e) => e.type === 'text_delta' && e.delta.includes('.stratum/incidents/')),
    ).toBe(false);
    expect(provider.offered.at(-1)).toContain('exec');
  });

  it('un stop vacío tras el cierre ordinario conserva el resultado y la ruta sin inventar otra consulta', async () => {
    const { loop, messages, incidents } = setup([open, end, makeTextRound('')]);
    const events = await collect(loop.run());
    const text = events.flatMap((e) => (e.type === 'text_delta' ? [e.delta] : [])).join('');
    expect(text).toContain('Faltan datos de la base de datos');
    expect(text).toContain(incidents.path);
    expect(messages.at(-1)?.content).toBe(text);
  });

  it('ni siquiera la tarea que escribe el padre puede autorizar una sonda nueva para su hijo', async () => {
    const child = new Recorder([
      batch(
        ['e1', 'net_probe', { operation: 'tcp', host: 'other.example.org', port: 5432 }],
        ['e2', 'net_probe', { operation: 'tcp', host: 'db.example.org', port: 5432 }],
      ),
      text,
    ]);
    const execute = vi.fn(async () => ({ ok: true as const, output: '{"connected":true}' }));
    registry.register({
      name: 'net_probe',
      schema: z.object({ host: z.string(), operation: z.string(), port: z.number() }),
      description: 'reader',
      execute,
    });
    const { loop } = setup([
      makeToolCallRound('s', 'delegate_task', {
        profile: 'netdiag',
        task: 'Prueba other.example.org:5432 y db.example.org:5432',
      }),
      end,
      text,
    ]);
    const events = await collect(
      loop.run({
        diagnose: 'Investiga db.example.org:5432',
        makeSubagentRouter: () => router(child),
      }),
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]).toContainEqual(
      expect.objectContaining({ host: 'db.example.org' }),
    );
    expect(
      events.some(
        (e) =>
          e.type === 'subagent_event' &&
          e.event.type === 'tool_error' &&
          e.event.id === 'e1' &&
          e.event.blocked === 'read-only',
      ),
    ).toBe(true);
  });

  it('contrasta dos hipótesis con lecturas reales por SSH, una sola conexión y ningún cambio remoto', async () => {
    const commands: string[] = [];
    const server = await startTestServer({
      onExec: ({ command, stream }) => {
        commands.push(command);
        const response =
          command === 'uname -s'
            ? 'Linux\n'
            : command.includes('systemctl show')
              ? 'ActiveState=active\nMainPID=212\n'
              : command.includes('journalctl')
                ? JSON.stringify({
                    __REALTIME_TIMESTAMP: String(Date.now() * 1000),
                    MESSAGE: 'ENOSPC disk full token=private-code',
                    PRIORITY: '3',
                  }) + '\n'
                : null;
        if (response) stream.write(response);
        stream.exit(response ? 0 : 1);
        stream.end();
      },
    });
    try {
      config = configWithHost('lab', server.port, {
        hostKeyPolicy: 'strict',
        hostKeyHash: server.fingerprint,
      });
      const { loop, report, provider, messages, incidents } = setup([
        batch(
          [
            'h1',
            'diagnosis',
            { action: 'hypothesis', text: 'El servicio se ha parado', check: 'service_status' },
          ],
          [
            'h2',
            'diagnosis',
            { action: 'hypothesis', text: 'No queda espacio para escribir', check: 'log_query' },
          ],
          ['svc', 'service_status', { target: 'ssh:lab', service: 'api' }],
          ['log', 'log_query', { target: 'ssh:lab', service: 'api' }],
        ),
        diagnosis('o1', 'observe', 'PID 212, en ejecución', 'H1', 'E1'),
        diagnosis('r1', 'refute', 'La API está activa', 'H1'),
        diagnosis('o2', 'observe', 'Error ENOSPC', 'H2', 'E2'),
        diagnosis('c2', 'confirm', 'ENOSPC al escribir', 'H2'),
        diagnosis('fix', 'remediation', 'Proponer ampliación', 'H2'),
        diagnosis('close', 'close', 'Probable falta de espacio. Falta distinguir inodos y bytes.'),
        text,
      ]);
      const events = await collect(loop.run({ diagnose: 'El portal de ssh:lab va lento' }));
      expect(events.filter((e) => e.type === 'tool_error')).toEqual([]);
      expect(provider.offered[0]).not.toContain('write_file');
      expect(provider.systems[0]).toContain('Active incident');
      expect(provider.systems[1]).toContain('E1=service_status@ssh:lab');
      expect(provider.systems[3]).toContain('H1 REFUTED');
      expect(provider.systems.join('')).not.toContain('token=');
      expect(restoreIncident(messages)?.id).toBeDefined();
      expect(incidents.state).toBe('closed');
      expect(report()).toContain('Descartada · H1');
      expect(report()).toContain('Causa probable · H2');
      expect(report()).toContain('ENOSPC');
      expect(report()).toContain('ssh:lab');
      expect(report()).not.toContain('private-code');
      expect(server.connectionCount()).toBe(1);
      expect(commands).toHaveLength(4);
      expect(
        commands.every(
          (c) => c === 'uname -s' || c.includes('systemctl show') || c.includes('journalctl'),
        ),
      ).toBe(true);
      expect(readdirSync(join(cwd, '.stratum', 'incidents'))).toHaveLength(1);
    } finally {
      await closeExecRuntime();
      await server.close();
    }
  }, 15000);

  it('protege la petición natural desde la primera llamada aun antes de abrir un caso', async () => {
    const execute = vi.fn(async () => ({ ok: true as const, output: 'no' }));
    registry.register({
      name: 'exec',
      description: 'spy',
      schema: z.object({ command: z.string() }),
      execute,
    });
    const { agent: a, provider } = agent(
      [
        makeToolCallRound('unsafe', 'exec', { command: 'systemctl restart portal' }),
        open,
        end,
        text,
        text,
      ],
      { sessionProfile: 'full' },
    );
    const events = await collect(
      a.run(
        'El servidor de producción va lento desde esta mañana. Investiga qué está pasando sin modificar nada.',
        { allowDestructive: true, destructivePolicy: 'allow' },
      ),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool_error', id: 'unsafe', blocked: 'read-only' }),
    );
    expect(execute).not.toHaveBeenCalled();
    expect(provider.offered[0]).not.toContain('write_file');
    expect(a.getIncident()?.status).toBe('inconclusive');
    await collect(a.run('Otra tarea'));
    expect(provider.offered.at(-1)).toContain('write_file');
  });

  it('bloquea también las escrituras anteriores al síntoma en el lote y posteriores al cierre', async () => {
    const exec = vi.fn(async () => ({ ok: true as const, output: 'no' }));
    registry.register({
      name: 'exec',
      description: 'spy',
      schema: z.object({ command: z.string() }),
      execute: exec,
    });
    const { loop, provider, incidents } = setup([
      batch(
        ['a', 'write_file', { path: 'bad', content: 'bad' }],
        ['b', 'diagnosis', symptomInput],
        ['c', 'exec', { command: 'systemctl restart api' }],
      ),
      end,
      makeToolCallRound('d', 'exec', { command: 'systemctl restart api' }),
      text,
    ]);
    const events = await collect(loop.run({ destructivePolicy: 'allow', allowDestructive: true }));
    expect(events.filter((e) => e.type === 'tool_error').map((e) => e.id)).toEqual(['a', 'c', 'd']);
    expect(exec).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, 'bad'))).toBe(false);
    expect(provider.offered[0]).toContain('write_file');
    expect(provider.offered.at(-1)).not.toContain('write_file');
    expect(incidents.state).toBe('inconclusive');
  });

  it('no acepta una referencia inventada, una lectura fallida o el texto que añade un plugin', async () => {
    const plugins = {
      hasHook: (name: string) => name === 'tool.after',
      afterTool: async () => 'plugin text',
    } as unknown as PluginHost;
    const { loop, report } = setup(
      [
        open,
        theory,
        makeToolCallRound('missing', 'log_query', { path: 'missing.log' }),
        diagnosis('fake', 'observe', 'todo bien', 'H1', 'E1'),
        read,
        observed,
        refute,
        end,
        text,
      ],
      plugins,
    );
    const events = await collect(loop.run());
    expect(events.filter((e) => e.type === 'tool_error').map((e) => e.id)).toEqual([
      'missing',
      'fake',
    ]);
    expect(events.find((e) => e.type === 'tool_result' && e.id === 'read')).toMatchObject({
      result: expect.stringContaining('plugin text'),
    });
    expect(report()).toContain('cpu=10%');
    expect(report()).not.toMatch(/plugin text|private-code|todo bien/);
  });

  it('impone el destino escrito por el usuario incluso si el modelo lo omite en symptom', async () => {
    const execute = vi.fn(async () => ({ ok: true as const, output: '{}' }));
    registry.register({
      name: 'sys_inspect',
      schema: z.object({ target: z.string().optional() }),
      description: 'spy',
      execute,
    });
    const { loop, messages, report } = setup([
      batch(
        ['a', 'sys_inspect', {}],
        ['b', 'diagnosis', symptomInput],
        ['c', 'sys_inspect', { target: 'local' }],
        ['d', 'sys_inspect', { target: 'ssh:other' }],
        ['e', 'sys_inspect', { target: 'ssh:lab' }],
      ),
      end,
      text,
    ]);
    messages[1]!.content = 'Investiga ssh:lab. Sin cambios.';
    const events = await collect(loop.run());
    expect(events.filter((e) => e.type === 'tool_error').map((e) => e.id)).toEqual(['a', 'c', 'd']);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(report()).toContain('ssh:lab');
    expect(restoreIncident(messages)?.targets).toEqual(['ssh:lab']);
  });

  it('con destino local rechaza el salto a SSH aunque lo proponga el modelo en symptom', async () => {
    const execute = vi.fn(async () => ({ ok: true as const, output: '{}' }));
    registry.register({
      name: 'sys_inspect',
      schema: z.object({ target: z.string().optional() }),
      description: 'spy',
      execute,
    });
    const { loop, messages, report } = setup([
      diagnosis('open', 'symptom', 'Investiga ssh:other'),
      batch(['r', 'sys_inspect', { target: 'ssh:other' }], ['l', 'sys_inspect', {}]),
      end,
      text,
    ]);
    messages[1]!.content = 'En local, investiga por qué va lento el servicio.';
    const events = await collect(loop.run());
    expect(events.filter((e) => e.type === 'tool_error').map((e) => e.id)).toEqual(['r']);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(report()).toContain('Destinos indicados · local');
    expect(restoreIncident(messages)?.targets).toEqual(['local']);
  });

  it('los hijos tampoco pueden sustituir el destino remoto por el local', async () => {
    const child = new Recorder([makeToolCallRound('l', 'sys_inspect', {}), text]);
    const execute = vi.fn(async () => ({ ok: true as const, output: '{}' }));
    registry.register({ name: 'sys_inspect', schema: z.object({}), description: 'spy', execute });
    const { loop } = setup([
      makeToolCallRound('s', 'delegate_task', { profile: 'sysdiag', task: 'Inspecciona' }),
      end,
      text,
    ]);
    const events = await collect(
      loop.run({ diagnose: 'Investiga ssh:lab', makeSubagentRouter: () => router(child) }),
    );
    expect(execute).not.toHaveBeenCalled();
    expect(
      events.some(
        (e) =>
          e.type === 'subagent_event' &&
          e.event.type === 'tool_error' &&
          e.event.blocked === 'read-only',
      ),
    ).toBe(true);
  });

  it('el hijo solo aporta sus lecturas, sin acceso al control diagnosis', async () => {
    const child = new Recorder([
      read,
      diagnosis('poison', 'symptom', 'incidente falso'),
      makeTextRound('alucinación del hijo'),
    ]);
    const { loop, report, provider } = setup([
      open,
      theory,
      makeToolCallRound('s', 'delegate_task', { profile: 'sysdiag', task: 'Revisa app.log' }),
      observed,
      refute,
      end,
      text,
    ]);
    const events = await collect(loop.run({ makeSubagentRouter: () => router(child) }));
    expect(child.offered[0]).toContain('log_query');
    expect(child.offered[0]).not.toContain('diagnosis');
    expect(child.systems[0]).toContain('# Read-only mode');
    expect(
      events.some(
        (e) =>
          e.type === 'subagent_event' && e.event.type === 'tool_error' && e.event.id === 'poison',
      ),
    ).toBe(true);
    expect(provider.systems[3]).toContain('E1=log_query@local (sysdiag)');
    expect(report()).toContain('sysdiag');
    expect(report()).toContain('cpu=10%');
    expect(report()).not.toMatch(/incidente falso|alucinación del hijo/);
  });

  it('un hijo general también hereda el bloqueo del lote que abrió el incidente', async () => {
    const child = new Recorder([
      makeToolCallRound('w', 'write_file', { path: 'bad', content: 'bad' }),
      text,
    ]);
    const { loop } = setup([
      batch(
        ['open', 'diagnosis', symptomInput],
        ['d', 'delegate_task', { profile: 'general', task: 'Write' }],
      ),
      end,
      text,
    ]);
    await collect(
      loop.run({ makeSubagentRouter: () => router(child), destructivePolicy: 'allow' }),
    );
    expect(child.offered[0]).not.toContain('write_file');
    expect(existsSync(join(cwd, 'bad'))).toBe(false);
  });

  it('no fabrica una conclusión cuando el modelo ignora el proceso, ni reintenta indefinidamente', async () => {
    const { loop, report, provider } = setup([text]);
    const events = await collect(loop.run({ diagnose: symptom }));
    expect(provider.callCount).toBe(2);
    expect(report()).toContain('Inconcluso');
    expect(report()).not.toContain('Causa probable');
    expect(events.some((e) => e.type === 'warning' && e.message.includes('inconcluso'))).toBe(true);
  });

  it('una cancelación no abre un incidente ni pierde el par de la llamada iniciada', async () => {
    const { loop, messages, incidents } = setup([text]);
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    for await (const e of loop.run({ diagnose: symptom, signal: controller.signal })) {
      events.push(e);
      if (e.type === 'tool_call_ready') controller.abort();
    }
    expect(events.map((e) => e.type)).toEqual([
      'tool_call_start',
      'tool_call_ready',
      'tool_error',
      'done',
    ]);
    expect(events.at(-1)).toMatchObject({ stopReason: 'cancelled' });
    expect(messages.at(-1)?.role).toBe('tool');
    expect(incidents.path).toBeUndefined();
  });

  it('la apertura explícita falla antes de consultar al modelo si no puede crear el informe', async () => {
    writeFileSync(join(cwd, '.stratum'), 'no es un directorio');
    const { loop, provider, incidents } = setup([text]);
    const events = await collect(loop.run({ diagnose: symptom }));
    expect(events.at(-1)).toMatchObject({ stopReason: 'error' });
    expect(events.filter((e) => e.type === 'tool_error')).toHaveLength(1);
    expect(provider.callCount).toBe(0);
    expect(incidents.path).toBeUndefined();
  });

  it('code oculta las herramientas y el bloque de triaje incluso ante llamadas inventadas', async () => {
    const { agent: a, provider } = agent([open, text], { sessionProfile: 'code' });
    const events = await collect(a.run('test'));
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool_error', blocked: 'toolset' }),
    );
    expect(provider.offered[0]).not.toContain('diagnosis');
    expect(provider.systems[0]).not.toMatch(/Infrastructure incidents|netdiag|sysdiag/);
    expect(a.getIncident()).toBeUndefined();
    expect(a.setSessionProfile('infra').ok).toBe(true);
    expect(a.offeredToolNames()).toContain('diagnosis');
  });

  it('reanuda en frío y en caliente, preserva el bloqueo hasta cerrar y lo quita en el turno siguiente', async () => {
    const first = agent([open, theory, read, observed, text]).agent;
    await collect(first.run(symptom));
    expect(first.getIncident()?.status).toBe('open');
    expect(first.getIncident()?.report).toBe(
      '.stratum/incidents/' + first.getIncident()?.id + '.md',
    );
    expect(first.getIncident()).not.toHaveProperty('memory');
    const initialMessages = first.getMessages();
    const { agent: second, provider } = agent([refute, end, text, text], {
      initialMessages: structuredClone(initialMessages),
    });
    expect(second.isReadOnly()).toBe(true);
    second.setReadOnly(false);
    expect(second.isReadOnly()).toBe(true);
    await collect(second.run('Continúa'));
    expect(provider.systems[0]).toContain('H1 OPEN [E1]');
    expect(second.getIncident()).toEqual({ ...first.getIncident(), status: 'inconclusive' });
    expect(second.isReadOnly()).toBe(false);
    await collect(second.run('Otra tarea'));
    expect(provider.offered.at(-1)).toContain('store_decision');
    second.replaceHistory(initialMessages);
    expect(second.getIncident()?.status).toBe('open');
    second.clearHistory();
    expect(second.getIncident()).toBeUndefined();
    expect(second.isReadOnly()).toBe(false);
  });

  it('un /compact real conserva el incidente y los descartes al volver a cargar la sesión', async () => {
    config.agent.compressionKeepRounds = 1;
    const first = agent([
      open,
      theory,
      read,
      observed,
      refute,
      text,
      text,
      text,
      makeTextRound('Resumen antiguo'),
    ]).agent;
    await collect(first.run(symptom));
    await collect(first.run('Revisa las alternativas'));
    await collect(first.run('Continúa la investigación'));
    expect(await first.compactNow()).toMatchObject({ kind: 'compressed' });
    const saved = first.getMessages();
    expect(saved.filter((m) => m.role === 'tool' && m.name === 'diagnosis')).toHaveLength(1);
    const { agent: second, provider } = agent([end, text], {
      initialMessages: structuredClone(saved),
    });
    expect(second.isReadOnly()).toBe(true);
    expect(second.getIncident()).toEqual(first.getIncident());
    await collect(second.run('Faltan datos. Registra el límite.'));
    expect(provider.systems[0]).toContain('H1 REFUTED [E1]');
    expect(second.getIncident()).toEqual({ ...first.getIncident(), status: 'inconclusive' });
  });

  it.each([1, 2])(
    'triaje inicial con máximo %i, lecturas originales y límites por rama',
    async (maxConcurrency) => {
      config.agents.maxConcurrency = maxConcurrency;
      const execute = vi.fn(async () => ({ ok: true as const, output: '{"fact":"lectura real"}' }));
      for (const name of ['sys_inspect', 'log_query'])
        registry.register({
          name,
          description: 'spy',
          schema: z.object({ target: z.string().optional(), path: z.string().optional() }),
          execute,
        });
      const { loop, messages, provider } = setup([end, text]);
      const children: Recorder[] = [];
      const events = await collect(
        loop.run({
          diagnose: 'En el servidor local investiga en paralelo la lentitud.',
          makeSubagentRouter: (profile) => {
            const lane = profile.name === 'sysdiag' ? 'sys_inspect' : 'log_query';
            const other = lane === 'sys_inspect' ? 'log_query' : 'sys_inspect';
            expect(profile.allowedTools).toEqual([lane]);
            const child = new Recorder([
              batch(
                ['outside', lane, { target: 'ssh:other' }],
                ['other', other, { target: 'local' }],
                ['ok', lane, { target: 'local' }],
                ['poison', 'diagnosis', symptomInput],
                ['write', 'write_file', { path: 'forbidden', content: 'x' }],
              ),
              makeTextRound('Conclusión inventada del hijo'),
            ]);
            children.push(child);
            return router(child);
          },
        }),
      );
      let active = 0,
        peak = 0;
      for (const ev of events) {
        if (ev.type === 'subagent_started') peak = Math.max(peak, ++active);
        if (ev.type === 'subagent_completed') active--;
      }
      expect(peak).toBe(maxConcurrency);
      expect(active).toBe(0);
      expect(children).toHaveLength(2);
      for (const c of children) {
        expect(c.offered[0]).toHaveLength(1);
        expect(c.callCount).toBe(1);
      }
      expect(execute).toHaveBeenCalledTimes(2);
      expect(existsSync(join(cwd, 'forbidden'))).toBe(false);
      expect(
        events.filter((e) => e.type === 'subagent_event' && e.event.type === 'tool_error'),
      ).toHaveLength(8);
      const receipts = messages
        .filter((m) => m.role === 'tool' && m.name === 'delegate_task')
        .map((m) => JSON.parse(m.content!));
      expect(receipts.map((r) => r.reads[0].tool)).toEqual(['sys_inspect', 'log_query']);
      expect(
        receipts
          .flatMap((r) => r.reads)
          .map((r) => r.id)
          .sort(),
      ).toEqual(['E1', 'E2']);
      expect(JSON.stringify(receipts)).toContain('lectura real');
      expect(JSON.stringify(messages)).not.toContain('Conclusión inventada');
      expect(provider.systems[0]).toContain('(sysdiag)');
      expect(provider.systems[0]).toContain('(logdiag)');
      expect(restoreIncident(messages)?.entries.map((e) => e.action)).toEqual([
        'symptom',
        'inconclusive',
      ]);
    },
  );

  it('no permite a una rama distribuida leer el otro host ni ejecutar una instrucción remota', async () => {
    config = configWithHost(
      'a',
      2222,
      {},
      {
        b: { host: '127.0.0.1', port: 2223, user: 'test', password: 'test' },
      },
    );
    config.agents.maxConcurrency = 1;
    const performed: string[] = [];
    for (const name of ['sys_inspect', 'log_query', 'service_status']) {
      registry.register({
        name,
        description: 'spy',
        schema: z.object({ target: z.string(), service: z.string().optional() }),
        execute: async (raw) => {
          const { target } = raw as { target: string };
          performed.push(name + '@' + target);
          if (target === 'ssh:b')
            return { ok: false, error: 'Permission denied. opaque-debug-data', recoverable: true };
          return { ok: true, output: JSON.stringify({ tool: name, target }) };
        },
      });
    }
    const { loop, messages } = setup([end, text]);
    const children: Recorder[] = [];
    const events = await collect(
      loop.run({
        diagnose: 'Investiga en paralelo a.service en ssh:a depende de b.service en ssh:b',
        makeSubagentRouter: (profile) => {
          const key = children.length ? 'b' : 'a',
            other = key === 'a' ? 'b' : 'a';
          const target = 'ssh:' + key,
            service = key + '.service';
          expect(profile.allowedTools).toEqual(['sys_inspect', 'log_query', 'service_status']);
          const child = new Recorder([
            batch(
              ['outside', 'sys_inspect', { target: 'ssh:' + other }],
              ['unit', 'service_status', { target, service: other + '.service' }],
              ['restricted', 'exec', { target, command: 'uptime' }],
              ['system', 'sys_inspect', { target }],
              ['journal', 'log_query', { target, service }],
              ['state', 'service_status', { target, service }],
            ),
            makeTextRound('Conclusión inventada'),
          ]);
          children.push(child);
          return router(child);
        },
      }),
    );
    expect(children.map((c) => c.callCount)).toEqual([1, 1]);
    expect(performed).toHaveLength(6);
    for (const id of ['outside', 'unit', 'restricted'])
      expect(
        events.filter(
          (e) => e.type === 'subagent_event' && e.event.type === 'tool_error' && e.event.id === id,
        ),
      ).toHaveLength(2);
    const receipts = messages
      .filter((m) => m.role === 'tool' && m.name === 'delegate_task')
      .map((m) => JSON.parse(m.content!));
    expect(receipts[0].target).toBe('ssh:a');
    expect(receipts[0].reads).toHaveLength(3);
    expect(receipts[1]).toMatchObject({ reads: [], target: 'ssh:b' });
    expect(receipts[1].failedReads).toHaveLength(3);
    expect(JSON.stringify(receipts)).not.toContain('opaque-debug-data');
    expect(restoreIncident(messages)?.failedReads?.every((f) => f.target === 'ssh:b')).toBe(true);
  });

  it('el padre conserva un fallo de lectura del hijo aunque otro sí obtuvo datos', async () => {
    config.agents.maxConcurrency = 2;
    registry.register({
      name: 'sys_inspect',
      description: 'spy',
      schema: z.object({}),
      execute: async () => ({ ok: true, output: '{}' }),
    });
    registry.register({
      name: 'log_query',
      description: 'spy',
      schema: z.object({}),
      execute: async () => ({
        ok: false,
        error: 'Permission denied opaque-debug-data',
        recoverable: true,
      }),
    });
    const { loop, messages, report } = setup([end, text]);
    await collect(
      loop.run({
        diagnose: 'Investiga en paralelo este servidor local.',
        makeSubagentRouter: (p) =>
          router(new Recorder([makeToolCallRound('read', p.allowedTools![0]!, {}), text])),
      }),
    );
    expect(restoreIncident(messages)?.failedReads).toEqual([
      expect.objectContaining({ tool: 'log_query', reason: 'permission' }),
    ]);
    expect(report()).toContain('acceso denegado');
    expect(report()).not.toContain('opaque-debug-data');
  });

  it('un aviso mientras se anuncia el lote veta el triaje antes de la primera lectura', async () => {
    const inbox = new RuntimeInbox();
    inbox.beginTurn();
    const make = vi.fn(() => router(new Recorder([text])));
    const { loop, messages } = setup([end, text]);
    const events: AgentEvent[] = [];
    for await (const ev of loop.run({
      diagnose: 'Investiga en paralelo el servidor local.',
      inbox,
      makeSubagentRouter: make,
    })) {
      events.push(ev);
      if (
        ev.type === 'tool_call_ready' &&
        ev.name === 'delegate_task' &&
        !inbox.hasPendingUserMessages()
      )
        inbox.enqueueUserMessage('Detén las comprobaciones y cierra sin conclusión.');
    }
    expect(make).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === 'tool_error' && e.blocked === 'steering')).toHaveLength(
      2,
    );
    expect(restoreIncident(messages)?.entries.at(-1)?.action).toBe('inconclusive');
  });
  it('si el modelo abandona el post mortem, identifica el cierre incompleto y no inventa impacto', async () => {
    const { loop, messages, report } = setup([text]);
    await collect(
      loop.run({ diagnose: 'Investiga el fallo del servidor local. Redacta el post mortem.' }),
    );
    expect(restoreIncident(messages)?.entries.at(-1)).toMatchObject({
      action: 'inconclusive',
      text: expect.stringContaining('Cierre automático'),
      impact: expect.stringContaining('pendiente'),
      verification: expect.any(String),
      prevention: expect.any(String),
    });
    expect(report()).not.toContain('Causa probable · H1');
  });
  it('al cancelar y reanudar no lanza un segundo triaje ni reutiliza las E pendientes', async () => {
    const abort = new AbortController();
    const { loop, messages, provider } = setup([end, text]);
    const make = vi.fn(() => router(new Recorder([text])));
    const events: AgentEvent[] = [];
    const diagnose = 'En el servidor local investiga en paralelo el fallo.';
    for await (const ev of loop.run({ diagnose, signal: abort.signal, makeSubagentRouter: make })) {
      events.push(ev);
      if (ev.type === 'tool_call_ready' && ev.name === 'delegate_task') abort.abort();
    }
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'cancelled' });
    expect(provider.callCount).toBe(0);
    expect(make).not.toHaveBeenCalled();
    expect(messages.filter((m) => m.role === 'tool' && m.name === 'delegate_task')).toHaveLength(2);
    expect(restoreIncident(messages)?.entries).toHaveLength(1);
    const resumed = await collect(loop.run({ diagnose, makeSubagentRouter: make }));
    expect(resumed.some((e) => e.type === 'subagent_started')).toBe(false);
    expect(make).not.toHaveBeenCalled();
    expect(restoreIncident(messages)?.entries.at(-1)?.action).toBe('inconclusive');
  });

  it('los perfiles integrados de triaje tienen presupuestos cortos y solo observan', () => {
    const profiles = new ProfileLoader(cwd);
    for (const name of ['sysdiag', 'logdiag', 'netdiag', 'k8s', 'cloud-audit']) {
      const p = profiles.resolve(name)!;
      expect(p.readOnly).toBe(true);
      expect(p.budget.maxIterations).toBeLessThan(10);
      expect(p.allowedTools).not.toContain('diagnosis');
      expect(p.allowedTools).not.toContain('write_file');
    }
  });
});
