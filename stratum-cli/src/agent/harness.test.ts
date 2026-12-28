import { describe, it, expect } from 'vitest';
import { ReactLoop, ContextManager } from './harness.js';
import { ToolRegistry } from '../tools/registry.js';
import { MockProvider, makeTextRound, makeToolCallRound } from '../providers/mock.js';
import { z } from 'zod';
import type { ToolDefinition, AgentEvent, Message } from './types.js';
import { StratumConfigSchema } from '../config/schema.js';

const defaultConfig = StratumConfigSchema.parse({});

function noopTool(name: string, result: string): ToolDefinition {
  return {
    name,
    description: `Test tool ${name}`,
    schema: z.object({ value: z.string().optional() }),
    async execute(_params, _ctx): Promise<{ ok: true; output: string }> {
      return { ok: true, output: result };
    },
  };
}

async function collectEvents(gen: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const ev of gen) {
    events.push(ev);
  }
  return events;
}

function makeInvalidToolCallRound(id: string, name: string, args: string) {
  return [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: 'function' as const,
                function: { name, arguments: args },
              },
            ],
          },
          finish_reason: null,
          index: 0,
        },
      ],
    },
    {
      choices: [
        {
          delta: {},
          finish_reason: 'tool_calls',
          index: 0,
        },
      ],
    },
  ];
}

describe('ContextManager', () => {
  it('estimates tokens as chars / 3.5 (proxy mode)', () => {
    const cm = new ContextManager(32768, 6);
    const messages = [
      { role: 'user' as const, content: 'hello world' }, // 11 chars
    ];
    const { used, estimated } = cm.usage(messages);
    expect(used).toBe(Math.ceil(11 / 3.5));
    expect(estimated).toBe(true);
  });

  it('computes pct correctly', () => {
    const cm = new ContextManager(1000, 6);
    const messages = [{ role: 'user' as const, content: 'a'.repeat(350) }]; // 350 chars → ~100 tokens
    const { pct } = cm.usage(messages);
    expect(pct).toBe(10); // 100/1000 = 10%
  });

  it('uses real usage when recordUsage is called (estimated=false)', () => {
    const cm = new ContextManager(32768, 6);
    cm.recordUsage(5000);
    const messages = [{ role: 'user' as const, content: 'hello' }];
    const { used, estimated } = cm.usage(messages);
    expect(used).toBe(5000);
    expect(estimated).toBe(false);
  });

  it('maybeCompress returns skipped when below threshold', async () => {
    const cm = new ContextManager(100000, 6, undefined, undefined, 0.8);
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'hello' },
    ];
    const result = await cm.maybeCompress(messages);
    expect(result.kind).toBe('skipped');
  });

  it('maybeCompress truncates when over threshold and no provider', async () => {
    const cm = new ContextManager(10, 1, undefined, undefined, 0.8); // tiny window
    // Build a history that will definitely exceed 80% of 10 tokens
    const messages: import('./types.js').Message[] = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'a'.repeat(40) }, // ~11 tokens alone
      { role: 'assistant' as const, content: 'b'.repeat(40) },
      { role: 'user' as const, content: 'c' },
      { role: 'assistant' as const, content: 'd' },
    ];
    const result = await cm.maybeCompress(messages);
    // Either truncated or pressure — either way it ran
    expect(['truncated', 'pressure']).toContain(result.kind);
    // System prompt must be preserved (index 0)
    expect(messages[0]?.role).toBe('system');
  });

  it('conservative mode raises the threshold so it skips where normal would compress (F6)', async () => {
    // 1000 tokens window, threshold 0.8 → ~850 tokens supera el umbral normal
    // pero queda por debajo del 0.92 efectivo en modo conservative.
    const content = 'a'.repeat(Math.floor(850 * 3.5));
    const build = (): import('./types.js').Message[] => [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content },
      { role: 'assistant' as const, content: 'x' },
      { role: 'user' as const, content: 'y' },
      { role: 'assistant' as const, content: 'z' },
    ];

    const normal = new ContextManager(1000, 1, undefined, undefined, 0.8);
    const normalResult = await normal.maybeCompress(build());
    expect(normalResult.kind).not.toBe('skipped');

    const conservative = new ContextManager(1000, 1, undefined, undefined, 0.8);
    conservative.setCompressionMode('conservative');
    const conservativeResult = await conservative.maybeCompress(build());
    expect(conservativeResult.kind).toBe('skipped');
  });
});

// ---------------------------------------------------------------------------
// Invariante de historial: la API OpenAI-compatible rechaza con 400 tanto un
// mensaje `tool` sin el assistant que lo pidió como un assistant con
// `tool_calls` sin todas sus respuestas. Como el historial se muta en el lugar,
// ese 400 no es recuperable — la sesión queda rota.
// ---------------------------------------------------------------------------
function expectValidToolPairing(messages: import('./types.js').Message[]): void {
  let openIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'assistant') {
      const answered = new Set<string>();
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === 'tool') {
        answered.add(messages[j]!.tool_call_id!);
        j++;
      }
      for (const tc of msg.tool_calls ?? []) {
        expect(answered.has(tc.id), `tool_call ${tc.id} sin respuesta (índice ${i})`).toBe(true);
      }
      openIds = new Set((msg.tool_calls ?? []).map((tc) => tc.id));
      continue;
    }
    if (msg.role === 'tool') {
      expect(
        !!msg.tool_call_id && openIds.has(msg.tool_call_id),
        `tool huérfano en índice ${i}`,
      ).toBe(true);
      continue;
    }
    openIds = new Set();
  }
}

describe('ContextManager — invariante assistant↔tool', () => {
  function historyWithToolCall(): import('./types.js').Message[] {
    return [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'U'.repeat(1500) },
      {
        role: 'assistant',
        content: 'A'.repeat(1500),
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      { role: 'user', content: 'u3' },
      { role: 'assistant', content: 'a3' },
    ];
  }

  it('el truncado duro no deja tool results huérfanos', async () => {
    const cm = new ContextManager(1000, 1, undefined, undefined, 0.8);
    const messages = historyWithToolCall();

    const result = await cm.maybeCompress(messages);

    expect(result.kind).toBe('truncated');
    expect(messages[0]?.role).toBe('system');
    expectValidToolPairing(messages);
  });

  it('el truncado duro no deja tool_calls sin respuesta', async () => {
    const cm = new ContextManager(1000, 1, undefined, undefined, 0.8);
    // El assistant con tool_calls cae en zona protegida; su tool result no.
    const messages: import('./types.js').Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'U'.repeat(3000) },
      { role: 'assistant', content: 'A'.repeat(3000) },
      { role: 'user', content: 'u2' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_9', type: 'function', function: { name: 'bash', arguments: '{}' } },
        ],
      },
    ];

    await cm.maybeCompress(messages);
    expectValidToolPairing(messages);
  });

  it('la compresión vía LLM preserva el emparejamiento', async () => {
    const fakeProvider = {
      async *complete() {
        yield { choices: [{ delta: { content: 'resumen' }, finish_reason: null, index: 0 }] };
      },
    } as unknown as import('../providers/base.js').IProvider;

    const cm = new ContextManager(1000, 1, fakeProvider, 'test-model', 0.8);
    const messages = historyWithToolCall();

    const result = await cm.maybeCompress(messages);

    expect(result.kind).toBe('compressed');
    expectValidToolPairing(messages);
  });
});

describe('ContextManager — usage tras tool results', () => {
  it('no ignora lo añadido desde el último usage real del provider', () => {
    const cm = new ContextManager(10_000, 2, undefined, undefined, 0.8);
    const messages: import('./types.js').Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1' },
    ];
    cm.recordUsage(7000); // 70% reportado por el provider en el call anterior

    // Un solo tool result truncado a 30k chars ≈ 8.5k tokens
    messages.push({ role: 'tool', tool_call_id: 'c1', content: 'X'.repeat(30_000) });

    const u = cm.usage(messages);
    expect(u.used).toBeGreaterThan(8000);
    expect(u.pct).toBeGreaterThan(80);
    expect(u.estimated).toBe(true); // el proxy por chars superó al dato real
  });

  it('calibra el proxy chars/3.5 con el tokenizador real del modelo', () => {
    const cm = new ContextManager(100_000, 2, undefined, undefined, 0.8);
    const prompt: import('./types.js').Message[] = [
      { role: 'system', content: 'S'.repeat(35_000) }, // proxy: 10 000 tokens
    ];
    // El modelo dice que ese prompt son 5 000 tokens → el proxy sobreestima x2
    cm.recordUsage(5000, prompt);

    // Se duplica el historial: el proxy diría 20 000, calibrado son 10 000
    prompt.push({ role: 'user', content: 'U'.repeat(35_000) });
    const u = cm.usage(prompt);

    expect(u.used).toBe(10_000);
    expect(u.estimated).toBe(true);
    // El factor se aplica a tokens del proxy, no a chars: 0,5, no 0,5 × 3,5.
    expect(cm.calibration).toBe(0.5);
    expect(cm.lastCalibration).toEqual({ promptTokens: 5000, proxyTokens: 10_000 });
  });

  it('al crecer el historial no multiplica también los tokens del catálogo de herramientas', () => {
    const cm = new ContextManager(100_000, 2);
    const messages: import('./types.js').Message[] = [
      { role: 'system', content: 's'.repeat(3500) },
    ];
    const tools = [
      {
        type: 'function' as const,
        function: { name: 'example', description: 'd'.repeat(17500), parameters: {} },
      },
    ];
    const fixed = Math.ceil(JSON.stringify(tools).length / 3.5);
    cm.recordSent(messages, tools);
    cm.recordUsage(1000 + fixed, messages);
    messages.push({ role: 'user', content: 'u'.repeat(7000) });
    expect(cm.usage(messages).used).toBe(3000 + fixed);
    expect(cm.lastCalibration).toEqual({ promptTokens: 1000 + fixed, proxyTokens: 1000 });
  });

  it('M11: la memoria de sesión que ya hay se mide en las mismas unidades que lo que se compacta', async () => {
    const cm = new ContextManager(100_000, 1, undefined, undefined, 0.8);
    const memory = 'm'.repeat(3_500); // ≈ 1 000 tokens de memoria de sesión
    const messages: import('./types.js').Message[] = [
      {
        role: 'system',
        content: `${'x'.repeat(350)}\n\n<session_memory>\n${memory}\n</session_memory>`,
      },
    ];
    for (let i = 0; i < 8; i++) {
      messages.push({ role: 'user', content: 'u'.repeat(3_500) }); // 1 000 tokens
      messages.push({ role: 'assistant', content: 'ok' });
    }
    // Calibración neutra: el provider confirma el proxy (factor 1).
    const proxy = cm.usage(messages).used;
    cm.recordUsage(proxy, messages);

    let chunk: import('./types.js').Message[] = [];
    cm.attachSession({
      budget: () => ({
        window: 12_000,
        reserveOutput: 2_000,
        usableInput: 10_000,
        recent: 6_000,
        sessionMemory: 2_000,
        projectMemory: 0,
        globalMemory: 0,
        compactAt: 0.6,
        target: 0.5,
      }),
      overheadTokens: () => 0,
      record: () => {},
      compact: async (c) => {
        chunk = c;
        return { ok: false, cancelled: false, reason: 'summarizer', error: 'no hace falta' };
      },
      applyMemory: () => {},
      committed: () => {},
    });
    await cm.maybeCompress(messages);

    // ~9 100 de entrada, objetivo 5 000, hueco de la memoria 2 000 − 1 000: hay
    // que dejar ≤ 4 000, seis turnos. Con la memoria medida ×3,5 (el fallo) el
    // hueco era 0 y salían cinco.
    expect(chunk.filter((m) => m.role === 'user')).toHaveLength(6);
  });

  describe('M11: las tools se cuentan una sola vez', () => {
    const budget = () => ({
      window: 12_000,
      reserveOutput: 2_000,
      usableInput: 10_000,
      recent: 6_000,
      sessionMemory: 2_000,
      projectMemory: 0,
      globalMemory: 0,
      compactAt: 0.65,
      target: 0.5,
    });
    // ≈ 5 000 tokens de proxy de mensajes; las tools, otros 1 000.
    const history = (): import('./types.js').Message[] => {
      const messages: import('./types.js').Message[] = [{ role: 'system', content: 'sys' }];
      for (let i = 0; i < 10; i++) {
        messages.push({ role: 'user', content: 'u'.repeat(1_750) }); // 500 tokens
        messages.push({ role: 'assistant', content: 'ok' });
      }
      return messages;
    };
    const session = (
      onCompact: (tokens: { before: number; after: number }) => void,
    ): import('./harness.js').SessionCompactor => ({
      budget,
      overheadTokens: () => 1_000,
      record: () => {},
      compact: async (_chunk, tokens) => {
        onCompact(tokens);
        return {
          ok: true,
          memoryVersion: 1,
          report: { added: 0, superseded: 0, completed: 0, conflicts: 0, rejected: 0 },
        };
      },
      applyMemory: () => {},
      committed: () => {},
    });

    it('prompt_tokens ya incluye las tools: no compacta por debajo del umbral', async () => {
      const cm = new ContextManager(100_000, 1, undefined, undefined, 0.8);
      const messages = history();
      const proxy = cm.usage(messages).used;
      // El provider cuenta mensajes + tools: 6 000 de 10 000 (60 % < 65 %).
      cm.recordUsage(proxy + 1_000, messages);
      let called = false;
      cm.attachSession(session(() => (called = true)));
      const result = await cm.maybeCompress(messages);
      // Antes sumaba las tools encima (7 000, 70 %) y compactaba.
      expect(result).toEqual({ kind: 'skipped' });
      expect(called).toBe(false);
    });

    it('tokensBefore y tokensAfter no inflan con las tools', async () => {
      const cm = new ContextManager(100_000, 1, undefined, undefined, 0.8);
      const messages = history();
      const proxy = cm.usage(messages).used;
      cm.recordUsage(proxy + 1_000, messages);
      let seen: { before: number; after: number } | undefined;
      cm.attachSession(session((t) => (seen = t)));
      const result = await cm.compress(messages);
      expect(seen?.before).toBe(proxy + 1_000);
      expect(result.kind).toBe('compressed');
      if (result.kind !== 'compressed') return;
      expect(result.tokensBefore).toBe(proxy + 1_000);
      // Tras quitar lo compactado: el proxy de lo que queda + las tools, con el
      // factor real (1). `cm.usage` aplicaría el de solo mensajes, que absorbe las tools.
      const uncalibrated = new ContextManager(100_000, 1, undefined, undefined, 0.8);
      expect(result.tokensAfter).toBe(uncalibrated.usage(messages).used + 1_000);
    });
  });

  it('sin calibración cae al proxy chars/3.5 sin corregir', () => {
    const cm = new ContextManager(100_000, 2, undefined, undefined, 0.8);
    const messages: import('./types.js').Message[] = [{ role: 'user', content: 'X'.repeat(3500) }];
    expect(cm.usage(messages).used).toBe(1000);
  });

  it('sigue usando el dato real del provider cuando es el mayor', () => {
    const cm = new ContextManager(32768, 6);
    cm.recordUsage(5000);
    const { used, estimated } = cm.usage([{ role: 'user', content: 'hello' }]);
    expect(used).toBe(5000);
    expect(estimated).toBe(false);
  });
});

describe('ReactLoop', () => {
  it('emits text events and done(stop) for text-only response', async () => {
    const provider = new MockProvider([makeTextRound('Hello from agent')]);
    const registry = new ToolRegistry();
    const messages: Message[] = [{ role: 'system', content: 'sys' }];

    const loop = new ReactLoop(provider, registry, messages, defaultConfig, 'test-model', 32768);
    const events = await collectEvents(loop.run());

    const textDeltas = events.filter((e) => e.type === 'text_delta');
    expect(textDeltas.length).toBeGreaterThan(0);

    const done = events.find((e) => e.type === 'done');
    expect(done).toEqual({ type: 'done', stopReason: 'stop' });
  });

  it('dispatches a tool call and loops for the result', async () => {
    const registry = new ToolRegistry();
    registry.register(noopTool('read_file', 'file content here'));

    const provider = new MockProvider([
      makeToolCallRound('c1', 'read_file', { value: 'test.txt' }),
      makeTextRound('File says: file content here'),
    ]);

    const messages: Message[] = [{ role: 'system', content: 'sys' }];
    const loop = new ReactLoop(provider, registry, messages, defaultConfig, 'test-model', 32768);
    const events = await collectEvents(loop.run());

    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult).toMatchObject({
      type: 'tool_result',
      name: 'read_file',
      result: 'file content here',
    });

    const done = events.find((e) => e.type === 'done');
    expect(done).toEqual({ type: 'done', stopReason: 'stop' });
  });

  it('caps at maxIterations', async () => {
    const registry = new ToolRegistry();
    registry.register(noopTool('bash', 'loop output'));

    // Every round returns a tool call — loop never stops on its own
    const round = makeToolCallRound('c1', 'bash', { value: 'x' });
    const provider = new MockProvider(Array(60).fill(round));

    const messages: Message[] = [{ role: 'system', content: 'sys' }];
    const config = StratumConfigSchema.parse({ agent: { maxIterations: 3 } });
    const loop = new ReactLoop(provider, registry, messages, config, 'test-model', 32768);
    const events = await collectEvents(loop.run());

    const done = events.find((e) => e.type === 'done');
    expect(done).toEqual({ type: 'done', stopReason: 'max_iterations' });
  });

  describe('aviso de llamada repetida', () => {
    const scopeCapturing = () => {
      const events: import('../trace/records.js').TraceRuntimeEvent[] = [];
      const scope: import('../trace/recorder.js').TraceScope = {
        turnStart: () => {},
        turnEnd: () => {},
        modelStart: () => ({ firstChunk: () => {}, usage: () => {}, end: () => {} }),
        event: () => {},
        runtime: (ev) => void events.push(ev),
        child: () => scope,
      };
      return { scope, events };
    };
    const runWith = async (rounds: ReturnType<typeof makeTextRound>[]) => {
      const registry = new ToolRegistry();
      registry.register(noopTool('read_file', 'contenido'));
      registry.register(noopTool('write_file', 'escrito'));
      registry.register({
        ...noopTool('nuke', 'nunca'),
        preflight: () => ({ ok: false, error: 'vetada', recoverable: true }),
      });
      const messages: Message[] = [{ role: 'system', content: 'sys' }];
      const { scope, events } = scopeCapturing();
      const loop = new ReactLoop(
        new MockProvider(rounds),
        registry,
        messages,
        defaultConfig,
        'test-model',
        32768,
      );
      await collectEvents(loop.run({ trace: scope }));
      const repeats = events.filter((e) => e.event === 'repeat');
      const toolMessages = messages.filter((m) => m.role === 'tool');
      return { repeats, toolMessages };
    };

    it('la misma lectura dos veces: avisa al modelo, lo traza y no veta', async () => {
      const { repeats, toolMessages } = await runWith([
        makeToolCallRound('c1', 'read_file', { value: 'a.txt' }),
        makeToolCallRound('c2', 'read_file', { value: 'a.txt' }),
        makeTextRound('listo'),
      ]);
      expect(repeats).toEqual([{ event: 'repeat', tool: 'read_file', callId: 'c2', count: 1 }]);
      // La segunda se ejecutó igual y el aviso va detrás de su resultado.
      expect(toolMessages[1]?.content).toMatch(/^contenido\n\n<repeated_tool_call>/);
      expect(toolMessages[1]?.content).toContain('`read_file`');
      expect(toolMessages[0]?.content).toBe('contenido');
    });

    it('otros argumentos, o un cambio entre medias, no son repetición', async () => {
      const { repeats, toolMessages } = await runWith([
        makeToolCallRound('c1', 'read_file', { value: 'a.txt' }),
        makeToolCallRound('c2', 'read_file', { value: 'b.txt' }),
        makeToolCallRound('c3', 'write_file', { value: 'a.txt' }),
        makeToolCallRound('c4', 'read_file', { value: 'a.txt' }),
        makeTextRound('listo'),
      ]);
      expect(repeats).toEqual([]);
      expect(toolMessages.some((m) => m.content?.includes('<repeated_tool_call>'))).toBe(false);
    });

    it('relanzar tal cual la misma tool que cambia el estado sí cuenta', async () => {
      const { repeats } = await runWith([
        makeToolCallRound('c1', 'write_file', { value: 'a.txt' }),
        makeToolCallRound('c2', 'write_file', { value: 'a.txt' }),
        makeToolCallRound('c3', 'write_file', { value: 'a.txt' }),
        makeTextRound('listo'),
      ]);
      expect(repeats.map((r) => (r.event === 'repeat' ? r.count : -1))).toEqual([1, 2]);
    });

    it('una llamada vetada no se ejecutó: ni cuenta ni cierra la ventana', async () => {
      const { repeats } = await runWith([
        makeToolCallRound('c1', 'read_file', { value: 'a.txt' }),
        makeToolCallRound('c2', 'nuke', { value: 'x' }),
        makeToolCallRound('c3', 'nuke', { value: 'x' }),
        makeToolCallRound('c4', 'read_file', { value: 'a.txt' }),
        makeTextRound('listo'),
      ]);
      // Sin veto, la segunda `nuke` sería repetición y cerraría la ventana.
      expect(repeats).toEqual([{ event: 'repeat', tool: 'read_file', callId: 'c4', count: 1 }]);
    });
  });

  describe('corte de llamadas repetidas', () => {
    type Req = import('../providers/base.js').CompletionRequest;
    const setup = (rounds: ReturnType<typeof makeTextRound>[], config = defaultConfig) => {
      const ran: string[] = [];
      const registry = new ToolRegistry();
      for (const name of ['read_file', 'web_search', 'write_file', 'mcp__bus__next']) {
        const base = noopTool(name, 'salida');
        registry.register({
          ...base,
          execute: async (input: never, ctx: never) => {
            ran.push(name);
            return base.execute(input, ctx);
          },
        });
      }
      const requests: Req[] = [];
      const provider = new MockProvider(rounds);
      const complete = provider.complete.bind(provider);
      provider.complete = (req: Req) => {
        requests.push({ ...req, messages: [...req.messages] });
        return complete(req);
      };
      const messages: Message[] = [{ role: 'system', content: 'sys' }];
      const loop = new ReactLoop(provider, registry, messages, config, 'test-model', 32768);
      return { loop, ran, requests, messages };
    };
    const same = (n: number, name = 'read_file') =>
      Array.from({ length: n }, (_, i) => makeToolCallRound(`c${i}`, name, { value: 'a' }));

    it('la cuarta lectura idéntica no se ejecuta y el modelo recibe el porqué', async () => {
      const { loop, ran, requests } = setup([...same(4), makeTextRound('listo')]);
      const events = await collectEvents(loop.run());
      expect(ran).toHaveLength(3);
      const err = events.find((e) => e.type === 'tool_error');
      expect(err).toMatchObject({ id: 'c3', recoverable: true });
      // Sin `blocked`: un cliente del protocolo ya instalado no conoce ese origen.
      expect(err).not.toHaveProperty('blocked', 'repeat');
      expect(requests.at(-1)?.toolChoice).toBeUndefined();
      expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'stop' });
    });

    it('si insiste, la petición siguiente va sin tools y el turno acaba con respuesta', async () => {
      const { loop, ran, requests, messages } = setup([
        ...same(5),
        makeTextRound('esto es lo que sé'),
      ]);
      const events = await collectEvents(loop.run());
      expect(ran).toHaveLength(3);
      expect(requests).toHaveLength(6);
      expect(requests.map((r) => r.toolChoice)).toEqual([...Array(5).fill(undefined), 'none']);
      expect(requests[5]?.tools?.length).toBeGreaterThan(0);
      expect(messages.at(-2)?.content).toContain('tools are off');
      expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'stop' });
    });

    it('un backend que ignora toolChoice: el turno se cierra sin ejecutar nada más', async () => {
      const { loop, ran, messages } = setup(same(12));
      const events = await collectEvents(loop.run());
      expect(ran).toHaveLength(3);
      expect(messages.filter((m) => m.role === 'tool')).toHaveLength(6);
      expect(events.at(-2)).toMatchObject({
        type: 'warning',
        message: expect.stringMatching(/^repeated_calls:/),
      });
      expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'max_iterations' });
      expectValidToolPairing(messages);
    });

    it('alternar dos búsquedas también se corta', async () => {
      const rounds = Array.from({ length: 8 }, (_, i) =>
        makeToolCallRound(`c${i}`, 'web_search', { value: i % 2 ? 'a' : 'b' }),
      );
      const { loop, ran } = setup([...rounds, makeTextRound('fin')]);
      await collectEvents(loop.run());
      expect(ran).toHaveLength(6);
    });

    it('un cambio entre medias pone la cuenta a cero', async () => {
      const { loop, ran } = setup([
        ...same(3),
        makeToolCallRound('w', 'write_file', { value: 'a' }),
        ...same(3),
        makeTextRound('fin'),
      ]);
      const events = await collectEvents(loop.run());
      expect(ran).toHaveLength(7);
      expect(events.some((e) => e.type === 'tool_error')).toBe(false);
    });

    it('repetir algo que actúa no se corta; una lectura MCP declarada, sí', async () => {
      const write = setup([...same(6, 'write_file'), makeTextRound('fin')]);
      await collectEvents(write.loop.run());
      expect(write.ran).toHaveLength(6);

      const mcp = setup([...same(4, 'mcp__bus__next'), makeTextRound('fin')], {
        ...defaultConfig,
        mcp: { ...defaultConfig.mcp, readOnlyTools: { bus: ['next'] } },
      });
      await collectEvents(mcp.loop.run());
      expect(mcp.ran).toHaveLength(3);

      const undeclared = setup([...same(5, 'mcp__bus__next'), makeTextRound('fin')]);
      await collectEvents(undeclared.loop.run());
      expect(undeclared.ran).toHaveLength(5);
    });
  });

  it('injects tool error into history and continues loop (inject & recover)', async () => {
    const registry = new ToolRegistry();
    // Tool that always fails
    registry.register({
      name: 'fail_tool',
      description: 'always fails',
      schema: z.object({}),
      async execute(): Promise<{ ok: false; error: string; recoverable: boolean }> {
        return { ok: false, error: 'tool failed', recoverable: true };
      },
    });

    const provider = new MockProvider([
      makeToolCallRound('c1', 'fail_tool', {}),
      makeTextRound('I see the tool failed, I will recover'),
    ]);

    const messages: Message[] = [{ role: 'system', content: 'sys' }];
    const loop = new ReactLoop(provider, registry, messages, defaultConfig, 'test-model', 32768);
    const events = await collectEvents(loop.run());

    const toolErr = events.find((e) => e.type === 'tool_error');
    expect(toolErr).toMatchObject({ type: 'tool_error', name: 'fail_tool', recoverable: true });

    const injectedToolMessage = messages.find(
      (message) => message.role === 'tool' && message.name === 'fail_tool',
    );
    expect(injectedToolMessage?.content).toContain(
      '<suggestion>Review the error above and adjust the tool call parameters accordingly.</suggestion>',
    );

    // Loop should continue and eventually stop
    const done = events.find((e) => e.type === 'done');
    expect(done).toEqual({ type: 'done', stopReason: 'stop' });
  });

  it('injects parse errors with a JSON-specific suggestion', async () => {
    const provider = new MockProvider([
      makeInvalidToolCallRound('c1', 'bash', '{invalid json'),
      makeTextRound('Recovered after parse error'),
    ]);
    const registry = new ToolRegistry();
    const messages: Message[] = [{ role: 'system', content: 'sys' }];

    const loop = new ReactLoop(provider, registry, messages, defaultConfig, 'test-model', 32768);
    const events = await collectEvents(loop.run());

    const toolErr = events.find((e) => e.type === 'tool_error');
    expect(toolErr).toMatchObject({ type: 'tool_error', name: 'bash', recoverable: false });

    const injectedToolMessage = messages.find(
      (message) => message.role === 'tool' && message.name === 'bash',
    );
    expect(injectedToolMessage?.content).toContain(
      '<suggestion>Ensure the tool call arguments are valid JSON.</suggestion>',
    );
  });

  it('respects AbortSignal cancellation', async () => {
    const provider = new MockProvider([makeTextRound('Long response...')]);
    const registry = new ToolRegistry();
    const messages: Message[] = [{ role: 'system', content: 'sys' }];

    const controller = new AbortController();
    controller.abort(); // abort immediately

    const loop = new ReactLoop(provider, registry, messages, defaultConfig, 'test-model', 32768);
    const events = await collectEvents(loop.run({ signal: controller.signal }));

    const done = events.find((e) => e.type === 'done');
    expect(done).toMatchObject({ type: 'done', stopReason: 'cancelled' });
  });
});
