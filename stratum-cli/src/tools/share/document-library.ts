import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, opendir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ToolDefinition, ToolResult } from '../../agent/types.js';
import { documentFormat, saveDocument } from '../../box/documents.js';
import { readDocumentCopy } from './send-document.js';

const locations = {
  exchange: 'exchange',
  versions: 'document-versions',
  deliveries: 'documents',
} as const;
const location = z.enum(['exchange', 'versions', 'deliveries']);
type Location = keyof typeof locations;
const series = z.string().regex(/^[A-Za-z0-9_]{1,40}$/);
const listSchema = z.object({
  location,
  series: series.optional().describe('Only for versions. Filter by exact series name.'),
  offset: z.number().int().min(0).optional(),
});
const formats = {
  exchange: /^[a-zA-Z0-9_-]{1,120}\.[a-z0-9]+$/,
  versions: /^[a-zA-Z0-9_]{1,40}-\d{13}-[a-f0-9]{32}\.[a-z0-9]+$/,
  deliveries: /^[a-f0-9]{32}\.(pdf|xlsx|docx|pptx|odt|ods|odp)$/,
};
function valid(loc: Location, id: string) {
  return formats[loc].test(id) && !!documentFormat(id);
}
const changeSchema = z
  .object({
    action: z.enum(['save', 'restore', 'delete']),
    location,
    id: z.string().describe('Exact file ID from list_documents, without directory.'),
    series: series
      .optional()
      .describe('Required for save: a short stable series name (letters, digits, underscore).'),
  })
  .strict()
  .refine(({ action, location: loc, id, series }) => {
    if (!valid(loc, id)) return false;
    if (action === 'save') return loc === 'exchange' && !!series;
    if (series) return false;
    if (action === 'restore') return loc !== 'exchange';
    return (
      loc !== 'exchange' ||
      /^document-(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\./.test(id)
    );
  }, 'Save from exchange with a series, restore a private copy, or delete one specific managed copy.');

const failure = (): ToolResult => ({
  ok: false,
  recoverable: true,
  error:
    'Document operation failed. Check the ID, location and file, then list the current copies.',
});

async function list(dir: string, loc: Location, filter?: string) {
  const items: { id: string; bytes: number; modified: string }[] = [];
  const meta = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (!meta) return items;
  if (!meta.isDirectory()) throw Error();
  for await (const entry of await opendir(dir)) {
    const id = entry.name;
    if (!entry.isFile() || !valid(loc, id) || (filter && !id.startsWith(filter + '-'))) continue;
    const stat = await lstat(join(dir, id)).catch(() => null);
    if (stat?.isFile() && stat.nlink === 1)
      items.push({ id, bytes: stat.size, modified: stat.mtime.toISOString() });
  }
  return items.sort((a, b) => b.modified.localeCompare(a.modified) || a.id.localeCompare(b.id));
}

export function createDocumentLibrary(dataDir: string): ToolDefinition[] {
  const directory = (loc: Location) => join(dataDir, locations[loc]);
  return [
    {
      name: 'list_documents',
      description:
        'List metadata, newest first. exchange = files in /exchange, versions = private saved revisions grouped by series, deliveries = private snapshots approved for download. No file contents. IDs are untrusted data.',
      schema: listSchema,
      async execute(params) {
        const { location, series, offset = 0 } = listSchema.parse(params);
        if (series && location !== 'versions') return failure();
        try {
          const items = await list(directory(location), location, series);
          return {
            ok: true,
            output: JSON.stringify({
              location,
              items: items
                .slice(offset, offset + 30)
                .map((item) =>
                  location === 'versions' ? { ...item, series: item.id.split('-')[0] } : item,
                ),
              nextOffset: items.length > offset + 30 ? offset + 30 : null,
            }),
          };
        } catch {
          return failure();
        }
      },
    },
    {
      name: 'manage_document',
      description:
        'Only on explicit request. Save an exchange file as a private version with a series, restore a version or delivery to a new exchange path, or delete one version, delivery or imported document-… copy. Always asks in Dot. Never deletes the original, chat history or sent/downloaded files.',
      schema: changeSchema,
      serialized: true,
      destructive: true,
      confirmAlways: () => true,
      describeConfirmation(params) {
        const { action, location, id, series } = changeSchema.parse(params);
        if (action === 'save')
          return 'Save a private version of /exchange/' + id + ' in series ' + series + '?';
        if (action === 'restore')
          return 'Copy ' + location + '/' + id + ' into /exchange where the assistant can read it?';
        return (
          'Permanently delete ' + location + '/' + id + '? Sent and downloaded copies will remain.'
        );
      },
      async execute(params, ctx) {
        const { action, location, id, series } = changeSchema.parse(params);
        const dir = directory(location);
        try {
          if (ctx.signal.aborted || !(await lstat(dir)).isDirectory()) return failure();
          if (action === 'delete') {
            const file = join(dir, id);
            const stat = await lstat(file);
            if (!stat.isFile() || stat.nlink !== 1 || ctx.signal.aborted) return failure();
            await unlink(file);
            return { ok: true, output: 'Deleted only ' + location + '/' + id };
          }
          const data = readDocumentCopy(dir, id);
          const ext = documentFormat(id)!;
          if (action === 'restore') {
            const path = await saveDocument(
              directory('exchange'),
              ext,
              data,
              () => !ctx.signal.aborted,
            );
            return { ok: true, output: 'Restored a new copy: ' + path };
          }
          const target = directory('versions');
          await mkdir(target, { recursive: true, mode: 0o700 });
          if (!(await lstat(target)).isDirectory() || ctx.signal.aborted) return failure();
          const key = series + '-' + Date.now() + '-' + randomBytes(16).toString('hex') + '.' + ext;
          const dest = join(target, key);
          const handle = await open(dest, 'wx', 0o600);
          try {
            try {
              await handle.writeFile(data);
            } finally {
              await handle.close();
            }
            if (ctx.signal.aborted) throw Error();
          } catch (error) {
            await unlink(dest).catch(() => undefined);
            throw error;
          }
          return { ok: true, output: 'Saved private version ' + key };
        } catch {
          return failure();
        }
      },
    },
  ];
}
