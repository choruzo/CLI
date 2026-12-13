import { PassThrough } from 'node:stream';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentConvItem, ConvItem } from './App.js';
import { installSyncOutput } from '../sync-output.js';

// Ink elige la ruta no interactiva al importar el módulo en CI.
vi.hoisted(() => vi.stubEnv('CI', 'false'));
import { render } from 'ink';
import { ConversationView } from './ConversationView.js';
vi.unstubAllEnvs();

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe('chat interactive repaint', () => {
  it('keeps history static during delegation, resize, expansion and completion', async () => {
    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 14, isTTY: true });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode() {},
      ref() {},
      unref() {},
    });
    const writes: string[] = [];
    stdout.on('data', (chunk) => writes.push(chunk.toString()));
    const restore = installSyncOutput(stdout, {});
    const history: ConvItem[] = Array.from({ length: 100 }, (_, i) => ({
      kind: 'user',
      text: 'HISTORY-' + i + '-end',
    }));
    const agent: AgentConvItem = {
      kind: 'agent',
      text: 'line\n'.repeat(100),
      streaming: true,
      thinkingBlocks: ['reasoning '.repeat(60), 'reasoning '.repeat(40)],
      toolCalls: [],
    };
    const children: AgentConvItem['subagents'] = [1, 2, 3].map((n) => ({
      id: 's' + n,
      n,
      status: 'running',
      profile: 'research',
      task: 'investigate '.repeat(12),
      startedAt: Date.now(),
      toolCalls: [],
    }));
    const view = (currentItem: AgentConvItem | null, completedItems = history) =>
      React.createElement(ConversationView, {
        completedItems,
        currentItem,
        thinking: !!currentItem,
        inputValue: '',
        onInputChange() {},
        onInputSubmit() {},
        providerName: 'local',
        model: 'test',
        contextUsed: 300,
        contextMax: 4096,
        expandedBlockIds: new Set(['tool']),
      });
    const instance = render(view(agent), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
    });
    try {
      await settle();
      expect(writes.join('')).toContain('HISTORY-0-end');
      expect(writes.join('')).toContain('local');
      expect(writes.join('')).not.toContain('\x1b[2J');
      writes.length = 0;
      const single = { ...agent, subagents: children.slice(0, 1) };
      instance.rerender(view(single));
      await settle();
      // Cambios explícitos para probar el diff sin depender del instante del spinner.
      for (let i = 0; i < 3; i++) {
        instance.rerender(view({ ...single, text: agent.text + 'MARK-' + i }));
        await settle();
      }
      const last = writes.find((w) => w.includes('MARK-2'));
      expect(last).toBeDefined();
      expect(last).not.toContain('local');
      expect(last).not.toContain('❯❯');
      instance.rerender(view({ ...agent, subagents: children }));
      await settle();
      stdout.rows = 24;
      stdout.emit('resize');
      const expanded: AgentConvItem = {
        ...single,
        toolCalls: [
          {
            id: 'tool',
            name: 'read_file',
            status: 'completed',
            output: 'contents\n'.repeat(20),
          },
        ],
      };
      instance.rerender(view(expanded));
      await settle();
      stdout.rows = 12;
      stdout.emit('resize');
      await settle();
      instance.rerender(
        React.cloneElement(view(expanded), {
          pendingConfirm: { callId: 'confirmation', toolName: 'exec', description: 'CHECK-TARGET' },
        }),
      );
      await settle();
      expect(writes.join('')).toContain('CHECK-TARGET');
      expect(writes.join('')).toContain('Continuar');
      instance.rerender(view(null, [...history, { kind: 'user', text: 'NEW-STATIC' }]));
      await settle();
      const output = writes.join('');
      expect(output).not.toMatch(/\x1b\[[23]J/);
      expect(output).not.toContain('HISTORY-');
      expect(output.split('NEW-STATIC')).toHaveLength(2);
      expect(output).toContain('❯❯');
    } finally {
      instance.unmount();
      instance.cleanup();
      restore();
      stdout.destroy();
      stdin.destroy();
    }
  });
});
