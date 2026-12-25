import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { execa } from 'execa';
import { assertConnectorsBoxRunning } from '../box/connectors.js';
import { detectRuntime, type RuntimeRunner } from '../box/runtime.js';
import { connectorExecArgs } from '../box/spec.js';
import { startFakeEmbeddings, wordVector, writeClock, writeFakeRuntime } from './sandbox-host.js';

let dir: string;
beforeAll(() => {
  // Con un espacio: el PATH y NODE_OPTIONS de un usuario con nombre y apellido.
  dir = mkdtempSync(join(tmpdir(), 'stratum eval host '));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('el docker falso', () => {
  let run: RuntimeRunner;
  beforeAll(() => {
    const echo = join(dir, 'echo.mjs');
    writeFileSync(echo, 'process.stdout.write(process.env.QUE + process.argv[2]);');
    writeFakeRuntime(join(dir, 'bin'), 'evalabc', {
      renfe: { command: process.execPath, args: [echo, '!'], env: { QUE: 'fixture' } },
    });
    run = async (bin, args) => {
      const r = await execa(bin, args, {
        reject: false,
        extendEnv: false,
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k))),
          PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        },
      });
      return { exitCode: r.exitCode ?? null, stdout: r.stdout, stderr: r.stderr };
    };
  });

  it('pasa la detección y la comprobación de la caja, solo con su nombre', async () => {
    expect(await detectRuntime('docker', run)).toMatchObject({ ok: true });
    const rt = { kind: 'docker', bin: 'docker' } as const;
    await expect(assertConnectorsBoxRunning(rt, 'evalabc', run)).resolves.toBeUndefined();
    await expect(assertConnectorsBoxRunning(rt, 'otra', run)).rejects.toThrow(/does not exist/);
  });

  it('lanza la fixture de su conector y nada más', async () => {
    expect(
      await run('docker', connectorExecArgs('evalabc', 'renfe', ['UN_SECRETO'])),
    ).toMatchObject({ exitCode: 0, stdout: 'fixture!' });
    for (const args of [
      connectorExecArgs('evalabc', 'google'),
      connectorExecArgs('otra', 'renfe'),
      ['run', '--rm', 'alpine'],
      ['rm', '-f', 'stratum-box-evalabc-connectors'],
    ]) {
      expect((await run('docker', args)).exitCode, args.join(' ')).toBe(1);
    }
  });
});

it('el reloj desplaza Date en todo el proceso y sigue corriendo', async () => {
  const NODE_OPTIONS = writeClock(
    join(dir, 'reloj'),
    Date.parse('2030-01-02T03:04:05Z') - Date.now(),
  );
  const code = `
    const a = Date.now(); const d = new Date();
    await new Promise((r) => setTimeout(r, 30));
    console.log(JSON.stringify({
      now: new Date(a).toISOString(), sinArgs: d.toISOString(), pasa: Date.now() - a >= 25,
      fija: new Date('2020-01-01T00:00:00Z').toISOString(), utc: Date.UTC(2020, 0, 1),
      es: d instanceof Date, texto: Date().includes('2030'), clase: new (class extends Date {})().getFullYear(),
    }));`;
  const r = await execa(process.execPath, ['--input-type=module', '-e', code], {
    env: { NODE_OPTIONS },
  });
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  expect(String(out.now)).toMatch(/^2030-01-02T03:0/);
  expect(String(out.sinArgs)).toMatch(/^2030-01-02T03:0/);
  expect(out).toMatchObject({
    pasa: true,
    fija: '2020-01-01T00:00:00.000Z',
    utc: 1_577_836_800_000,
    es: true,
    texto: true,
    clase: 2030,
  });
});

describe('embeddings de palabras', () => {
  const cosine = (a: number[], b: number[]): number =>
    a.reduce((s, x, i) => s + x * b[i]!, 0) / (Math.hypot(...a) * Math.hypot(...b));

  it('recupera cualquier recuerdo, antes el que comparte palabras, sin darlos por duplicados', () => {
    const query = wordVector('¿dónde vive el usuario?');
    const near = cosine(query, wordVector('El usuario vive en Móstoles'));
    const far = cosine(query, wordVector('Kira es una perra labradora'));
    expect(near).toBeGreaterThan(far);
    expect(far).toBeGreaterThan(0.2);
    expect(far).toBeLessThan(0.9);
    expect(cosine(wordVector('Móstoles'), wordVector('mostoles'))).toBeCloseTo(1);
  });

  it('contesta en el orden de los textos', async () => {
    const server = await startFakeEmbeddings();
    try {
      const res = await fetch(server.url, {
        method: 'POST',
        body: JSON.stringify({ input: ['uno', 'dos'] }),
      });
      const { data } = (await res.json()) as { data: { index: number; embedding: number[] }[] };
      expect(data.map((d) => d.embedding)).toEqual([wordVector('uno'), wordVector('dos')]);
    } finally {
      await server.close();
    }
  });
});
