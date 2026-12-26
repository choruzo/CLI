import { it, expect, vi, describe, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StratumConfigSchema } from '../config/schema.js';
import { ToolRegistry } from '../tools/registry.js';
import { PluginHost, loadPlugins } from './index.js';
import { prepareReload } from './reload.js';
import { safeContent, interactiveCommand, type CommandDisplay } from './presentation.js';
import { panelLayout } from '../cli/ui/Panels.js';
import type { PluginAPI } from './api.js';
import { pluginDetails } from './report.js';

const add = (host: PluginHost, id: string, setup: (api: PluginAPI) => void) =>
  host.add({ id, apiVersion: 1, setup }, { source: 'flag', entry: id + '.mjs', options: {} });
const signal = () => new AbortController().signal;
afterEach(() => {
  vi.useRealTimers();
});
describe('PL5.1', () => {
  it('sustituye una sola generación y retira herramientas, callbacks y recursos viejos', async () => {
    const host = PluginHost.empty(),
      next = PluginHost.empty(),
      registry = new ToolRegistry();
    const notify = vi.fn(),
      start = vi.fn(),
      end = vi.fn(),
      other = vi.fn();
    const old: PluginAPI[] = [],
      fresh: PluginAPI[] = [];
    await add(host, 'alpha', (a) => {
      old.push(a);
      a.on('session.end', end);
      a.on('tool.before', () => ({ block: true, reason: 'v1' }));
      a.registerTool({
        name: 'one',
        description: 'Antes',
        parameters: { type: 'object' },
        execute: () => '',
      });
      a.registerCommand('leer', { description: 'Leer', handler: () => ({ text: 'v1' }) });
      a.addPromptBlock({ title: 'v1', body: 'viejo' });
    });
    await add(host, 'beta', (a) => {
      a.on('session.end', other);
    });
    host.startSession({ sessionId: 's', cwd: '.', worktree: '.', resumed: false });
    host.onNotice(notify);
    host.registerTools(registry);
    await add(next, 'alpha', (a) => {
      fresh.push(a);
      a.on('session.start', start);
      a.registerTool({
        name: 'two',
        description: 'Después',
        parameters: { type: 'object' },
        execute: () => '',
      });
      a.registerPanel({
        id: 'alpha',
        title: 'Alpha',
        render: () => ({ type: 'text', text: 'Hola' }),
      });
      a.registerCommand('leer', { description: 'Leer', handler: () => ({ text: 'v2' }) });
      a.addPromptBlock({ title: 'v2', body: 'nuevo' });
    });
    expect(registry.get('plugin__alpha__one')).toBeDefined();
    await host.replace(next, registry, 'alpha');
    expect(host.size).toBe(2);
    expect(end).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(host.hasHook('tool.before')).toBe(false);
    old[0]!.notify('antiguo');
    fresh[0]!.notify('nuevo');
    expect(notify.mock.calls).toEqual([['plugin:alpha: nuevo']]);
    expect(registry.get('plugin__alpha__one')).toBeUndefined();
    expect(registry.get('plugin__alpha__two')).toBeDefined();
    expect(await host.runCommand('/leer', '')).toEqual({ text: 'v2' });
    expect(host.promptBlocks()).not.toContain('viejo');
    expect(host.promptBlocks()).toContain('nuevo');
    expect(await host.panels()[0]!.render(signal())).toEqual({ type: 'text', text: 'Hola' });
    expect(pluginDetails(host.report(), 'alpha')).toContain('session.start');
    await host.dispose();
    expect(other).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
  });
  it('rollback ante fallo de setup y exclusión mientras corre un turno', async () => {
    const host = PluginHost.empty(),
      next = PluginHost.empty(),
      registry = new ToolRegistry();
    await add(host, 'alpha', (a) => a.on('event', () => undefined));
    await add(next, 'alpha', () => {
      throw new Error('plugin defectuoso');
    });
    await expect(host.replace(next, registry)).rejects.toThrow('versión anterior');
    expect(pluginDetails(host.report())).toContain('plugin defectuoso');
    host.setRunning(true);
    await expect(host.replace(PluginHost.empty(), registry)).rejects.toThrow('Espera');
    expect(host.hasHook('event')).toBe(true);
    await host.dispose();
  });
  it('un error global simultáneo a la revocación del proyecto solo conserva la parte autorizada', async () => {
    const host = PluginHost.empty(),
      next = PluginHost.empty(),
      registry = new ToolRegistry();
    await add(host, 'alpha', (a) =>
      a.registerCommand('sano', { description: 'D', handler: () => ({ text: 'bien' }) }),
    );
    await host.add(
      {
        id: 'local',
        apiVersion: 1,
        setup: (a) => {
          a.on('event', () => undefined);
        },
      },
      { source: 'project', entry: 'local.mjs', options: {} },
    );
    host.projectFingerprint = 'previa';
    next.noteSkipped({ source: 'flag', id: 'alpha', entry: 'alpha.mjs', reason: 'setup falló' });
    next.noteSkipped({ source: 'project', reason: 'sin autorización' });
    await host.replace(next, registry);
    expect(host.hasHook('event')).toBe(false);
    expect(host.isLoaded('local')).toBe(false);
    expect(await host.runCommand('/sano', '')).toEqual({ text: 'bien' });
    await host.dispose();
  });
  it('no extiende la autorización de un solo uso a bytes nuevos ni conserva la copia al revocar la confianza', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'stratum-pl5-'));
    const opts = {
      cwd,
      pluginsDir: null,
      config: StratumConfigSchema.parse({}),
      trustProject: true,
      trustFile: join(cwd, 'trust.json'),
      globalConfigPath: join(cwd, 'global.json'),
    };
    const dir = join(cwd, '.stratum', 'commands');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'local.md');
    writeFileSync(file, 'VERSIÓN UNO');
    const host = await loadPlugins(opts);
    const registry = new ToolRegistry();
    try {
      expect(await host.runCommand('/local', '')).toMatchObject({
        prompt: expect.stringContaining('UNO'),
      });
      await host.replace((await prepareReload(host, opts)).next, registry);
      expect(host.commands()).toHaveLength(1);
      writeFileSync(file, 'VERSIÓN DOS');
      await host.replace((await prepareReload(host, opts)).next, registry);
      expect(host.commands()).toHaveLength(0);
      expect(pluginDetails(host.report())).toContain('autorización');
      const consent = vi.fn(async () => 'trusted' as const);
      await host.replace((await prepareReload(host, opts, undefined, consent)).next, registry);
      expect(consent).toHaveBeenCalledOnce();
      expect(await host.runCommand('/local', '')).toMatchObject({
        prompt: expect.stringContaining('DOS'),
      });
    } finally {
      await host.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
describe('PL5.2 y PL5.3', () => {
  it('limita altura, ancho, registros y secuencias de terminal', () => {
    expect(panelLayout(90, 40, false, 1)).toBe(0);
    expect(panelLayout(120, 12, false, 1)).toBe(0);
    expect(panelLayout(120, 32, true, 2)).toBe(0);
    expect(panelLayout(120, 32, false, 2)).toBeGreaterThan(0);
    expect(safeContent({ type: 'table', columns: ['x'], rows: [['\x1b[31mrojo', 'y']] })).toEqual({
      type: 'table',
      columns: ['x'],
      rows: [['rojo']],
    });
    expect(safeContent({ type: 'progress', value: Infinity })).toMatchObject({ value: 0 });
    const log = safeContent({
      type: 'log',
      lines: Array.from({ length: 2000 }, (_, i) => String(i)),
    });
    expect(log.type === 'log' && log.lines[0]).toBe('1000');
  });
  it('reserva los ids nativos y conserva la suspensión tras recargar', async () => {
    const host = PluginHost.empty(),
      next = PluginHost.empty(),
      registry = new ToolRegistry();
    for (const h of [host, next])
      await add(h, 'demo', (a) =>
        a.registerPanel({
          id: 'git',
          title: 'Git',
          render: () => {
            throw new Error('sin datos');
          },
        }),
      );
    expect(host.panels()[0]?.id).toBe('demo.git');
    host.setEnabled('demo', false, registry);
    await host.replace(next, registry);
    expect(host.panels()).toEqual([]);
    host.setEnabled('demo', true, registry);
    expect(await host.panels()[0]?.render(signal())).toMatchObject({ text: 'sin datos' });
    await host.dispose();
  });
  it('el tiempo de la persona no agota el presupuesto del comando', async () => {
    vi.useFakeTimers();
    const display: CommandDisplay = {
      ask: async () => new Promise((resolve) => setTimeout(() => resolve('dos'), 6000)),
      progress: vi.fn(),
    };
    const job = interactiveCommand(
      async (ui) => {
        const name = await ui.select({ title: 'Hola', options: ['uno', 'dos'] });
        ui.progress('Listo', 5);
        return name;
      },
      display,
      'demo',
      (v) => v,
      50,
    );
    await vi.advanceTimersByTimeAsync(6000);
    expect(await job).toBe('dos');
    expect(display.progress).toHaveBeenCalledWith('demo', 'Listo', 1);
  });
  it('timeout y cancelación no envían prompts tardíos', async () => {
    vi.useFakeTimers();
    const display: CommandDisplay = { ask: vi.fn(), progress: vi.fn() };
    const ctrl = new AbortController();
    const invoke = () =>
      interactiveCommand(
        () => new Promise(() => undefined),
        display,
        'demo',
        (v) => v,
        25,
        ctrl.signal,
      );
    const timed = expect(invoke()).rejects.toThrow('agotado');
    await vi.advanceTimersByTimeAsync(40);
    await timed;
    const pending = invoke();
    ctrl.abort();
    await expect(pending).rejects.toThrow('cancelado');
  });
});
