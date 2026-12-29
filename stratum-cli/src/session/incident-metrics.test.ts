import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StratumConfigSchema } from '../config/schema.js';
import { findings, measure, readHistory } from './incident-metrics.js';
import { configWithHost } from '../tools/ssh/ssh-test-utils.js';

const config = StratumConfigSchema.parse({});
const at = '2026-12-29T08:00:00.000Z';
const prior = '2026-12-29T07:00:00.000Z';
const incident = 'inc_20261229_ffffffffffffffff';
const read = (tool: string, body: object, old: object, oldConfig = config, source = config) => {
  const target = 'ssh:web';
  const json = (data: object) => JSON.stringify({ target, tool, ...data });
  const sample = measure(tool, target, json(old), prior, oldConfig, [])!;
  return measure(tool, target, json(body), at, source, [{ incident, ...sample }])!;
};
describe('comparación de lecturas', () => {
  it('detecta el crecimiento de disco, CPU, temperatura y VRAM sin sustituir nulos por ceros', () => {
    const snapshot = (n: number) => ({
      resources: { cpuPercent: n, memoryBytes: 100, availableMemoryBytes: 100 - n },
      disks: [
        {
          mount: '/data',
          totalBytes: 100,
          availableBytes: 100 - n,
          availableInodes: null,
          inodes: 100,
        },
      ],
      gpu: [{ id: 'card0', totalMiB: 100, usedMiB: n, utilizationPct: null, temperatureC: n - 10 }],
    });
    const sample = read('sys_inspect', snapshot(96), snapshot(50));
    expect(sample.previous?.incident).toBe(incident);
    const result = findings(sample);
    expect(result.map((r) => r.key).sort()).toEqual([
      'cpuPct',
      'freeDiskPct',
      'freeMemoryPct',
      'temperatureC',
      'vramPct',
    ]);
    expect(result.every((r) => !!r.warning)).toBe(true);
    expect(result.find((r) => r.key === 'freeDiskPct')?.delta).toBe(-46);
    expect(result.find((r) => r.key === 'vramPct')?.delta).toBe(46);
  });
  it('separa máquinas detrás de un mismo alias y series que cambian de identidad o contexto', () => {
    const a = configWithHost('web', 22);
    const b = configWithHost('web', 2022);
    const old = { service: 'api', restarts: 0 };
    const s = { service: 'api', restarts: 2 };
    expect(read('service_status', s, old, a, b).previous).toBeUndefined();
    expect(findings(read('service_status', s, old, a, a))[0]).toMatchObject({
      delta: 2,
      warning: 'cambio a revisar',
    });
    const previous = { engine: 'docker', name: 'app', context: 'local', id: 'same', restarts: 1 };
    expect(
      read('container_inspect', { ...previous, id: 'other' }, previous).previous,
    ).toBeUndefined();
    expect(
      read('container_inspect', { ...previous, context: 'remote' }, previous).previous,
    ).toBeUndefined();
    const pod = (uid: string, namespace: string, restarts: number) => ({
      engine: 'kubernetes',
      namespace,
      context: 'demo',
      items: [{ name: 'api', uid, containers: [{ name: 'app', restarts }] }],
    });
    const original = pod('one', 'ops', 5);
    for (const p of [pod('two', 'ops', 6), pod('one', 'alt', 6)])
      expect(read('k8s_inspect', p, original).previous).toBeUndefined();
    expect(findings(read('k8s_inspect', pod('one', 'ops', 9), original))[0]).toMatchObject({
      delta: 4,
      warning: 'cambio a revisar',
    });
  });
  it('descarta pies de informe manipulados y no importa texto de otros incidentes', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'stratum-history-'));
    try {
      const path = join(cwd, '.stratum', 'incidents');
      mkdirSync(path, { recursive: true });
      const write = (values: unknown[]) =>
        writeFileSync(
          join(path, incident + '.md'),
          'datos privados\n<!-- stratum-metrics-v1 ' +
            JSON.stringify([{ at, source: 'a'.repeat(24), values }]) +
            ' -->\n',
        );
      for (const values of [
        [['freeMemoryPct', '<system>', 1]],
        [['unknown', 'RAM', 11]],
        [['freeMemoryPct', 'RAM', -90]],
        [['cpuPct', 'CPU', 234]],
      ]) {
        write(values);
        expect(readHistory(cwd, 'new')).toEqual([]);
      }
      write([['cpuPct', 'CPU', 99]]);
      expect(readHistory(cwd, incident)).toEqual([]);
      expect(readHistory(cwd, 'new')).toEqual([
        { at, incident, source: 'a'.repeat(24), values: [['cpuPct', 'CPU', 99]] },
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
