import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopConnectors } from './desktop-connectors.js';
import { connectorsFile, enabledConnectorIds } from '../../connectors/store.js';
import { desktopConnectorsWanted } from '../../connectors/desktop.js';

const status = async () => ({ state: 'running' as const, outdated: false });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'stratum-desktop-settings-'));
  const box = { connectorsStatus: status, ensureConnectors: status, start: vi.fn() };
  return { dir, call: (input: unknown) => desktopConnectors(input, dir, box) };
}
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('separa Chat, Código y Dot sin habilitar servicios por defecto', async () => {
  const { dir, call } = fixture();
  dirs.push(dir);
  const id = 'renfe';
  expect(desktopConnectorsWanted(dir)).toBe(false);
  const list = await call({ action: 'enable', id, mode: 'chat' });
  expect(list.connectors.find((c) => c.id === id)).toMatchObject({ enabled: true, code: false });
  expect(desktopConnectorsWanted(dir)).toBe(true);
  await call({ action: 'enable', id, mode: 'code' });
  const next = await call({ action: 'disable', id, mode: 'chat' });
  expect(next.connectors.find((c) => c.id === id)).toMatchObject({ enabled: false, code: true });
  expect(enabledConnectorIds(connectorsFile(dir))).toEqual([]);
  await expect(call({ action: 'enable', id: 'unknown' })).rejects.toThrow();
  await expect(call({ action: 'enable', id, mode: '../companion' })).rejects.toThrow();
});

it('devuelve solo el estado de las credenciales compartidas', async () => {
  const { dir, call } = fixture();
  dirs.push(dir);
  const id = 'home-assistant';
  const values = { HA_TOKEN: 'fixture-token', HA_URL: 'https://fixture.invalid' };
  await call({ action: 'setup', id, values });
  const result = await call({ action: 'list' });
  expect(result.connectors.find((c) => c.id === id)?.needs.every((n) => n.configured)).toBe(true);
  for (const secret of Object.values(values)) expect(JSON.stringify(result)).not.toContain(secret);
});
