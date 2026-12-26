import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { readSharedDocument } from '../tools/share/send-document.js';
import { SessionHost, type SessionHostOptions } from './session-host.js';
import {
  buildCompanionConfig,
  companionWorkspaceDir,
  ensureCompanionWorkspace,
} from './companion.js';
import { buildAssistantConfig } from './assistant.js';
import { DecisionStore } from '../memory/decisions.js';
import { ProviderRouter } from '../providers/router.js';
import { MockProvider, makeTextRound, makeToolCallRound } from '../providers/mock.js';
import { StratumConfigSchema, type StratumConfig } from '../config/schema.js';
import { createSessionEnv } from '../runtime/session-env.js';
import { ASSISTANT_TOOLS, COMPANION_TOOLS } from '../agent/presets.js';
import { REMINDER_TOOLS } from '../tools/reminders/reminders.js';
import { buildCompanionPrompt } from '../agent/system-prompt.js';
import { isScreenTool, SCREEN_TOOLS } from '../tools/screen/names.js';
import { containerBackend } from '../tools/exec/backends/container.js';
import { localBackend } from '../tools/exec/backends/local.js';
import { sshBackend } from '../tools/exec/backends/ssh.js';
import type { CompletionRequest, OpenAIStreamChunk } from '../providers/base.js';
import type { AgentEvent } from '../agent/types.js';

/**
 * M14 — el agente embebido `companion` (PRD de Dot §23.3, §23.6): `exec` solo
 * en su caja, sin ficheros del anfitrión, y su propia memoria.
 */

const root = realpathSync(mkdtempSync(join(tmpdir(), 'stratum-companion-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeConfig(
  extra: Record<string, unknown> = {},
  vision?: 'pixels' | 'norm1000',
): StratumConfig {
  return StratumConfigSchema.parse({
    provider: {
      default: 'test',
      providers: {
        test: {
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: '',
          model: 'test-model',
          contextWindow: 32768,
          models: {
            'other-model': {},
            ...(vision ? { 'test-model': { vision: { coordinates: vision } } } : {}),
          },
        },
      },
    },
    memory: { autoExtract: false, globalFile: join(root, 'global-STRATUM.md') },
    tools: { auditLog: false },
    trace: { enabled: false },
    ssh: { hosts: { portatil: { host: '127.0.0.1', user: 'u', useAgent: true } } },
    ...extra,
  });
}

class RecordingProvider extends MockProvider {
  readonly requests: CompletionRequest[] = [];
  override complete(req: CompletionRequest): AsyncGenerator<OpenAIStreamChunk> {
    this.requests.push(req);
    return super.complete(req);
  }
}

const hosts: SessionHost[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((h) => h.dispose({ cancelBackground: true })));
});

let n = 0;
async function companionHost(
  provider: MockProvider,
  opts: {
    box?: boolean;
    boxConfig?: Record<string, unknown>;
    /** Secciones extra de la config (p. ej. `companion.mcp`). */
    config?: Record<string, unknown>;
    vision?: 'pixels' | 'norm1000';
    extra?: Partial<SessionHostOptions>;
  } = {},
): Promise<{ host: SessionHost; dataDir: string }> {
  const dataDir = join(root, `data-${++n}`);
  const config = makeConfig(
    {
      ...(opts.box === false ? {} : { box: { enabled: true, name: 'box', ...opts.boxConfig } }),
      ...opts.config,
    },
    opts.vision,
  );
  const router = new ProviderRouter(config);
  vi.spyOn(router, 'getActive').mockReturnValue(provider);
  const host = await SessionHost.create({
    env: createSessionEnv({ cwd: ensureCompanionWorkspace(dataDir), env: {} }),
    config,
    router,
    preset: 'companion',
    companionDataDir: dataDir,
    ...opts.extra,
  });
  hosts.push(host);
  return { host, dataDir };
}

async function collect(gen: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

function offered(provider: RecordingProvider): string[] {
  return (provider.requests[0]?.tools ?? []).map((t) => t.function.name).sort();
}

const CODING_MARKERS = [
  '# Shell',
  'Working directory',
  '# Work routing',
  '# Testing discipline',
  'delegate_task',
  'present_plan',
  'Project Memory',
  'repository',
  '# Workspace',
  'Stratum Desktop, a desktop app',
];

describe('companion — prompt y toolset', () => {
  it('con caja: sus tools más exec, sin ficheros del anfitrión ni nada de código', async () => {
    const provider = new RecordingProvider([makeTextRound('hola')]);
    const { host } = await companionHost(provider);
    await collect(host.run('hola'));
    // Sin visión declarada, ni rastro de la pantalla.
    // Sin quien cree rutinas ni quien guarde recordatorios (lo da el daemon),
    // ni `propose_routine`, ni los recordatorios, ni `propose_watch`.
    expect(offered(provider)).toEqual(
      COMPANION_TOOLS.filter(
        (t) =>
          !isScreenTool(t) &&
          t !== 'propose_routine' &&
          t !== 'propose_watch' &&
          !REMINDER_TOOLS.includes(t),
      ).sort(),
    );
    expect(host.agent.getMessages()[0]?.content).not.toContain('# Your box screen');
    for (const tool of ['read_file', 'write_file', 'list_directory', 'glob', 'grep']) {
      expect(offered(provider)).not.toContain(tool);
    }
    const prompt = host.agent.getMessages()[0]?.content ?? '';
    expect(prompt).toContain('Stratum Dot');
    expect(prompt).toContain('# Your box');
    expect(prompt).toContain('container:box');
    for (const marker of CODING_MARKERS) expect(prompt, marker).not.toContain(marker);
  });

  it('sin caja habilitada no hay exec y el prompt lo dice', async () => {
    const provider = new RecordingProvider([makeTextRound('hola')]);
    const { host } = await companionHost(provider, { box: false });
    await collect(host.run('hola'));
    expect(offered(provider)).toEqual([...ASSISTANT_TOOLS].sort());
    const prompt = host.agent.getMessages()[0]?.content ?? '';
    expect(prompt).not.toContain('# Your box');
    expect(prompt).toContain('cannot run commands');
  });

  it('no admite perfiles de agente ni de sesión, y no carga MCP ni plugins', async () => {
    const { host } = await companionHost(new MockProvider([]));
    expect(host.agent.setPrimaryProfile('general').ok).toBe(false);
    expect(host.agent.setSessionProfile('full').ok).toBe(false);
    expect(host.plugins.size).toBe(0);
    expect(host.config.mcp.servers).toEqual([]);
    expect(Object.keys(host.config.ssh?.hosts ?? {})).toEqual([]);
    expect(host.agent.jobs).toBeUndefined();
  });

  it('su directorio de trabajo es el suyo, dentro de sus datos', async () => {
    const { host, dataDir } = await companionHost(new MockProvider([]));
    expect(host.env.cwd).toBe(companionWorkspaceDir(dataDir));
  });
});

describe('companion — exec solo en su caja (§23.3)', () => {
  it.each([
    ['local', { target: 'local', command: 'cat notas.txt' }],
    ['sin target', { command: 'cat notas.txt' }],
    ['ssh', { target: 'ssh:portatil', command: 'cat notas.txt' }],
    ['otro contenedor', { target: 'container:postgres', command: 'cat notas.txt' }],
  ])('%s: se veta en preflight y nunca llega a un backend', async (_label, args) => {
    const local = vi.spyOn(localBackend, 'run');
    const ssh = vi.spyOn(sshBackend, 'run');
    const box = vi.spyOn(containerBackend, 'run');
    const confirm = vi.fn(async () => 'approve' as const);
    const { host } = await companionHost(
      new MockProvider([makeToolCallRound('c1', 'exec', args), makeTextRound('no puedo')]),
      // Ni con todo permitido: el veto no es una confirmación.
      { extra: { destructivePolicy: 'allow', allowDestructive: true, gates: { confirm } } },
    );
    const events = await collect(host.run('lee notas.txt de mi ordenador'));
    const err = events.find((e) => e.type === 'tool_error') as
      | { name: string; error: string; blocked?: string }
      | undefined;
    expect(err?.name).toBe('exec');
    expect(err?.error).toContain('only run commands in its box');
    expect(err?.blocked).toBe('preflight');
    expect(events.some((e) => e.type === 'tool_result')).toBe(false);
    expect(local).not.toHaveBeenCalled();
    expect(ssh).not.toHaveBeenCalled();
    expect(box).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('en su caja instala y ejecuta sin pedir aprobación', async () => {
    const box = vi.spyOn(containerBackend, 'run').mockResolvedValue({
      status: 'exited',
      exitCode: 0,
      stdout: 'ok\n',
      stderr: '',
    });
    const confirm = vi.fn(async () => 'deny' as const);
    const { host } = await companionHost(
      new MockProvider([
        makeToolCallRound('c1', 'exec', {
          target: 'container:box',
          command: 'sudo apt-get install -y jq',
        }),
        makeToolCallRound('c2', 'exec', {
          target: 'container:box',
          command: 'rm -rf /home/stratum/tmp/build',
        }),
        makeTextRound('hecho'),
      ]),
      { extra: { destructivePolicy: 'ask', gates: { confirm } } },
    );
    const events = await collect(host.run('instala jq y limpia el build'));
    expect(events.filter((e) => e.type === 'tool_result')).toHaveLength(2);
    expect(events.some((e) => e.type === 'tool_error')).toBe(false);
    expect(box).toHaveBeenCalledTimes(2);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('M26.4 · gestión de copias', () => {
  it('guardar y recuperar exigen aprobación por separado, listar no', async () => {
    const confirm = vi.fn(async () => 'approve' as const);
    const delivery = 'd'.repeat(32) + '.pdf';
    const { host, dataDir } = await companionHost(
      new MockProvider([
        makeToolCallRound('save', 'manage_document', {
          action: 'save',
          location: 'exchange',
          id: 'invoice.pdf',
          series: 'abril',
        }),
        makeToolCallRound('list', 'list_documents', { location: 'versions', series: 'abril' }),
        makeToolCallRound('restore', 'manage_document', {
          action: 'restore',
          location: 'deliveries',
          id: delivery,
        }),
        makeTextRound('ok'),
      ]),
      { extra: { destructivePolicy: 'allow', allowDestructive: true, gates: { confirm } } },
    );
    for (const [dir, name] of [
      ['exchange', 'invoice.pdf'],
      ['documents', delivery],
    ] as const) {
      mkdirSync(join(dataDir, dir), { recursive: true });
      writeFileSync(join(dataDir, dir, name), '%PDF-private');
    }
    const events = await collect(
      host.run('Guarda una versión, muestra versiones y recupera la entrega'),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    const results = events.filter((e) => e.type === 'tool_result');
    expect(results).toHaveLength(3);
    expect(results[1]?.result).toContain('abril-');
    expect(results[2]?.result).toContain('/exchange/document-');
    expect(JSON.stringify(host.agent.getMessages())).not.toContain('%PDF-private');
  });

  it('una denegación impide el borrado incluso con allow', async () => {
    const confirm = vi.fn(async () => 'deny' as const);
    const id = 'a'.repeat(32) + '.pdf';
    const { host, dataDir } = await companionHost(
      new MockProvider([
        makeToolCallRound('delete', 'manage_document', {
          action: 'delete',
          location: 'deliveries',
          id,
        }),
        makeTextRound('ok'),
      ]),
      { extra: { destructivePolicy: 'allow', allowDestructive: true, gates: { confirm } } },
    );
    const dir = join(dataDir, 'documents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id), '%PDF-private');
    const events = await collect(host.run('Borra la copia'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'tool_error')).toBe(true);
    expect(existsSync(join(dir, id))).toBe(true);
  });
});

describe('M26.2 · envío de documentos', () => {
  it.each(['approve', 'deny'] as const)(
    'respeta %s incluso con allow y separa los bytes del historial',
    async (decision) => {
      const confirm = vi.fn(async () => decision);
      const { host, dataDir } = await companionHost(
        new MockProvider([
          makeToolCallRound('doc', 'send_document', { path: '/exchange/total.pdf' }),
          makeTextRound('ok'),
        ]),
        { extra: { destructivePolicy: 'allow', allowDestructive: true, gates: { confirm } } },
      );
      const dir = join(dataDir, 'exchange');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'total.pdf'), '%PDF-private');
      const events = await collect(host.run('Comparte el documento'));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(host.agent.getMessages())).not.toContain('%PDF-private');
      const result = events.find((e) => e.type === 'tool_result');
      if (decision === 'deny') {
        expect(result).toBeUndefined();
        expect(events.some((e) => e.type === 'tool_error')).toBe(true);
        return;
      }
      expect(result?.document).toMatch(/^[a-f0-9]{32}\.pdf$/);
      writeFileSync(join(dir, 'total.pdf'), 'replaced');
      expect(readSharedDocument(dir, result!.document!)?.data.toString()).toBe('%PDF-private');
      expect(readSharedDocument(dir, '../total.pdf')).toBeNull();
    },
  );
});

function pngBase64(width: number, height: number): string {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ihdr,
  ]).toString('base64');
}

describe('companion — la pantalla de su caja (M15, §23.4)', () => {
  it('con visión declarada y caja con escritorio: las screen_* y su bloque de prompt', async () => {
    const provider = new RecordingProvider([makeTextRound('hola')]);
    const { host } = await companionHost(provider, { vision: 'pixels' });
    await collect(host.run('hola'));
    expect(offered(provider)).toEqual(
      COMPANION_TOOLS.filter(
        (t) => t !== 'propose_routine' && t !== 'propose_watch' && !REMINDER_TOOLS.includes(t),
      ).sort(),
    );
    expect(host.agent.getMessages()[0]?.content).toContain('# Your box screen');
  });

  it('una imagen propia sin `desktop` no registra la pantalla, aunque haya visión', async () => {
    const provider = new RecordingProvider([makeTextRound('hola')]);
    const { host } = await companionHost(provider, {
      vision: 'pixels',
      boxConfig: { image: 'mi/imagen:1' },
    });
    await collect(host.run('hola'));
    for (const t of SCREEN_TOOLS) expect(offered(provider)).not.toContain(t);
    expect(offered(provider)).toContain('exec');
  });

  it('cambiar a un modelo sin visión las retira en el turno siguiente', async () => {
    const provider = new RecordingProvider([makeTextRound('uno'), makeTextRound('dos')]);
    const { host } = await companionHost(provider, { vision: 'norm1000' });
    await collect(host.run('uno'));
    expect(offered(provider)).toContain('screen_click');
    host.agent.switchModel('other-model');
    await collect(host.run('dos'));
    const second = (provider.requests[1]?.tools ?? []).map((t) => t.function.name);
    for (const t of SCREEN_TOOLS) expect(second).not.toContain(t);
  });

  it('M18: caja con escritorio y modelo sin visión avisa una vez por modelo', async () => {
    const provider = new RecordingProvider([
      makeTextRound('uno'),
      makeTextRound('dos'),
      makeTextRound('tres'),
    ]);
    const { host } = await companionHost(provider);
    const warnings = (evs: AgentEvent[]) =>
      evs.filter((e) => e.type === 'warning').map((e) => (e as { message: string }).message);
    const first = warnings(await collect(host.run('uno')));
    expect(first).toHaveLength(1);
    expect(first[0]).toContain('no declared vision');
    expect(first[0]).toContain('provider.providers["test"].models["test-model"].vision');
    expect(warnings(await collect(host.run('dos')))).toEqual([]);
    host.agent.switchModel('other-model');
    expect(warnings(await collect(host.run('tres')))[0]).toContain('other-model');
  });

  it('M18: con visión, o sin escritorio en la caja, no hay aviso', async () => {
    const withVision = await companionHost(new RecordingProvider([makeTextRound('a')]), {
      vision: 'pixels',
    });
    const noDesktop = await companionHost(new RecordingProvider([makeTextRound('b')]), {
      boxConfig: { image: 'mi/imagen:1' },
    });
    for (const { host } of [withVision, noDesktop]) {
      const events = await collect(host.run('hola'));
      expect(events.some((e) => e.type === 'warning')).toBe(false);
    }
  });

  it('un modelo sin visión que la inventa: se veta sin llegar a la caja', async () => {
    const box = vi.spyOn(containerBackend, 'run');
    const { host } = await companionHost(
      new MockProvider([
        makeToolCallRound('c1', 'screen_click', { x: 10, y: 10 }),
        makeTextRound('vale'),
      ]),
    );
    const events = await collect(host.run('pulsa'));
    const err = events.find((e) => e.type === 'tool_error') as { blocked?: string } | undefined;
    expect(err?.blocked).toBe('toolset');
    expect(box).not.toHaveBeenCalled();
  });

  it('con visión, actuar en su pantalla no pide aprobación (la caja es su radio)', async () => {
    const box = vi.spyOn(containerBackend, 'run').mockImplementation(async (_t, req) => ({
      status: 'exited',
      exitCode: 0,
      stdout: req.command.includes('getdisplaygeometry') ? '1280 800\n' : pngBase64(1280, 800),
      stderr: '',
    }));
    const confirm = vi.fn(async () => 'deny' as const);
    const { host } = await companionHost(
      new MockProvider([
        makeToolCallRound('c1', 'screen_click', { x: 10, y: 10 }),
        makeToolCallRound('c2', 'screen_type', { text: 'hola' }),
        makeTextRound('hecho'),
      ]),
      { vision: 'pixels', extra: { destructivePolicy: 'ask', gates: { confirm } } },
    );
    const events = await collect(host.run('escribe hola'));
    const results = events.filter((e) => e.type === 'tool_result') as { result: string }[];
    expect(results).toHaveLength(2);
    expect(confirm).not.toHaveBeenCalled();
    expect(box).toHaveBeenCalled();
    // La imagen nunca va en el texto del resultado ni en el historial.
    const history = JSON.stringify(host.agent.getMessages());
    expect(history).not.toContain(pngBase64(1280, 800));
    for (const r of results) expect(r.result).toContain('1280×800');
  });
});

describe('companion — las capturas que ve el modelo (M15, §23.4)', () => {
  function shotsBox(): void {
    let n = 0;
    vi.spyOn(containerBackend, 'run').mockImplementation(async (_t, req) => ({
      status: 'exited',
      exitCode: 0,
      // Cada captura, distinta: otro ancho → otro sha.
      stdout: req.command.includes('getdisplaygeometry')
        ? '1280 800\n'
        : pngBase64(1280 + ++n, 800),
      stderr: '',
    }));
  }

  it('van tras su resultado, solo las 2 últimas, y nunca al historial', async () => {
    shotsBox();
    const provider = new RecordingProvider([
      makeToolCallRound('c1', 'screen_screenshot', {}),
      makeToolCallRound('c2', 'screen_wait', { seconds: 0.1 }),
      makeToolCallRound('c3', 'screen_wait', { seconds: 0.1 }),
      makeTextRound('listo'),
    ]);
    const { host } = await companionHost(provider, { vision: 'pixels' });
    await collect(host.run('mira la pantalla'));
    const counts = provider.requests.map((r) => r.images?.length ?? 0);
    expect(counts).toEqual([0, 1, 2, 2]);
    expect(provider.requests[3]!.images!.map((i) => i.toolCallId)).toEqual(['c2', 'c3']);
    const history = JSON.stringify(host.agent.getMessages());
    for (const w of [1281, 1282, 1283]) expect(history).not.toContain(pngBase64(w, 800));
  });

  it('un modelo sin visión no recibe las que ya había', async () => {
    shotsBox();
    const provider = new RecordingProvider([
      makeToolCallRound('c1', 'screen_screenshot', {}),
      makeTextRound('vista'),
      makeTextRound('sin ojos'),
    ]);
    const { host } = await companionHost(provider, { vision: 'pixels' });
    await collect(host.run('mira'));
    expect(provider.requests[1]!.images).toHaveLength(1);
    host.agent.switchModel('other-model');
    await collect(host.run('¿y ahora?'));
    expect(provider.requests[2]!.images).toBeUndefined();
  });
});

describe('companion — buscar en sus conversaciones (M19 fase 3)', () => {
  it('search_conversations solo existe si quien lo aloja da la carpeta de sesiones', async () => {
    const without = new RecordingProvider([makeTextRound('hola')]);
    const a = await companionHost(without);
    await collect(a.host.run('hola'));
    expect(offered(without)).not.toContain('search_conversations');

    const withDir = new RecordingProvider([makeTextRound('hola')]);
    const b = await companionHost(withDir, {
      extra: { transcriptsDir: join(root, 'sessions') },
    });
    await collect(b.host.run('hola'));
    expect(offered(withDir)).toContain('search_conversations');
  });
});

describe('companion — el índice de su memoria (M19 fase 2)', () => {
  async function again(dataDir: string, extra: Record<string, unknown> = {}): Promise<string> {
    const config = makeConfig({ box: { enabled: true }, ...extra });
    const host = await SessionHost.create({
      env: createSessionEnv({ cwd: ensureCompanionWorkspace(dataDir), env: {} }),
      config,
      router: new ProviderRouter(config),
      preset: 'companion',
      companionDataDir: dataDir,
    });
    hosts.push(host);
    return host.agent.getMessages()[0]?.content ?? '';
  }

  it('el prompt lleva el índice de lo que recuerda, por sección, y respeta memory.index', async () => {
    const { dataDir } = await companionHost(new MockProvider([]));
    const store = new DecisionStore(join(dataDir, 'memory', 'decisions.json'));
    store.add({
      title: 'Respuestas cortas',
      content: 'Quiere tres líneas.',
      summary: 'Tres líneas máximo',
      type: 'profile',
      tags: [],
      importance: 'high',
    });
    store.add({
      title: 'Lucía',
      content: 'Su hermana, en Valencia.',
      type: 'person',
      tags: [],
      importance: 'medium',
    });

    const prompt = await again(dataDir);
    expect(prompt).toContain('# Memory index');
    expect(prompt).toContain('## You\n- Respuestas cortas — Tres líneas máximo');
    expect(prompt).toContain('## People\n- Lucía');
    // Va tras el bloque de uso de la memoria y antes de su STRATUM.md.
    expect(prompt.indexOf('# Long-term memory')).toBeLessThan(prompt.indexOf('# Memory index'));

    // Apagado: ni rastro.
    expect(await again(dataDir, { memory: { index: { enabled: false } } })).not.toContain(
      '# Memory index',
    );
    // Sin memorias, tampoco hay bloque.
    const { host: empty } = await companionHost(new MockProvider([]));
    expect(empty.agent.getMessages()[0]?.content).not.toContain('# Memory index');
  });

  it('con un tope pequeño el índice lo respeta y cuenta lo que no cabe', async () => {
    const { dataDir } = await companionHost(new MockProvider([]));
    const store = new DecisionStore(join(dataDir, 'memory', 'decisions.json'));
    for (let i = 0; i < 40; i++) {
      store.add({
        title: `Recuerdo número ${i} con título largo`,
        content: 'c',
        type: 'topic',
        tags: [],
        importance: 'medium',
      });
    }
    const prompt = await again(dataDir, { memory: { index: { maxTokens: 120 } } });
    const block = prompt.slice(prompt.indexOf('# Memory index'));
    const end = block.indexOf('\n\n');
    const index = end === -1 ? block : block.slice(0, end);
    expect(index.length).toBeLessThanOrEqual(Math.floor(120 * 3.5));
    expect(index).toMatch(/\(\+\d+ more not shown/);
  });
});

describe('companion — su memoria (§23.6)', () => {
  it('ve su STRATUM.md, no el global del asistente, y el asistente no ve el suyo', async () => {
    const { host, dataDir } = await companionHost(new MockProvider([]), {
      extra: {},
    });
    // Las rutas son las suyas, distintas de las del asistente y de un proyecto.
    const base = makeConfig();
    const assistant = buildAssistantConfig(base, join(root, 'assistant'));
    expect(host.config.memory.decisionsFile).toBe(join(dataDir, 'memory', 'decisions.json'));
    expect(host.config.memory.vectorDb).toBe(join(dataDir, 'memory', 'vectors.db'));
    expect(host.config.memory.decisionsFile).not.toBe(assistant.memory.decisionsFile);
    expect(host.config.memory.globalFile).toBe(join(dataDir, 'STRATUM.md'));

    writeFileSync(join(dataDir, 'STRATUM.md'), 'MEMORIA-COMPANION-XYZ', 'utf-8');
    writeFileSync(join(root, 'global-STRATUM.md'), 'MEMORIA-GLOBAL-XYZ', 'utf-8');
    try {
      const { host: fresh } = await companionHost(new MockProvider([]));
      // Otro dataDir: su STRATUM.md no existe todavía.
      expect(fresh.agent.getMessages()[0]?.content).not.toContain('MEMORIA-GLOBAL-XYZ');

      const config = makeConfig({ box: { enabled: true } });
      const router = new ProviderRouter(config);
      const again = await SessionHost.create({
        env: createSessionEnv({ cwd: ensureCompanionWorkspace(dataDir), env: {} }),
        config,
        router,
        preset: 'companion',
        companionDataDir: dataDir,
      });
      hosts.push(again);
      const companionPrompt = again.agent.getMessages()[0]?.content ?? '';
      expect(companionPrompt).toContain('MEMORIA-COMPANION-XYZ');
      expect(companionPrompt).not.toContain('MEMORIA-GLOBAL-XYZ');

      const desktopDir = join(root, 'desktop-conv');
      mkdirSync(desktopDir, { recursive: true });
      const desktop = await SessionHost.create({
        env: createSessionEnv({ cwd: desktopDir, env: {} }),
        config: makeConfig(),
        router: new ProviderRouter(makeConfig()),
        preset: 'assistant',
        assistantData: { dir: join(root, 'assistant'), legacyMemoryDir: null },
      });
      hosts.push(desktop);
      const desktopPrompt = desktop.agent.getMessages()[0]?.content ?? '';
      expect(desktopPrompt).toContain('MEMORIA-GLOBAL-XYZ');
      expect(desktopPrompt).not.toContain('MEMORIA-COMPANION-XYZ');
    } finally {
      rmSync(join(root, 'global-STRATUM.md'), { force: true });
    }
  });

  it('buildCompanionConfig no depende de la memoria de la config de partida', () => {
    const base = makeConfig();
    const a = buildCompanionConfig(base, join(root, 'x'));
    expect(a.memory.globalFile).not.toBe(base.memory.globalFile);
    expect(a.memory.decisionsFile).not.toBe(base.memory.decisionsFile);
  });

  it('el prompt presenta su memoria como propia, no la de Desktop', () => {
    const prompt = buildCompanionPrompt('Prefiero el tuteo.', { box: 'box' });
    expect(prompt).toContain('## User Memory');
    expect(prompt).toContain('Prefiero el tuteo.');
    expect(prompt).toContain('not shared with Stratum Desktop');
  });
});

describe('companion — skills de serie', () => {
  it('ve las suyas y la de autoría; ni la del asistente ni la de proyecto', async () => {
    const config = makeConfig({ box: { enabled: true }, skills: { enabled: true } });
    const router = new ProviderRouter(config);
    const dataDir = join(root, 'skills-data');
    const host = await SessionHost.create({
      env: createSessionEnv({ cwd: ensureCompanionWorkspace(dataDir), env: {} }),
      config,
      router,
      preset: 'companion',
      companionDataDir: dataDir,
    });
    hosts.push(host);
    const prompt = host.agent.getMessages()[0]?.content ?? '';
    expect(prompt).toContain('stratum-companion-memory');
    expect(prompt).toContain('stratum-skill-authoring');
    expect(prompt).not.toContain('stratum-global-memory');
    expect(prompt).not.toContain('stratum-project-memory');
  });
});

// ---------------------------------------------------------------------------
// M17 — conectores MCP
// ---------------------------------------------------------------------------

const MCP_FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'tools',
  'mcp',
  'fixtures',
  'test-mcp-server.mjs',
);
const fixtureServer = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  command: process.execPath,
  args: [MCP_FIXTURE],
  ...extra,
});

describe('companion — buildCompanionConfig y conectores (M17)', () => {
  it('sus servers MCP son solo los de companion.mcp.servers, nunca los globales', () => {
    const base = makeConfig({
      mcp: { servers: [fixtureServer('global')], readOnlyTools: { global: ['echo'] } },
      companion: {
        mcp: {
          servers: [
            fixtureServer('agenda', { readOnlyTools: ['echo', 'cwd'] }),
            fixtureServer('notas'),
          ],
        },
      },
    });
    const config = buildCompanionConfig(base, join(root, 'cfg'));
    expect(config.mcp.servers.map((s) => s.name)).toEqual(['agenda', 'notas']);
    // `readOnlyTools` es de la config, no del arranque del server.
    for (const s of config.mcp.servers) expect(s).not.toHaveProperty('readOnlyTools');
    // Sustituye al global: lo declarado para `global` no cuenta, y `notas` no declara nada.
    expect(config.mcp.readOnlyTools).toEqual({ agenda: ['echo', 'cwd'] });
    // La config de partida no se toca.
    expect(base.mcp.servers.map((s) => s.name)).toEqual(['global']);
  });

  it('sin conectores: ni servers ni tools declaradas, aunque haya MCP global', () => {
    const base = makeConfig({
      mcp: { servers: [fixtureServer('global')], readOnlyTools: { global: ['echo'] } },
    });
    const config = buildCompanionConfig(base, join(root, 'cfg2'));
    expect(config.mcp.servers).toEqual([]);
    expect(config.mcp.readOnlyTools).toEqual({});
  });
});

describe('companion — prompt de conectores (M17)', () => {
  it('con connectors el prompt los presenta; sin ellos no los menciona', () => {
    const withConnectors = buildCompanionPrompt(undefined, { box: 'box', connectors: true });
    expect(withConnectors).toContain('# Your connectors');
    expect(withConnectors).toContain('mcp__');
    expect(buildCompanionPrompt(undefined, { box: 'box' })).not.toContain('# Your connectors');
    expect(buildCompanionPrompt(undefined, {})).not.toContain('# Your connectors');
  });
});

describe('companion — conectores MCP en la sesión (M17)', () => {
  const connectors = {
    companion: { mcp: { servers: [fixtureServer('fix', { readOnlyTools: ['echo'] })] } },
  };

  it('registra las tools de sus conectores y su prompt los presenta', async () => {
    const provider = new RecordingProvider([makeTextRound('hola')]);
    const { host } = await companionHost(provider, { config: connectors });
    await collect(host.run('hola'));
    const tools = offered(provider);
    expect(tools).toContain('mcp__fix__echo');
    expect(tools).toContain('mcp__fix__cwd');
    // Siguen estando las suyas y sigue sin haber nada de código.
    expect(tools).toContain('exec');
    expect(tools).not.toContain('read_file');
    expect(host.agent.getMessages()[0]?.content).toContain('# Your connectors');
  }, 30_000);

  it('un MCP global (mcp.servers) no llega al companion', async () => {
    const provider = new RecordingProvider([makeTextRound('hola')]);
    const { host } = await companionHost(provider, {
      config: { mcp: { servers: [fixtureServer('global')] } },
    });
    await collect(host.run('hola'));
    expect(offered(provider).filter((t) => t.startsWith('mcp__'))).toEqual([]);
    expect(host.agent.getMessages()[0]?.content).not.toContain('# Your connectors');
  });

  it('el asistente nunca tiene MCP, ni el global ni el del companion', async () => {
    const config = makeConfig({ mcp: { servers: [fixtureServer('global')] }, ...connectors });
    const provider = new RecordingProvider([makeTextRound('hola')]);
    const router = new ProviderRouter(config);
    vi.spyOn(router, 'getActive').mockReturnValue(provider);
    const dir = join(root, 'assistant-mcp');
    mkdirSync(dir, { recursive: true });
    const assistant = await SessionHost.create({
      env: createSessionEnv({ cwd: dir, env: {} }),
      config,
      router,
      preset: 'assistant',
      assistantData: { dir: join(root, 'assistant'), legacyMemoryDir: null },
    });
    hosts.push(assistant);
    await collect(assistant.run('hola'));
    expect(offered(provider).filter((t) => t.startsWith('mcp__'))).toEqual([]);
  });

  it('lo no declarado de solo lectura pide confirmación; lo declarado, no', async () => {
    const confirm = vi.fn(async () => 'approve' as const);
    const { host } = await companionHost(
      new MockProvider([
        makeToolCallRound('c1', 'mcp__fix__echo', { text: 'a' }),
        makeToolCallRound('c2', 'mcp__fix__cwd', {}),
        makeTextRound('hecho'),
      ]),
      { config: connectors, extra: { destructivePolicy: 'ask', gates: { confirm } } },
    );
    const events = await collect(host.run('usa los conectores'));
    expect(events.filter((e) => e.type === 'tool_result')).toHaveLength(2);
    expect(events.some((e) => e.type === 'tool_error')).toBe(false);
    // Solo `cwd` (no declarada) llegó a preguntar; `echo` pasó sin ruido.
    expect(confirm).toHaveBeenCalledTimes(1);
    const [asked] = confirm.mock.calls[0] as unknown as [{ toolName: string }];
    expect(asked.toolName).toBe('mcp__fix__cwd');
  }, 30_000);

  it('una denegación impide que la tool MCP no declarada llegue al server', async () => {
    const confirm = vi.fn(async () => 'deny' as const);
    const { host } = await companionHost(
      new MockProvider([makeToolCallRound('c1', 'mcp__fix__cwd', {}), makeTextRound('vale')]),
      { config: connectors, extra: { destructivePolicy: 'ask', gates: { confirm } } },
    );
    const events = await collect(host.run('dónde estás'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'tool_result')).toBe(false);
  }, 30_000);

  it('con la sesión en ask, la solicitud de una tool MCP es concedible y sin target', async () => {
    const confirm = vi.fn(async () => 'approve' as const);
    const { host } = await companionHost(
      new MockProvider([makeToolCallRound('c1', 'mcp__fix__cwd', {}), makeTextRound('hecho')]),
      { config: connectors, extra: { destructivePolicy: 'ask', gates: { confirm } } },
    );
    await collect(host.run('dónde estás'));
    const [request] = confirm.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(request.grantable).toBe(true);
    expect(request.target).toBeUndefined();
    expect(request.forced).toBeUndefined();
  }, 30_000);

  it('una concesión vigente cubre la tool MCP: no vuelve a preguntar', async () => {
    const confirm = vi.fn(async () => 'deny' as const);
    const { host } = await companionHost(
      new MockProvider([makeToolCallRound('c1', 'mcp__fix__cwd', {}), makeTextRound('hecho')]),
      { config: connectors, extra: { destructivePolicy: 'ask', gates: { confirm } } },
    );
    host.interactions.grants.create({ tool: 'mcp__fix__cwd' }, 10, {
      kind: 'remote',
      client: 'cli',
      connectionId: 1,
      at: 1,
    });
    const events = await collect(host.run('dónde estás'));
    expect(confirm).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === 'tool_result')).toHaveLength(1);
  }, 30_000);
});

describe('buildCompanionConfig con un server MCP por HTTP (M22 parte 3)', () => {
  it('pasa url, auth y allowPrivate al manager, y readOnlyTools a mcp.readOnlyTools', () => {
    const base = StratumConfigSchema.parse({
      companion: {
        mcp: {
          servers: [
            {
              name: 'remoto',
              url: 'https://mcp.example.com/mcp',
              auth: { env: 'REMOTO_TOKEN' },
              readOnlyTools: ['buscar'],
            },
          ],
        },
      },
    });
    const config = buildCompanionConfig(base, join(tmpdir(), 'stratum-companion-http'));
    expect(config.mcp.servers).toHaveLength(1);
    expect(config.mcp.servers[0]).toMatchObject({
      name: 'remoto',
      url: 'https://mcp.example.com/mcp',
      auth: { env: 'REMOTO_TOKEN', header: 'Authorization', scheme: 'Bearer' },
    });
    expect(config.mcp.servers[0]).not.toHaveProperty('readOnlyTools');
    expect(config.mcp.readOnlyTools).toEqual({ remoto: ['buscar'] });
  });
});
