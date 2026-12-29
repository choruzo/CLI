import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addHost, removeHost } from './manage.js';

let dir: string, path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stratum-inv-'));
  path = join(dir, '.stratumrc.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const host = { host: '127.0.0.1', user: 'ops', agent: true };
const raw = () => JSON.parse(readFileSync(path, 'utf8'));
describe('inventario SSH sin secretos literales', () => {
  it('conserva el documento original, admite referencias y guarda copia', () => {
    writeFileSync(
      path,
      JSON.stringify({
        provider: {
          default: 'demo',
          providers: {
            demo: {
              type: 'openai-compatible',
              baseUrl: 'http://localhost:9000/v1',
              model: 'test',
              apiKey: '${DEMO_TOKEN}',
            },
          },
        },
      }),
    );
    const original = raw();
    addHost(
      'web',
      { ...host, agent: false, passwordEnv: 'WEB_PASS', port: '2022', confirmAll: true },
      path,
    );
    expect(raw().ssh.hosts.web).toEqual({
      host: host.host,
      user: host.user,
      password: 'env:WEB_PASS',
      port: 2022,
      confirmAll: true,
      hostKeyPolicy: 'tofu',
    });
    expect(raw().provider).toEqual(original.provider);
    expect(JSON.parse(readFileSync(path + '.bak', 'utf8'))).toEqual(original);
    removeHost('web', path);
    expect(raw().ssh.hosts).toEqual({});
  });
  it('no pisa alias ni quita bastiones en uso', () => {
    addHost('front', host, path);
    addHost(
      'internal',
      {
        ...host,
        agent: false,
        key: '~/.ssh/id',
        jumpHost: 'front',
        fingerprint: 'SHA256:' + 'x'.repeat(43),
      },
      path,
    );
    const before = raw();
    expect(before.ssh.hosts.internal.hostKeyPolicy).toBe('strict');
    expect(() => addHost('front', host, path)).toThrow();
    expect(() => removeHost('front', path)).toThrow();
    expect(() => removeHost('unknown', path)).toThrow();
    expect(raw()).toEqual(before);
  });
  it('rechaza accesos ambiguos, puertos inválidos y claves peligrosas', () => {
    for (const alias of ['constructor', '__proto__', 'bad name', '../bad'])
      expect(() => addHost(alias, host, path)).toThrow();
    for (const input of [
      { ...host, password: 'raw' },
      { ...host, passwordEnv: 'ENV' },
      { ...host, agent: false },
      { ...host, port: 65536 },
      { ...host, agent: false, key: 'id' },
      { ...host, agent: false, passwordEnv: 'env:raw' },
    ])
      expect(() => addHost('dev', input, path)).toThrow();
  });
});
