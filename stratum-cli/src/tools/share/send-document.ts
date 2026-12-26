import { randomBytes } from 'node:crypto';
import { constants, lstatSync, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ToolDefinition } from '../../agent/types.js';
import { DOCUMENT_LIMIT, validateDocument } from '../../box/documents.js';

export const SEND_DOCUMENT_TOOL = 'send_document';
const schema = z.object({
  path: z.string().regex(/^\/exchange\/[A-Za-z0-9_-]{1,80}\.(pdf|xlsx|docx|pptx|odt|ods|odp)$/),
});
const mime: Record<string, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
};

// Solo ficheros planos. Comprobar el descriptor antes de leer evita seguir un
// enlace sustituido entre lstat y open. No esperar en un FIFO ni leer sin límite.
export function readDocumentCopy(dir: string, name: string) {
  if (!/^[a-zA-Z0-9_-]+\.[a-z0-9]+$/.test(name)) throw Error();
  const path = join(dir, name);
  if (!lstatSync(dir).isDirectory()) throw Error();
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1) throw Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.ino !== before.ino ||
      stat.dev !== before.dev ||
      stat.nlink !== 1 ||
      stat.size > DOCUMENT_LIMIT
    )
      throw Error();
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = readSync(fd, data, offset, stat.size - offset, null);
      if (!n) throw Error();
      offset += n;
    }
    validateDocument(name.split('.')[1]!, data);
    if (fstatSync(fd).size !== stat.size) throw Error();
    return data;
  } finally {
    closeSync(fd);
  }
}

export function readSharedDocument(exchangeDir: string, id: string) {
  if (!/^[a-f0-9]{32}\.(pdf|xlsx|docx|pptx|odt|ods|odp)$/.test(id)) return null;
  try {
    return {
      data: readDocumentCopy(join(exchangeDir, '..', 'documents'), id),
      mime: mime[id.slice(33)]!,
      name: 'Stratum-' + id.slice(0, 8) + id.slice(32),
    };
  } catch {
    return null;
  }
}

export function createSendDocumentTool(dataDir: string): ToolDefinition {
  return {
    name: SEND_DOCUMENT_TOOL,
    description:
      'Offer a finished file for download in Dot and send it to the paired Telegram chats after confirmation. Use only at the user’s request. One PDF, XLSX, DOCX, PPTX, ODT, ODS or ODP up to 10 MiB. Use a simple /exchange/name.ext path (letters, digits, hyphens, underscores).',
    schema,
    serialized: true,
    destructive: true,
    confirmAlways: () => true,
    describeConfirmation: (params) =>
      'Share ' +
      schema.parse(params).path +
      ' with Dot and all paired Telegram chats? The full file is sent without redaction.',
    async execute(params, ctx) {
      const { path } = schema.parse(params);
      const name = path.slice('/exchange/'.length);
      const dir = join(dataDir, 'documents');
      const document = randomBytes(16).toString('hex') + name.slice(name.lastIndexOf('.'));
      try {
        const data = readDocumentCopy(join(dataDir, 'exchange'), name);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (!lstatSync(dir).isDirectory() || ctx.signal.aborted) throw Error();
        const dest = join(dir, document);
        await writeFile(dest, data, { flag: 'wx', mode: 0o600 });
        if (ctx.signal.aborted) {
          await unlink(dest);
          throw Error();
        }
        return {
          ok: true,
          document,
          output: 'Available for download in Dot. Telegram delivery depends on the paired channel.',
        };
      } catch {
        return {
          ok: false,
          recoverable: true,
          error: 'Cannot share document. Check the file format, path, and 10 MiB limit.',
        };
      }
    },
  };
}
