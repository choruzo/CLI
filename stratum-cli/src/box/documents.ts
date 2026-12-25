import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { BOX_EXCHANGE } from './spec.js';

export const DOCUMENT_LIMIT = 10 * 1024 * 1024;
const formats = new Set(['pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp']);

export function documentFormat(name: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return ext && formats.has(ext) ? ext : undefined;
}

/** El nombre original nunca forma parte de una ruta ni del mensaje al modelo. */
export async function saveDocument(
  dir: string,
  ext: string,
  data: Uint8Array,
  live: () => boolean,
): Promise<string> {
  const magic = ext === 'pdf' ? '%PDF-' : 'PK\x03\x04';
  if (
    !formats.has(ext) ||
    data.length > DOCUMENT_LIMIT ||
    !Buffer.from(data.subarray(0, magic.length)).equals(Buffer.from(magic))
  ) {
    throw new Error('Invalid document');
  }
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
