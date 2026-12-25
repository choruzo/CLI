import { describe, it, expect, vi } from 'vitest';
import { forcedNoticeOf } from '../../connectors/notices.js';
import { z } from 'zod';
import {
  sanitizeSegment,
  mcpToolName,
  parseMcpToolName,
  flattenContent,
  buildMcpTool,
  describeForcedMcpCall,
  FORCED_DESCRIPTION_MAX,
  MCP_TOOL_NAME_MAX,
} from './bridge.js';
import type { McpServerClient, McpToolInfo } from './client.js';
import { ToolDispatcher, ToolRegistry } from '../registry.js';
import type {
  ApprovalGrantLookup,
  ConfirmRequest,
  DestructiveDecision,
  ToolContext,
  ToolResult,
} from '../../agent/types.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { StratumConfigSchema } from '../../config/schema.js';

// ---------------------------------------------------------------------------
// Naming helpers
// ---------------------------------------------------------------------------

describe('sanitizeSegment', () => {
  it('deja pasar caracteres válidos', () => {
    expect(sanitizeSegment('my-server_1')).toBe('my-server_1');
  });

  it('reemplaza / y espacios por _', () => {
    expect(sanitizeSegment('my/server name')).toBe('my_server_name');
  });
});

describe('mcpToolName', () => {
  it('genera nombre con prefijo mcp__', () => {
    expect(mcpToolName('filesystem', 'read_file')).toBe('mcp__filesystem__read_file');
  });

  it('sanitiza segmentos con caracteres especiales y los marca con hash', () => {
    expect(mcpToolName('my/server', 'read file')).toMatch(
      /^mcp__my_server_[0-9a-f]{6}__read_file_[0-9a-f]{6}$/,
    );
  });

  it('dos originales que sanitizan igual no colisionan', () => {
    expect(mcpToolName('a.b', 't')).not.toBe(mcpToolName('a_b', 't'));
    expect(mcpToolName('s', 'x y')).not.toBe(mcpToolName('s', 'x_y'));
    expect(mcpToolName('s', 'x y')).not.toBe(mcpToolName('s', 'x/y'));
  });

  it('es estable: el mismo par da siempre el mismo nombre', () => {
    expect(mcpToolName('my server', 'a.b')).toBe(mcpToolName('my server', 'a.b'));
  });

  it('un segmento vacío también lleva hash', () => {
    expect(mcpToolName('s', '')).toMatch(/^mcp__s___[0-9a-f]{6}$/);
  });

  it('recorta a 64 caracteres con hash del par original', () => {
    const long = 'get_' + 'x'.repeat(80);
    const a = mcpToolName('chrome-devtools', long);
    const b = mcpToolName('chrome-devtools', long + '_2');
    expect(a).toHaveLength(MCP_TOOL_NAME_MAX);
    expect(b).toHaveLength(MCP_TOOL_NAME_MAX);
    expect(a).not.toBe(b);
    expect(a.startsWith('mcp__chrome-devtools__get_xxx')).toBe(true);
  });

  it('cumple el regex ^[a-zA-Z0-9_-]+$ en todos los casos', () => {
    for (const [s, t] of [
      ['chrome-devtools', 'navigate_page'],
      ['my server', 'tool.with.dots'],
      ['ñandú', 'ümlaut'],
      ['s', 'y'.repeat(100)],
    ] as const) {
      const name = mcpToolName(s, t);
      expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect(name.length).toBeLessThanOrEqual(MCP_TOOL_NAME_MAX);
    }
  });
});

describe('parseMcpToolName', () => {
  it('parsea un nombre válido', () => {
    expect(parseMcpToolName('mcp__filesystem__read_file')).toEqual({
      server: 'filesystem',
      tool: 'read_file',
    });
  });

  it('devuelve null si no tiene prefijo mcp__', () => {
    expect(parseMcpToolName('read_file')).toBeNull();
  });

  it('devuelve null si sólo hay un segmento tras el prefijo', () => {
    expect(parseMcpToolName('mcp__onlyone')).toBeNull();
  });

  it('maneja tools con __ en el nombre', () => {
    const result = parseMcpToolName('mcp__server__tool__with__underscores');
    expect(result).toEqual({ server: 'server', tool: 'tool__with__underscores' });
  });
});

// ---------------------------------------------------------------------------
// flattenContent
// ---------------------------------------------------------------------------

describe('flattenContent', () => {
  it('aplana bloques text', () => {
    expect(
      flattenContent([
        { type: 'text', text: 'hello' },
        { type: 'text', text: 'world' },
      ]),
    ).toBe('hello\nworld');
  });

  it('inserta placeholder para image y audio, con tamaño', () => {
    expect(flattenContent([{ type: 'image', mimeType: 'image/png' }])).toBe('[image: image/png]');
    expect(flattenContent([{ type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }])).toBe(
      '[audio: audio/wav, 3 bytes]',
    );
  });

  it('incluye el texto de un recurso embebido', () => {
    expect(
      flattenContent([
        { type: 'resource', resource: { uri: 'file:///foo.txt', text: 'hola\nmundo' } },
      ]),
    ).toBe('[resource: file:///foo.txt]\nhola\nmundo');
  });

  it('describe un recurso binario sin volcarlo', () => {
    expect(
      flattenContent([
        {
          type: 'resource',
          resource: { uri: 'file:///b.bin', mimeType: 'application/pdf', blob: 'AAAAAA==' },
        },
      ]),
    ).toBe('[resource: file:///b.bin, application/pdf, binary, 4 bytes]');
  });

  it('describe un resource_link', () => {
    expect(flattenContent([{ type: 'resource_link', uri: 'file:///l', name: 'log' }])).toBe(
      '[resource link: file:///l (log)]',
    );
  });

  it('inserta placeholder genérico para tipos desconocidos', () => {
    expect(flattenContent([{ type: 'hologram' }])).toBe('[hologram]');
  });

  it('sin bloques recurre a structuredContent', () => {
    expect(flattenContent([], { a: 1 })).toBe('{\n  "a": 1\n}');
  });

  it('tolera un content ausente o mal formado', () => {
    expect(flattenContent(undefined)).toBe('');
    expect(flattenContent('texto suelto')).toBe('');
    expect(flattenContent([null, 3, { type: 'text', text: 'ok' }])).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// buildMcpTool
// ---------------------------------------------------------------------------

function makeClient(status: McpServerClient['status'] = 'connected'): McpServerClient {
  return {
    name: 'filesystem',
    status,
    tools: [],
    connect: vi.fn(),
    callTool: vi.fn(),
    ping: vi.fn(),
    close: vi.fn(),
    reconnect: vi.fn(),
    toolTimeout: 120000,
  } as unknown as McpServerClient;
}

const sampleTool: McpToolInfo = {
  name: 'read_file',
  description: 'Read a file',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
};

const baseCtx = {
  signal: new AbortController().signal,
  cwd: '/tmp',
  // Config completa desde el schema: un objeto parcial deja de ser un
  // `StratumConfig` válido cada vez que el schema gana una clave.
  config: StratumConfigSchema.parse({
    tools: { confirmDestructive: false, destructivePatterns: [] },
    memory: { autoExtract: false },
  }),
};

describe('buildMcpTool', () => {
  it('genera el nombre correcto', () => {
    const tool = buildMcpTool(makeClient(), sampleTool);
    expect(tool.name).toBe('mcp__filesystem__read_file');
  });

  it('propaga la descripción', () => {
    const tool = buildMcpTool(makeClient(), sampleTool);
    expect(tool.description).toBe('Read a file');
  });

  it('rawParameters contiene el JSON Schema original', () => {
    const tool = buildMcpTool(makeClient(), sampleTool);
    expect(tool.rawParameters).toEqual(sampleTool.inputSchema);
  });

  it('toToolSchemas usa rawParameters directamente', () => {
    const registry = new ToolRegistry();
    registry.register(buildMcpTool(makeClient(), sampleTool));
    const schemas = registry.toToolSchemas();
    expect(schemas[0]!.function.parameters).toEqual(sampleTool.inputSchema);
  });

  it('devuelve XML de no disponible cuando el server está disconnected', async () => {
    const tool = buildMcpTool(makeClient('disconnected'), sampleTool);
    const result = await tool.execute({}, baseCtx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('<tool_error>');
      expect(result.error).toContain("MCP server 'filesystem'");
      expect(result.recoverable).toBe(true);
    }
  });

  it('devuelve XML con "reconnecting..." cuando el server está reconectando', async () => {
    const tool = buildMcpTool(makeClient('reconnecting'), sampleTool);
    const result = await tool.execute({}, baseCtx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('reconnecting...');
    }
  });

  it('propaga el resultado exitoso del server', async () => {
    const client = makeClient('connected');
    vi.mocked(client.callTool).mockResolvedValue({
      content: [{ type: 'text', text: 'file contents' }],
      isError: false,
    });
    const tool = buildMcpTool(client, sampleTool);
    const result = await tool.execute({ path: '/foo.txt' }, baseCtx);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.output).toBe('file contents');
  });

  it('devuelve ok:false cuando el server responde con isError:true', async () => {
    const client = makeClient('connected');
    vi.mocked(client.callTool).mockResolvedValue({
      content: [{ type: 'text', text: 'File not found' }],
      isError: true,
    });
    const tool = buildMcpTool(client, sampleTool);
    const result = await tool.execute({ path: '/missing.txt' }, baseCtx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('File not found');
  });

  it('captura excepciones de callTool y las devuelve como ok:false', async () => {
    const client = makeClient('connected');
    vi.mocked(client.callTool).mockRejectedValue(new Error('connection lost'));
    const tool = buildMcpTool(client, sampleTool);
    const result = await tool.execute({}, baseCtx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('connection lost');
  });

  it('el server no conectado no cuenta como fallo de la tool', async () => {
    const tool = buildMcpTool(makeClient('reconnecting'), sampleTool);
    const result = await tool.execute({}, baseCtx);
    expect(result).toMatchObject({ ok: false, countsAsFailure: false });
  });

  it('usa el toolTimeout del server como timeout de la tool y de la llamada', async () => {
    const client = makeClient('connected');
    (client as unknown as { toolTimeout: number }).toolTimeout = 4321;
    vi.mocked(client.callTool).mockResolvedValue({ content: [{ type: 'text', text: 'x' }] });
    const tool = buildMcpTool(client, sampleTool);
    expect(tool.timeout).toBe(4321);
    await tool.execute({}, baseCtx);
    expect(client.callTool).toHaveBeenCalledWith('read_file', {}, baseCtx.signal, 4321);
  });

  it('un cierre de conexión a mitad avisa de que la acción pudo hacerse', async () => {
    const client = makeClient('connected');
    vi.mocked(client.callTool).mockRejectedValue(
      new McpError(ErrorCode.ConnectionClosed, 'Connection closed'),
    );
    const result = await buildMcpTool(client, sampleTool).execute({}, baseCtx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('closed the connection');
      expect(result.error).toContain('may or may not have been performed');
    }
  });

  it('un error sin detalles y un resultado vacío se describen', async () => {
    const client = makeClient('connected');
    vi.mocked(client.callTool).mockResolvedValueOnce({ content: [], isError: true });
    vi.mocked(client.callTool).mockResolvedValueOnce({ content: [] });
    const tool = buildMcpTool(client, sampleTool);
    const err = await tool.execute({}, baseCtx);
    const ok = await tool.execute({}, baseCtx);
    expect(err.ok).toBe(false);
    if (!err.ok) expect(err.error).toContain('without details');
    expect(ok).toEqual({ ok: true, output: '(the tool returned no content)' });
  });

  it('un nombre renombrado lleva el original en la descripción', () => {
    const tool = buildMcpTool(makeClient(), { ...sampleTool, name: 'read.file' });
    expect(tool.name).toMatch(/^mcp__filesystem__read_file_[0-9a-f]{6}$/);
    expect(tool.description).toContain('(MCP tool "filesystem/read.file")');
  });
});

describe('buildMcpTool — confirmMutating (M17)', () => {
  const declared = StratumConfigSchema.parse({
    memory: { autoExtract: false },
    mcp: { readOnlyTools: { filesystem: ['read_file'] } },
  });

  it('sin la opción no hay isDestructive: las sesiones de código no cambian', () => {
    expect(buildMcpTool(makeClient(), sampleTool).isDestructive).toBeUndefined();
    expect(
      buildMcpTool(makeClient(), sampleTool, { confirmMutating: false }).isDestructive,
    ).toBeUndefined();
  });

  it('con la opción, lo declarado de solo lectura no es destructivo y lo demás sí', () => {
    const read = buildMcpTool(makeClient(), sampleTool, { confirmMutating: true });
    const write = buildMcpTool(
      makeClient(),
      { ...sampleTool, name: 'write_file' },
      { confirmMutating: true },
    );
    const ctx = { ...baseCtx, config: declared };
    expect(read.isDestructive?.({ path: 'a' }, ctx)).toBe(false);
    expect(write.isDestructive?.({ path: 'a' }, ctx)).toBe(true);
  });

  it('sin ninguna declaración todo es destructivo', () => {
    const read = buildMcpTool(makeClient(), sampleTool, { confirmMutating: true });
    expect(read.isDestructive?.({}, baseCtx)).toBe(true);
  });
});

describe('buildMcpTool — confirmación forzada (M27)', () => {
  const proposal = {
    accion: 'crear',
    id: 'stratum_luz_pasillo',
    config: {
      alias: 'Luz del pasillo',
      triggers: [{ trigger: 'state', entity_id: 'binary_sensor.pasillo', to: 'on' }],
      actions: [{ action: 'light.turn_on', target: { entity_id: 'light.pasillo' } }],
    },
    habilitada: false,
  };

  function setupForced() {
    const client = makeClient('connected');
    vi.mocked(client.callTool).mockResolvedValue({ content: [{ type: 'text', text: 'hecho' }] });
    const tool = buildMcpTool(
      client,
      { ...sampleTool, name: 'ha_proponer_automatizacion' },
      {
        confirmMutating: true,
        forced: true,
        notice: (input) => forcedNoticeOf('home-assistant')!('ha_proponer_automatizacion', input),
      },
    );
    const reg = new ToolRegistry();
    reg.register(tool);
    const asked: ConfirmRequest[] = [];
    const confirm = vi.fn(async (req: ConfirmRequest): Promise<DestructiveDecision> => {
      asked.push(req);
      return 'approve';
    });
    const grants: ApprovalGrantLookup = {
      enabled: true,
      match: () => ({ id: 'g', expiresAt: 1, minutes: 10 }),
    };
    // Todo lo que rebaja una confirmación, puesto a la vez: allow-all de la
    // política, `confirmDestructive: false` y una concesión que cubriría la pareja.
    const ctx: ToolContext = {
      ...baseCtx,
      destructivePolicy: 'allow',
      allowDestructive: true,
      approvalGrants: grants,
      confirmDestructive: confirm,
    };
    const dispatch = (input: Record<string, unknown>) =>
      new ToolDispatcher(reg).dispatch([{ id: 'c1', name: tool.name, input }], ctx);
    return { client, tool, asked, confirm, dispatch };
  }

  it('sin la opción no hay nada forzado', () => {
    const tool = buildMcpTool(makeClient(), sampleTool, { confirmMutating: true });
    expect(tool.confirmAlways).toBeUndefined();
    expect(tool.describeConfirmation).toBeUndefined();
  });

  it('se pregunta siempre, sin concesión, con los argumentos enteros en YAML', async () => {
    const t = setupForced();
    const [res] = await t.dispatch(proposal);
    expect(res!.result.ok).toBe(true);
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.asked[0]).toMatchObject({ forced: true });
    expect(t.asked[0]).not.toHaveProperty('grantable');
    const text = t.asked[0]!.description;
    expect(text).toContain('filesystem/ha_proponer_automatizacion (confirmación forzada):');
    expect(text).toContain('id: stratum_luz_pasillo');
    expect(text).toContain('habilitada: false');
    expect(text).toContain('config:\n  alias: Luz del pasillo\n  triggers:\n    - trigger: state');
    expect(text).toContain('entity_id: light.pasillo');
    expect(t.client.callTool).toHaveBeenCalledTimes(1);
  });

  it('una automatización que nace activada se destaca antes de los argumentos', async () => {
    const t = setupForced();
    await t.dispatch({ ...proposal, habilitada: true });
    await t.dispatch(proposal);
    const [on, off] = t.asked.map((a) => a.description.split('\n'));
    expect(on![1]).toMatch(/ya ACTIVADA/);
    expect(on!.join('\n')).toContain('habilitada: true');
    expect(off!.join('\n')).not.toMatch(/ACTIVADA/);
  });

  it('denegar no la ejecuta', async () => {
    const t = setupForced();
    t.confirm.mockResolvedValueOnce('deny');
    const [res] = await t.dispatch(proposal);
    expect(res!.result.ok).toBe(false);
    expect(t.client.callTool).not.toHaveBeenCalled();
  });

  it('si los argumentos no caben enteros, se veta sin preguntar', async () => {
    const t = setupForced();
    const long = { ...proposal, config: { ...proposal.config, description: 'x'.repeat(2_000) } };
    expect(describeForcedMcpCall('filesystem/x', long).length).toBeGreaterThan(
      FORCED_DESCRIPTION_MAX,
    );
    const [res] = await t.dispatch(long);
    expect(res!.result.ok).toBe(false);
    if (!res!.result.ok) expect(res!.result.error).toMatch(/too long/);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.client.callTool).not.toHaveBeenCalled();
  });

  it('un secreto en los argumentos se redacta en la confirmación', async () => {
    const t = setupForced();
    await t.dispatch({ ...proposal, password: 'hunter2-muy-secreta' });
    expect(t.asked[0]!.description).not.toContain('hunter2-muy-secreta');
  });
});

describe('ToolDispatcher — describeConfirmation (M27)', () => {
  function dispatchWith(describe: () => string) {
    const run = vi.fn(async (): Promise<ToolResult> => ({ ok: true, output: 'ran' }));
    const reg = new ToolRegistry();
    reg.register({
      name: 'propia',
      description: 'x',
      schema: z.record(z.unknown()),
      destructive: true,
      confirmAlways: () => true,
      describeConfirmation: describe,
      execute: run,
    });
    const confirm = vi.fn(async (): Promise<DestructiveDecision> => 'approve');
    const ctx: ToolContext = { ...baseCtx, confirmDestructive: confirm };
    return {
      run,
      confirm,
      result: new ToolDispatcher(reg).dispatch([{ id: 'c1', name: 'propia', input: {} }], ctx),
    };
  }

  it('un texto que no cabe entero en lo publicado se veta sin preguntar', async () => {
    const t = dispatchWith(() => 'x'.repeat(2_001));
    const [res] = await t.result;
    expect(res!.result.ok).toBe(false);
    if (!res!.result.ok) expect(res!.result.error).toMatch(/too long to be shown in full/);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.run).not.toHaveBeenCalled();
  });

  it('si describeConfirmation lanza, se veta en vez de preguntar con el resumen', async () => {
    const t = dispatchWith(() => {
      throw new Error('boom');
    });
    const [res] = await t.result;
    expect(res!.result.ok).toBe(false);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.run).not.toHaveBeenCalled();
  });
});
