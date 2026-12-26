import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { BOX_EXCHANGE } from './spec.js';

export const DOCUMENT_BATCH_LIMIT = 10;
export const DOCUMENT_LIMIT = 10 * 1024 * 1024;
const headers = new Map([
  ['pdf', '%PDF-'],
  ['png', '\x89PNG\r\n\x1a\n'],
  ['jpg', '\xff\xd8\xff'],
  ['jpeg', '\xff\xd8\xff'],
  ...['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].map((ext) => [ext, 'PK\x03\x04'] as const),
]);

export function validateDocument(ext: string, data: Uint8Array): void {
  const magic = headers.get(ext);
  if (
    !magic ||
    data.length > DOCUMENT_LIMIT ||
    !Buffer.from(data.subarray(0, magic.length)).equals(Buffer.from(magic, 'latin1'))
  )
    throw Error('Invalid document');
}

export function documentFormat(name: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return ext && headers.has(ext) ? ext : undefined;
}

/** Revierte solo las copias con nombre aleatorio de un lote fallido. */
export async function discardDocumentBatch(dir: string, paths: readonly string[]): Promise<void> {
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return;
  await Promise.allSettled(
    paths
      .filter((p) => /^\/exchange\/document-[a-f0-9-]{36}\.[a-z0-9]+$/.test(p))
      .map((p) => unlink(join(dir, basename(p)))),
  );
}

/** El nombre original nunca forma parte de una ruta ni del mensaje al modelo. */
export async function saveDocument(
  dir: string,
  ext: string,
  data: Uint8Array,
  live: () => boolean,
): Promise<string> {
  validateDocument(ext, data);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory() || !live()) throw new Error('Exchange unavailable');
  const name = `document-${randomUUID()}.${ext}`;
  const file = join(dir, name);
  const handle = await open(file, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    if (!live()) throw new Error('Channel closed');
    return `${BOX_EXCHANGE}/${name}`;
  } catch (error) {
    await unlink(file).catch(() => undefined);
    throw error;
  }
}
