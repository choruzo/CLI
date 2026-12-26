import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PluginHost } from './host.js';
import type { PluginAPI, PluginTool } from './api.js';
import { ToolDispatcher, ToolRegistry } from '../tools/registry.js';
import { StratumConfigSchema } from '../config/schema.js';
import { namespacedToolName } from '../tools/mcp/names.js';
import { helpText } from '../cli/ui/session-commands.js';

const secret = 'sk-proj-abc123def456ghi789jkl012';
const config = StratumConfigSchema.parse({});
const ctx = { cwd: process.cwd(), config, signal: new AbortController().signal, sessionId: 'test' };
const tool: PluginTool = {
  name: 'issue',
  description: 'Buscar',
  parameters: { type: 'object', properties: { key: { type: 'string' } } },
  execute: () => 'ok',
};
const host = () =>
  new PluginHost(
    { setupTimeoutMs: 200, hookTimeoutMs: 100, batchTimeoutMs: 500 },
    {
      cwd: ctx.cwd,
      worktree: ctx.cwd,
      version: 'test',
      redactions: [{ value: 'EXTRA_PATTERN', reason: 'local' }],
    },
  );
const load = (plugins: PluginHost, setup: (api: PluginAPI) => void, id = 'demo') =>
  plugins.add({ id, apiVersion: 1, setup }, { source: 'flag', entry: 'example.mjs', options: {} });
const call = { name: 'plugin__demo__issue', input: { key: 'ABC-1' }, id: 'test' };
describe('PL2', () => {
  it('desactivar solo afecta a esta sesión, sin ejecutar setup dos veces ni omitir el cierre', async () => {
    const p = host();
    let starts = 0,
      ends = 0;
    await load(p, (api) => {
      starts++;
      api.on('session.end', () => {
        ends++;
      });
      api.on('tool.before', () => undefined);
      api.registerTool(tool);
      api.addPromptBlock({ title: 'T', body: 'PROMPT' });
      api.registerCommand('demo', { description: 'D', handler: () => ({ text: 'ok' }) });
    });
    const registry = new ToolRegistry();
    p.registerTools(registry);
    for (const enabled of [false, true]) {
      p.setEnabled('demo', enabled, registry);
      expect(!!registry.get(call.name)).toBe(enabled);
      expect(p.hasHook('tool.before')).toBe(enabled);
      expect(p.promptBlocks().includes('PROMPT')).toBe(enabled);
      expect(await p.runCommand('/demo', '')).toEqual(enabled ? { text: 'ok' } : undefined);
      expect(p.commands()).toHaveLength(enabled ? 1 : 0);
    }
    p.setEnabled('demo', false, registry);
    await p.dispose();
    expect([starts, ends]).toEqual([1, 1]);
  });

  it('un registro fallido o tardío no deja contribuciones', async () => {
    const p = host();
    let api!: PluginAPI;
    expect(
      await load(p, (a) => {
        api = a;
        a.registerTool(tool);
        a.addPromptBlock({ title: 'T', body: 'B' });
        throw new Error('x');
      }),
    ).toBe(false);
    api.registerCommand('nuevo', { description: 'D', handler: () => {} });
    const registry = new ToolRegistry();
    p.registerTools(registry);
    expect(registry.list()).toHaveLength(0);
    expect(p.commands()).toEqual([]);
    expect(p.promptBlocks()).toBe('');
  });
  it('JSON Schema, barreras, confirmación y un contexto sin credenciales', async () => {
    const p = host();
    const execute = vi.fn<PluginTool['execute']>(() => secret + ' ' + 'x'.repeat(60000) + ' fin');
    await load(p, (a) => a.registerTool({ ...tool, destructive: true, execute }));
    const r = new ToolRegistry();
    p.registerTools(r);
    expect(r.toToolSchemas()[0]?.function.parameters).toEqual(tool.parameters);
    expect(r.toToolSchemas('plan')).toEqual([]);
    expect(r.toToolSchemas('normal', { hiddenTools: ['plugin__*'] })).toEqual([]);
    const dispatcher = new ToolDispatcher(r);
    const confirm = vi.fn(async () => 'approve' as const);
    const common = { ...ctx, plugins: p, confirmDestructive: confirm };
    const [ro] = await dispatcher.dispatch([call], { ...common, readOnly: true });
    expect(ro?.result).toMatchObject({ ok: false, blocked: 'read-only' });
    expect(confirm).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    const [ok] = await dispatcher.dispatch([call], common);
    expect(confirm).toHaveBeenCalledOnce();
    expect(Object.keys(execute.mock.calls[0]![1]).sort()).toEqual([
      'cwd',
      'log',
      'sessionId',
      'signal',
    ]);
    expect(ok?.result.ok).toBe(true);
    if (ok?.result.ok) {
      expect(ok.result.output).not.toContain(secret);
      expect(ok.result.output.length).toBeLessThan(31000);
      expect(ok.result.output).toContain('fin');
    }
  });
  it('no sustituye comandos nativos, comandos de otros plugins ni tools existentes', async () => {
    const p = host();
    const cmd = { description: 'Prueba', handler: () => ({ text: 'primero' }) };
    await load(p, (a) => {
      a.registerTool(tool);
      a.registerCommand('model', cmd);
      a.registerCommand('prueba', cmd);
    });
    await load(
      p,
      (a) => a.registerCommand('prueba', { ...cmd, handler: () => ({ text: 'segundo' }) }),
      'otro',
    );
    expect(p.commands().map((c) => c.name)).toEqual(['/prueba']);
    expect(helpText(100, p.commands())).toContain('(plugin demo)');
    expect(await p.runCommand('/prueba', '')).toEqual({ text: 'primero' });
    const registry = new ToolRegistry();
    registry.register({
      name: call.name,
      description: 'original',
      schema: z.object({}),
      execute: async () => ({ ok: true, output: 'original' }),
    });
    p.registerTools(registry);
    expect(registry.get(call.name)?.description).toBe('original');
    expect(p.takeNotices().length).toBe(3);
    const long = 'example.'.repeat(15);
    expect(namespacedToolName('plugin', 'demo', long)).toHaveLength(64);
    expect(namespacedToolName('plugin', 'demo', long)).not.toBe(
      namespacedToolName('plugin', 'demo', long + '2'),
    );
  });
  it('redacta antes de truncar los comandos, los avisos, el prompt y la compresión', async () => {
    const p = host();
    await load(p, (a) => {
      a.registerCommand('consulta', {
        description: secret,
        handler: (args) => ({ prompt: args + ' EXTRA_PATTERN' }),
      });
      a.registerCommand('ver', { description: 'Ver', handler: () => ({ text: secret }) });
      a.addPromptBlock({ title: secret, body: 'EXTRA_PATTERN ' + 'a'.repeat(8000) });
      a.addPromptBlock({ title: 'más', body: 'b'.repeat(4000) });
      a.on('compaction.context', () => [secret, 'EXTRA_PATTERN', 'b'.repeat(8000)]);
      a.notify('EXTRA_PATTERN ' + secret);
    });
    const result = await p.runCommand('/consulta', 'hola');
    expect(result).toMatchObject({ prompt: expect.stringContaining('hola') });
    const hints = await p.compactionContext();
    expect(hints.length).toBeLessThanOrEqual(4000);
    expect(p.promptBlocks()).toHaveLength(4000);
    expect(p.promptBlocks()).toContain('# Plugin: demo');
    const outputs = JSON.stringify([
      p.takeNotices(),
      p.commands(),
      p.promptBlocks(),
      hints,
      result,
      await p.runCommand('/ver', ''),
    ]);
    expect(outputs).not.toContain(secret);
    expect(outputs).not.toContain('EXTRA_PATTERN');
  });
  it('un comando cancelado descarta la respuesta', async () => {
    const p = host();
    await load(p, (a) =>
      a.registerCommand('slow', { description: 'slow', handler: () => new Promise(() => {}) }),
    );
    const abort = new AbortController();
    const running = p.runCommand('/slow', '', abort.signal);
    abort.abort();
    expect(await running).toBeUndefined();
  });
});
