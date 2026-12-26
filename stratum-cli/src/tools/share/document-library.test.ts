import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolContext, ToolDefinition } from '../../agent/types.js';
import { createDocumentLibrary } from './document-library.js';
import { callEffects } from '../environments.js';

describe('M26.4 · copias privadas y versiones', () => {
  let home: string, exchange: string, list: ToolDefinition, change: ToolDefinition;
  const ctx = { signal: new AbortController().signal } as ToolContext;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'stratum-library-'));
    exchange = join(home, 'exchange');
    mkdirSync(exchange);
    const tools = createDocumentLibrary(home);
    list = tools[0]!;
    change = tools[1]!;
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('guarda dos revisiones, restaura sin sobrescribir y elimina exactamente una copia', async () => {
    const src = join(exchange, 'a.pdf');
    for (const text of ['%PDF-one', '%PDF-two']) {
      writeFileSync(src, text);
      expect(
        await change.execute(
          { action: 'save', location: 'exchange', id: 'a.pdf', series: 'invoice' },
          ctx,
        ),
      ).toMatchObject({ ok: true });
    }
    const versions = async () => {
      const res = await list.execute({ location: 'versions', series: 'invoice' }, ctx);
      if (!res.ok) throw Error(res.error);
      expect(res.output).not.toContain('%PDF-');
      return JSON.parse(res.output).items as { id: string }[];
    };
    const items = await versions();
    expect(items).toHaveLength(2);
    const id = items.find(
      (i) => readFileSync(join(home, 'document-versions', i.id), 'utf8') === '%PDF-one',
    )!.id;
    const restored = await change.execute({ action: 'restore', location: 'versions', id }, ctx);
    if (!restored.ok) throw Error(restored.error);
    const file = restored.output.split('/exchange/')[1]!;
    expect(readFileSync(join(exchange, file), 'utf8')).toBe('%PDF-one');
    expect((await change.execute({ action: 'delete', location: 'versions', id }, ctx)).ok).toBe(
      true,
    );
    expect(await versions()).toHaveLength(1);
    expect(
      (await change.execute({ action: 'delete', location: 'exchange', id: file }, ctx)).ok,
    ).toBe(true);
    expect(existsSync(join(exchange, file))).toBe(false);
    expect(readFileSync(src, 'utf8')).toBe('%PDF-two');
  });
  it('no borra ficheros arbitrarios ni atraviesa carpetas enlazadas', async () => {
    expect(callEffects(list.name, {}).mutating).toBe(false);
    expect(callEffects(change.name, {}).mutating).toBe(true);
    for (const id of [
      '../other.pdf',
      'doc.pdf',
      '/exchange/test.pdf',
      'document-1.pdf',
      'a'.repeat(32) + '.pdf',
    ]) {
      expect(change.schema.safeParse({ action: 'delete', location: 'exchange', id }).success).toBe(
        false,
      );
    }
    const id = 'a'.repeat(32) + '.pdf';
    const outside = join(home, 'other');
    mkdirSync(outside);
    writeFileSync(join(outside, id), '%PDF-private');
    symlinkSync(outside, join(home, 'documents'), 'junction');
    expect((await change.execute({ action: 'delete', location: 'deliveries', id }, ctx)).ok).toBe(
      false,
    );
    expect(existsSync(join(outside, id))).toBe(true);
  });
});
