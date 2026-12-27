import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDriveTools } from '../connector-servers/drive/tools.js';
import { driveSources } from '../connector-servers/drive/sources.js';
import { createMcpServer } from '../connector-servers/lib/mcp-stdio.js';
import { resolveActiveConnectors, bundledCatalog } from './active.js';
import { BoxConfigSchema } from '../config/schema.js';
import { connectorsFile, enableConnector, disableConnector } from './store.js';
import { setConnectorSecrets, clearConnectorSecrets } from './secrets.js';
import { connectorProbe } from '../watches/probe.js';
import type { McpCallResult } from '../tools/mcp/client.js';
import { parseCheckResult } from './checks.js';

const manifest = bundledCatalog().get('drive')!.manifest;
const secrets = {
  DRIVE_CLIENT_ID: 'test-client',
  DRIVE_CLIENT_SECRET: 'never-show-me',
  DRIVE_REFRESH_TOKEN: 'private-refresh',
  DRIVE_SOURCES: 'ventas=file_123',
};
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'drive-m265-'));
  enableConnector(connectorsFile(dir), 'drive');
  setConnectorSecrets(dir, manifest, secrets);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function context() {
  return {
    dataDir: dir,
    secretsDir: dir,
    box: BoxConfigSchema.parse({ enabled: true }),
    launch: {
      detect: async () => ({ ok: true, runtime: { kind: 'docker', bin: 'docker' } }) as const,
    },
  };
}
function fixture() {
  const state = {
    version: '1',
    mimeType: 'application/pdf',
    canDownload: true,
    trashed: false,
    revoked: false,
    code: 200,
    change: false,
    body: '%PDF-test',
    large: false,
  };
  const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    expect(init?.redirect).toBe('error');
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com')
      return state.revoked
        ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : Response.json({ access_token: 'private-access' });
    expect(url.origin).toBe('https://www.googleapis.com');
    expect(url.pathname).toMatch(/^\/drive\/v3\/files\/file_123(\/export)?$/);
    expect(init?.headers).toEqual({ Authorization: 'Bearer private-access' });
    if (state.code !== 200) return new Response('private-access', { status: state.code });
    if (url.searchParams.has('fields'))
      return Response.json({
        version: state.version,
        mimeType: state.mimeType,
        trashed: state.trashed,
        capabilities: { canDownload: state.canDownload },
      });
    if (state.change) state.version = '2';
    return new Response(state.body, {
      headers: state.large ? { 'content-length': '10485761' } : {},
    });
  });
  const tools = createDriveTools({
    clientId: 'client',
    clientSecret: 'secret',
    refreshToken: 'refresh',
    sources: secrets.DRIVE_SOURCES,
    fetch,
  });
  const server = createMcpServer({ name: 'drive', version: '1' }, tools);
  async function call(name: string, args: unknown) {
    const res = (await server.handle({
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })) as { result: McpCallResult };
    return res.result;
  }
  return { state, fetch, call, tools };
}
const args = { fuente: 'ventas' };
const signal = new AbortController().signal;
async function adapter() {
  return (await resolveActiveConnectors(context())).servers[0]!.adaptCall!;
}
describe('M26.5 Drive', () => {
  it.each(['assistant', 'coding'] as const)(
    'Desktop %s importa en la sesión y exige confirmar la escritura',
    async (preset) => {
      const f = fixture();
      const cwd = join(dir, 'session');
      const active = await resolveActiveConnectors({ ...context(), desktop: { preset, cwd } });
      expect(active.readOnlyTools.drive).not.toContain('drive_importar');
      expect(active.servers[0]?.forcedTools).toContain('drive_importar');
      const run = active.servers[0]!.adaptCall!;
      const out = await run('drive_importar', args, signal, () => f.call('drive_importar', args));
      expect(out.isError).toBe(false);
      const folder = preset === 'assistant' ? 'scratch' : '.stratum-drive';
      const files = readdirSync(join(cwd, folder));
      expect(files).toHaveLength(1);
      expect(readFileSync(join(cwd, folder, files[0]!), 'utf8')).toBe(f.state.body);
      expect(JSON.stringify(out)).toContain(folder);
      expect(existsSync(join(dir, 'exchange'))).toBe(false);
    },
  );
  it('solo permite alias cerrados y nunca consulta un id, URL ni ruta del agente', async () => {
    for (const s of ['', 'a=../test', 'a=url?alt=media', 'a=x,a=y', 'a=x,b=', 'a=b=c'])
      expect(driveSources(s)).toBeNull();
    const f = fixture();
    expect(f.tools.map((t) => t.name)).toEqual(manifest.tools.map((t) => t.name));
    for (const a of [
      { fuente: 'file_123' },
      { fuente: '../a' },
      { ...args, url: 'https://example.com' },
    ]) {
      expect((await f.call('drive_importar', a)).isError).toBe(true);
    }
    expect(f.fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(await f.call('drive_fuentes', {}))).not.toContain('file_123');
  });
  it('vigila una revisión estable e importa exactamente esa versión sin filtrar binarios', async () => {
    const f = fixture();
    const check = parseCheckResult(await f.call('drive_revision', args));
    if (!check.ok) throw Error(check.reason);
    const requested = { ...args, revision: check.result.estado };
    const run = await adapter();
    const out = await run('drive_importar', requested, signal, () =>
      f.call('drive_importar', requested),
    );
    expect(out.isError).toBe(false);
    expect(JSON.stringify(out)).toContain(requested.revision);
    expect(JSON.stringify(out)).not.toMatch(/file_123|private-access|base64|JVBER/);
    const files = readdirSync(join(dir, 'exchange'));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, 'exchange', files[0]!), 'utf8')).toBe(f.state.body);
    f.state.version = '2';
    expect((await f.call('drive_importar', requested)).isError).toBe(true);
    expect(f.fetch.mock.calls.filter(([url]) => String(url).includes('alt=media'))).toHaveLength(1);
  });
  it.each([
    ['document', 'application/pdf'],
    ['spreadsheet', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['presentation', 'application/pdf'],
  ])('exporta %s con el tipo fijado', async (type, mime) => {
    const f = fixture();
    f.state.mimeType = 'application/vnd.google-apps.' + type;
    expect((await f.call('drive_importar', args)).isError).not.toBe(true);
    expect(
      f.fetch.mock.calls.some(([url]) =>
        String(url).endsWith('/export?mimeType=' + encodeURIComponent(mime)),
      ),
    ).toBe(true);
  });
  it.each([
    { change: true },
    { canDownload: false },
    { trashed: true },
    { code: 403 },
    { code: 404 },
    { large: true },
    { mimeType: 'application/x-msdownload' },
    { body: 'invalid' },
  ])('descarta la copia si %j', async (change) => {
    const f = fixture();
    Object.assign(f.state, change);
    const run = await adapter();
    const out = await run('drive_importar', args, signal, () => f.call('drive_importar', args));
    expect(out.isError).toBe(true);
    expect(existsSync(join(dir, 'exchange'))).toBe(false);
    expect(JSON.stringify(out)).not.toContain('private-access');
  });
  it('la revocación en Google nunca es un estado que dispare un cambio', async () => {
    const f = fixture();
    expect(parseCheckResult(await f.call('drive_revision', args)).ok).toBe(true);
    f.state.revoked = true;
    expect(parseCheckResult(await f.call('drive_revision', args)).ok).toBe(false);
    expect(parseCheckResult(await f.call('drive_acceso', {}))).toMatchObject({
      ok: true,
      result: { estado: 'auth' },
    });
    expect((await f.call('drive_importar', args)).isError).toBe(true);
  });
  it.each(['disable', 'clear', 'rotate'])(
    'interrumpe las importaciones y la sonda en vuelo al ejecutar %s',
    async (action) => {
      const f = fixture();
      const run = await adapter();
      const revoke = () => {
        if (action === 'disable') disableConnector(connectorsFile(dir), 'drive');
        if (action === 'clear') clearConnectorSecrets(dir, 'drive');
        if (action === 'rotate')
          setConnectorSecrets(dir, manifest, { ...secrets, DRIVE_SOURCES: 'ventas=other' });
      };
      const probe = connectorProbe({
        ...context(),
        client: () => ({
          connect: async () => {},
          close: async () => {},
          callTool: async () => {
            const out = await f.call('drive_revision', args);
            revoke();
            return out;
          },
        }),
      });
      const result = await run('drive_importar', args, signal, async () => {
        const out = await f.call('drive_importar', args);
        expect((await probe.run('drive', [{ tool: 'drive_revision', args }])).kind).toBe(
          'suspended',
        );
        return out;
      });
      expect(result.isError).toBe(true);
      expect(existsSync(join(dir, 'exchange'))).toBe(false);
      const call = vi.fn();
      expect((await run('drive_importar', args, signal, call)).isError).toBe(true);
      expect(call).not.toHaveBeenCalled();
    },
  );
});
