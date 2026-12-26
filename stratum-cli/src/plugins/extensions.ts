import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { SESSION_COMMANDS } from '../cli/ui/session-commands.js';
import { truncateToolOutput } from '../tools/truncate.js';
import { getLogger } from '../logging/index.js';
import { redactText, redactSecrets, type ExtraRedaction } from '../security/redact-output.js';
import { namespacedToolName } from '../tools/mcp/names.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { PluginAPI, PluginCommand, PluginTool, PluginPanel } from './api.js';

type Registrations = Pick<
  PluginAPI,
  'registerTool' | 'registerPanel' | 'registerCommand' | 'addPromptBlock' | 'dataDir'
>;
const builtinNames = new Set(SESSION_COMMANDS.map((c) => c.name.split(' ')[0]));
const BLOCK_LIMIT = 4000;

export function cleanPluginText(
  value: string,
  extras?: readonly ExtraRedaction[],
  limit = 4000,
): string {
  const clean = redactSecrets(
    stripVTControlCharacters(value).replace(/[\p{Cc}]/gu, (c) =>
      c === '\n' || c === '\t' ? c : '',
    ),
    extras,
  ).text;
  return clean.length <= limit ? clean : clean.slice(0, limit - 1) + '…';
}

/** Se publica de una sola vez cuando setup termina con éxito. */
export class Contributions {
  readonly tools = new Map<string, PluginTool>();
  readonly panels = new Map<string, PluginPanel>();
  readonly commands = new Map<string, PluginCommand>();
  block = '';
  private sealed = false;
  constructor(
    readonly id: string,
    private clean: (value: string, limit?: number) => string,
    private warn: (message: string) => void,
  ) {}
  seal(): void {
    this.sealed = true;
  }

  get api(): Registrations {
    const { id, tools, commands, clean, warn } = this;
    return {
      get dataDir() {
        const path = join(homedir(), '.stratum', 'plugin-data', id);
        mkdirSync(path, { recursive: true, mode: 0o700 });
        return path;
      },
      registerPanel: (panel) => {
        if (this.sealed) return;
        if (
          !panel ||
          typeof panel.id !== 'string' ||
          !/^[a-z][a-z0-9-]{0,40}$/.test(panel.id) ||
          typeof panel.title !== 'string' ||
          !panel.title.trim() ||
          typeof panel.render !== 'function' ||
          (panel.refreshInterval !== undefined && !Number.isFinite(panel.refreshInterval))
        )
          throw new Error('Definición de panel inválida');
        if (this.panels.has(panel.id)) return warn('Panel duplicado: ' + panel.id);
        this.panels.set(panel.id, {
          id: panel.id,
          title: clean(panel.title, 70).replace(/\s+/g, ' '),
          refreshInterval: Math.max(1000, Math.min(3600000, panel.refreshInterval ?? 5000)),
          render: panel.render,
        });
      },
      registerTool: (tool) => {
        if (this.sealed) return;
        if (
          !tool ||
          typeof tool.name !== 'string' ||
          !tool.name.trim() ||
          typeof tool.description !== 'string' ||
          typeof tool.execute !== 'function' ||
          tool.parameters?.type !== 'object' ||
          (tool.timeout !== undefined &&
            (!Number.isSafeInteger(tool.timeout) ||
              tool.timeout <= 0 ||
              tool.timeout > 2147483647)) ||
          (tool.destructive !== undefined && typeof tool.destructive !== 'boolean')
        )
          throw new Error('Definición de herramienta inválida');
        const name = namespacedToolName('plugin', id, tool.name);
        if (tools.has(name)) return warn('Herramienta duplicada: ' + name);
        const parameters = JSON.stringify(tool.parameters, (_, v: unknown) =>
          typeof v === 'string' ? clean(v) : v,
        );
        if (parameters.length > 64000) throw new Error('Esquema de herramienta demasiado largo');
        tools.set(name, {
          ...tool,
          execute: tool.execute,
          description: clean(tool.description),
          parameters: JSON.parse(parameters),
        });
      },
      registerCommand: (name, command) => {
        if (this.sealed) return;
        if (
          typeof name !== 'string' ||
          !/^[a-zA-Z][\w-]{0,62}$/.test(name) ||
          typeof command?.handler !== 'function' ||
          typeof command.description !== 'string'
        )
          throw new Error('Definición de comando inválida');
        const slash = '/' + name;
        if (builtinNames.has(slash) || commands.has(slash))
          return warn('Comando reservado o duplicado: ' + slash);
        commands.set(slash, {
          description: clean(command.description, 240).replace(/\s+/g, ' '),
          handler: command.handler,
        });
      },
      addPromptBlock: ({ title, body }) => {
        if (this.sealed) return;
        const next =
          this.block +
          (this.block ? '\n\n' : '') +
          '# Plugin: ' +
          id +
          ' — ' +
          clean(title, 160).replace(/\s+/g, ' ') +
          '\n' +
          clean(body, BLOCK_LIMIT);
        if (next.length > BLOCK_LIMIT && this.block.length < BLOCK_LIMIT)
          warn('Bloques de prompt recortados a 4000 caracteres');
        this.block = next.slice(0, BLOCK_LIMIT);
      },
    };
  }

  private installed = new Map<string, NonNullable<ReturnType<ToolRegistry['get']>>>();
  uninstall(registry: ToolRegistry) {
    for (const [name, tool] of this.installed)
      if (registry.get(name) === tool) registry.unregister(name, true);
    this.installed.clear();
  }

  install(registry: ToolRegistry): void {
    for (const [name, tool] of this.tools) {
      if (registry.get(name)) {
        this.warn('Herramienta ya registrada: ' + name);
        continue;
      }
      const log = getLogger('plugin.' + this.id);
      registry.register({
        name,
        description: tool.description,
        rawParameters: tool.parameters,
        schema: z.record(z.unknown()),
        destructive: tool.destructive,
        timeout: tool.timeout,
        serialized: tool.serialized,
        async execute(input, ctx) {
          try {
            const output = await tool.execute(structuredClone(input as Record<string, unknown>), {
              signal: ctx.signal,
              cwd: ctx.cwd,
              sessionId: ctx.sessionId,
              log,
            });
            if (typeof output !== 'string') throw new Error('La herramienta debe devolver texto');
            return { ok: true, output };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(truncateToolOutput(redactText(message, ctx.config)));
          }
        },
      });
      this.installed.set(name, registry.get(name)!);
    }
  }
}
