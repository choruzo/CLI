import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { createServer as createTcpServer, type Server } from 'node:net';
import { once } from 'node:events';
import { StratumConfigSchema } from '../../config/schema.js';
import { configWithHost, toolContext } from '../ssh/ssh-test-utils.js';
import { startTestServer } from '../ssh/test-server.js';
import { closeExecRuntime } from '../exec/runtime.js';
import { netProbeTool } from './network.js';
import { parseRoute } from './network-host.js';

function ctx(hosts: string[] = [], signal?: AbortSignal) {
  return toolContext(
    StratumConfigSchema.parse({ tools: { webFetch: { allowHosts: hosts }, auditLog: false } }),
    { readOnly: true, ...(signal ? { signal } : {}) },
  );
}
const servers: Server[] = [];
async function listen(server: Server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('test server port');
  return bound.port;
}
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await closeExecRuntime();
});

async function probe(params: Record<string, unknown>, hosts: string[] = []) {
  const res = await netProbeTool.execute(params, ctx(hosts));
  if (!res.ok) throw new Error(res.error);
  return JSON.parse(res.output);
}

describe('net_probe · destinos unitarios de laboratorio', () => {
  it('mide una conexión local y distingue el rechazo al cerrarla', async () => {
    const s = createTcpServer((socket) => socket.end());
    const port = await listen(s);
    const p = { operation: 'tcp', host: '127.0.0.1', port };
    expect(await probe(p)).toMatchObject({ ok: true, connectMs: expect.any(Number), port });
    await new Promise<void>((resolve) => s.close(() => resolve()));
    expect(await probe(p)).toMatchObject({ ok: false, reason: 'refused' });
  });
  it('HEAD con tiempos por fase, sin cuerpo, cabeceras ni redirecciones', async () => {
    const methods: string[] = [];
    const port = await listen(
      createServer((req, res) => {
        methods.push(req.method + ' ' + req.url);
        res.setHeader('Set-Cookie', 'session=private-value');
        res.writeHead(302, { Location: '/other' });
        res.end();
      }),
    );
    const p = { operation: 'http', url: `http://127.0.0.1:${port}/health` };
    expect(await netProbeTool.execute(p, ctx())).toMatchObject({
      ok: false,
      error: expect.stringContaining('allowHosts'),
    });
    expect(methods).toEqual([]);
    const answer = await probe(p, [`127.0.0.1:${port}`]);
    expect(answer).toMatchObject({
      ok: true,
      status: 302,
      timings: { connectMs: expect.any(Number), ttfbMs: expect.any(Number), tlsMs: null },
    });
    expect(JSON.stringify(answer)).not.toContain('private-value');
    expect(methods).toEqual(['HEAD /health']);
  });
  it('bloquea metadatos incluso con permiso de red local', async () => {
    expect(
      await netProbeTool.execute(
        { operation: 'http', url: 'http://169.254.169.254/' },
        ctx(['169.254.169.254']),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('link-local') });
  });
  it('destruye el socket TLS al vencer el plazo o cancelar', async () => {
    const s = createTcpServer((socket) => {
      socket.on('error', () => {});
      socket.resume();
    });
    const port = await listen(s);
    const p = { operation: 'tls', host: '127.0.0.1', port };
    expect(await probe({ ...p, timeoutMs: 150 })).toMatchObject({ ok: false, reason: 'timeout' });
    const controller = new AbortController();
    const res = netProbeTool.execute(p, ctx([], controller.signal));
    await once(s, 'connection');
    controller.abort();
    expect(await res).toMatchObject({ ok: false, countsAsFailure: false });
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }, 5000);
  it('no atribuye al servicio un timeout del transporte SSH ni un error de identidad', async () => {
    const server = await startTestServer({ sftp: false, onExec: () => {} });
    const input = {
      operation: 'tcp',
      host: '127.0.0.1',
      port: 8080,
      target: 'ssh:lab',
      timeoutMs: 250,
    };
    const context = (fingerprint: string) =>
      toolContext(
        configWithHost('lab', server.port, {
          hostKeyPolicy: 'strict',
          hostKeyHash: fingerprint,
        }),
        { readOnly: true },
      );
    try {
      expect(await netProbeTool.execute(input, context(server.fingerprint))).toMatchObject({
        ok: false,
        error: expect.stringMatching(/observation timed out|cancelled/),
      });
      await closeExecRuntime();
      const wrong = server.fingerprint.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'));
      expect(
        await netProbeTool.execute({ ...input, timeoutMs: 3000 }, context(wrong)),
      ).toMatchObject({ ok: false, recoverable: false });
    } finally {
      await closeExecRuntime();
      await server.close();
    }
  }, 10000);
  it('rechaza opciones de servidor DNS arbitrarias', () => {
    for (const server of ['127.0.0.1:1234', '--server', 'localhost', '224.0.0.1'])
      expect(
        netProbeTool.schema.safeParse({ operation: 'dns', host: 'app.test', server }).success,
      ).toBe(false);
  });
  it('mantiene los saltos sin respuesta en Linux y Windows', () => {
    expect(
      parseRoute('1  127.0.0.1  1.80 ms\n 2   *\n   3  <1 ms   2 ms   1 ms    192.168.1.1'),
    ).toMatchObject({
      hops: [
        { hop: 1, address: '127.0.0.1', ms: ['1.80'] },
        { hop: 2, address: null },
        { hop: 3, address: '192.168.1.1', ms: ['<1', '2', '1'] },
      ],
    });
  });
});
