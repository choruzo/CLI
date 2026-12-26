import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolContext } from '../../agent/types.js';
import { DOCUMENT_LIMIT } from '../../box/documents.js';
import { createSendDocumentTool, readSharedDocument } from './send-document.js';

describe('M26.2 · archivos de salida', () => {
  let dir: string;
  let exchange: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stratum-document-'));
    exchange = join(dir, 'exchange');
    mkdirSync(exchange);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('solo acepta nombres planos dentro del intercambio', () => {
    const tool = createSendDocumentTool(dir);
    for (const path of [
      '/exchange/../datos.pdf',
      '/etc/passwd',
      '/exchange/a.pdf.exe',
      '/exchange/a/b.xlsx',
      '/exchange/\\evil.pdf',
      '/exchange/a.docm',
      '/exchange/x.pdf:stream',
    ]) {
      expect(tool.schema.safeParse({ path }).success).toBe(false);
    }
    expect(readSharedDocument(exchange, '../secret.pdf')).toBeNull();
  });

  it('rechaza archivos grandes, enlaces físicos, cabeceras falsas y cancelación', async () => {
    const tool = createSendDocumentTool(dir);
    const signal = new AbortController();
    const ctx = { signal: signal.signal } as ToolContext;
    const run = () => tool.execute({ path: '/exchange/output.pdf' }, ctx);
    const path = join(exchange, 'output.pdf');
    writeFileSync(path, 'plain text');
    expect((await run()).ok).toBe(false);
    writeFileSync(path, '%PDF-sample');
    truncateSync(path, DOCUMENT_LIMIT + 1);
    expect((await run()).ok).toBe(false);
    writeFileSync(path, '%PDF-sample');
    const alias = join(dir, 'alias.pdf');
    linkSync(path, alias);
    expect((await run()).ok).toBe(false);
    rmSync(alias);
    signal.abort();
    expect((await run()).ok).toBe(false);
    expect(existsSync(join(dir, 'documents', 'output.pdf'))).toBe(false);
  });
});
