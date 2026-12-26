import { createHash } from 'node:crypto';
import { z } from 'zod';
import { createGoogleAuth, type GoogleAuthOptions } from '../google/auth.js';
import { accessCheckTool } from '../lib/access.js';
import { ToolUserError, type ConnectorTool, type ToolOutput } from '../lib/mcp-stdio.js';
import { driveSources, SOURCE_PATTERN } from './sources.js';

const MAX_BYTES = 10 * 1024 * 1024;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const formats = new Map([
  ['application/pdf', 'pdf'],
  [XLSX, 'xlsx'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
  ['application/vnd.oasis.opendocument.text', 'odt'],
  ['application/vnd.oasis.opendocument.spreadsheet', 'ods'],
  ['application/vnd.oasis.opendocument.presentation', 'odp'],
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
]);
const exportsByType = new Map([
  ['application/vnd.google-apps.document', 'application/pdf'],
  ['application/vnd.google-apps.presentation', 'application/pdf'],
  ['application/vnd.google-apps.spreadsheet', XLSX],
]);
const metadata = z.object({
  version: z.string().regex(/^\d{1,24}$/),
  mimeType: z.string(),
  trashed: z.literal(false),
  capabilities: z.object({ canDownload: z.literal(true) }),
});
const query = z.object({ fuente: z.string().regex(SOURCE_PATTERN) }).strict();
const download = query.extend({
  revision: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .optional(),
});
const sourceArg = {
  type: 'string',
  pattern: SOURCE_PATTERN.source,
  description: 'Alias de drive_fuentes',
};
const denied = () =>
  new ToolUserError(
    'Drive no permite leer esta fuente. Comprueba los permisos y la autorización.',
    'auth',
  );
const stale = () =>
  new ToolUserError(
    'La revisión ha cambiado. Descarta este informe y vuelve a comprobar la fuente.',
  );

async function limited(res: Response, max: number): Promise<Buffer> {
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > max) {
    await res.body?.cancel().catch(() => {});
    if ([401, 403, 404].includes(res.status)) throw denied();
    throw new ToolUserError(
      res.ok ? 'Respuesta demasiado grande o vacía.' : 'Drive no devolvió el archivo.',
    );
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > max) throw new ToolUserError('La respuesta de Drive supera el tamaño permitido.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createDriveTools(
  opts: GoogleAuthOptions & { sources: string },
): ConnectorTool<string | ToolOutput>[] {
  const sources = driveSources(opts.sources);
  async function authorize(signal?: AbortSignal) {
    // Ningún token en caché entre comprobaciones ni descargas.
    const auth = createGoogleAuth(opts);
    if (!auth || !sources)
      throw new ToolUserError('Ejecuta stratum connectors setup drive.', 'auth');
    try {
      return await auth.accessToken(signal);
    } catch (err) {
      if (err instanceof ToolUserError && err.kind === 'auth') throw denied();
      throw new ToolUserError('No se pudo renovar el acceso a Drive.', 'unreachable');
    }
  }
  const access = accessCheckTool(
    'drive_acceso',
    'Comprueba la autorización OAuth de Drive.',
    async (signal) => {
      await authorize(signal);
    },
  );
  async function read(args: unknown, copy: boolean, signal?: AbortSignal): Promise<ToolOutput> {
    const parsed = (copy ? download : query).safeParse(args);
    if (!parsed.success) throw new ToolUserError('Alias o revisión no válidos.');
    const { fuente } = parsed.data;
    const id = sources?.get(fuente);
    if (!id) throw new ToolUserError('Fuente no autorizada. Consulta drive_fuentes.');
    const token = await authorize(signal);
    const base = 'https://www.googleapis.com/drive/v3/files/' + id;
    const get = async (suffix: string, max: number) => {
      try {
        const deadline = AbortSignal.timeout(20000);
        const res = await opts.fetch(base + suffix, {
          redirect: 'error',
          headers: { Authorization: 'Bearer ' + token },
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        return await limited(res, max);
      } catch (err) {
        if (err instanceof ToolUserError) throw err;
        throw new ToolUserError('No se pudo consultar Drive.', 'unreachable');
      }
    };
    async function inspect() {
      const body = await get(
        '?supportsAllDrives=true&fields=version,mimeType,trashed,capabilities(canDownload)',
        16384,
      );
      let value: unknown;
      try {
        value = JSON.parse(body.toString('utf8'));
      } catch {
        throw new ToolUserError('Metadatos de Drive inválidos.');
      }
      const meta = metadata.safeParse(value);
      if (!meta.success) throw denied();
      const { version, mimeType } = meta.data;
      const exportType = exportsByType.get(mimeType);
      const ext = formats.get(exportType ?? mimeType);
      if (!ext) throw new ToolUserError('Formato de Drive no admitido.');
      // Un alias reasignado no hereda la revisión del archivo anterior.
      const revision = createHash('sha256')
        .update(id + ':' + version)
        .digest('hex')
        .slice(0, 24);
      return { revision, ext, exportType };
    }
    const { revision, ext, exportType } = await inspect();
    const text = 'Drive · ' + fuente + ' · revisión ' + revision;
    if (!copy) return { text, structured: { estado: revision, valor: null, detalle: text } };
    if (
      'revision' in parsed.data &&
      parsed.data.revision !== undefined &&
      parsed.data.revision !== revision
    )
      throw stale();
    const data = await get(
      exportType
        ? '/export?mimeType=' + encodeURIComponent(exportType)
        : '?alt=media&supportsAllDrives=true',
      MAX_BYTES,
    );
    const after = await inspect();
    if (after.revision !== revision || after.ext !== ext) throw stale();
    return { text, structured: { fuente, revision, ext, base64: data.toString('base64') } };
  }
  return [
    access,
    {
      name: 'drive_fuentes',
      description: 'Lista los alias autorizados de Google Drive.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async handler() {
        if (!sources) throw denied();
        return [...sources.keys()].join(', ');
      },
    },
    {
      name: 'drive_revision',
      description: 'Revisión de una fuente de Drive. En vigilantes usa la condición de cambio.',
      inputSchema: {
        type: 'object',
        properties: { fuente: sourceArg },
        required: ['fuente'],
        additionalProperties: false,
      },
      ...(access.outputSchema ? { outputSchema: access.outputSchema } : {}),
      handler: (args, signal) => read(args, false, signal),
    },
    {
      name: 'drive_importar',
      description:
        'Trae una copia de Drive a /exchange para stratum-read. En una rutina pasa la revisión del aviso. Si falla, detén el informe y no uses copias antiguas.',
      inputSchema: {
        type: 'object',
        properties: { fuente: sourceArg, revision: { type: 'string', pattern: '^[a-f0-9]{24}$' } },
        required: ['fuente'],
        additionalProperties: false,
      },
      handler: (args, signal) => read(args, true, signal),
    },
  ];
}
