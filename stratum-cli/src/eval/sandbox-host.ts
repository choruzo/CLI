/**
 * M24 — lo que se le pone alrededor al `stratumd` de un escenario, **desde
 * fuera**: el runtime no sabe que lo están evaluando.
 *
 * - Un `docker` falso, delante en el PATH, que solo entiende las tres órdenes con
 *   las que `src/box/` llega a la caja de conectores y lanza el server de fixtures
 *   en su lugar. Así se recorre el camino de producción (`connectors.json`,
 *   skills, `# Your connectors`, tools `forced`). La caja lleva un nombre
 *   aleatorio: si el falso no se encontrara, el Docker de verdad no la tendría y
 *   el conector no conectaría. Nunca se llega a la caja de la persona.
 * - Un reloj desplazado (`--import`): el prompt, los recordatorios y los
 *   conectores viven en el mismo instante, y el tiempo sigue corriendo.
 * - Un endpoint de embeddings de palabras: `recall_decisions` funciona sin
 *   descargar el modelo ONNX en cada HOME temporal.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';
import { pathToFileURL } from 'url';
import {
  BOX_CONNECTORS_LABEL,
  BOX_ROLE_LABEL,
  CONNECTORS_IMAGE_DIR,
  connectorsContainerName,
} from '../box/spec.js';

/** Cómo se lanza el server de fixtures de un conector. */
export interface FixtureLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Fuente del módulo que desplaza `Date` en `offsetMs` en cualquier proceso Node. */
export function clockModule(offsetMs: number): string {
  return `const OFFSET = ${Math.round(offsetMs)};
const RealDate = Date;
const now = () => RealDate.now() + OFFSET;
const Shifted = new Proxy(RealDate, {
  construct: (target, args, newTarget) =>
    Reflect.construct(target, args.length > 0 ? args : [now()], newTarget === Shifted ? target : newTarget),
  apply: () => new RealDate(now()).toString(),
  get: (target, key) => (key === 'now' ? now : Reflect.get(target, key)),
});
RealDate.prototype.constructor = Shifted;
globalThis.Date = Shifted;
`;
}

/** Fuente del `docker` falso. Lo que no reconoce falla: no hace de Docker. */
function runtimeModule(container: string, box: string, launches: Record<string, FixtureLaunch>) {
  const labels = { [BOX_ROLE_LABEL]: 'connectors', [BOX_CONNECTORS_LABEL]: box };
  const inspect = [{ State: { Running: true }, Config: { Labels: labels } }];
  return `import { spawn } from 'node:child_process';
const CONTAINER = ${JSON.stringify(container)};
const INSPECT = ${JSON.stringify(JSON.stringify(inspect))};
const LAUNCHES = ${JSON.stringify(launches)};
const DIR = ${JSON.stringify(`${CONNECTORS_IMAGE_DIR}/`)};
const args = process.argv.slice(2);
const fail = (text) => {
  process.stderr.write(text + '\\n');
  process.exit(1);
};
if (args[0] === 'version') {
  process.stdout.write('stratum-eval\\n');
} else if (args[0] === 'container' && args[1] === 'inspect') {
  if (args[2] !== CONTAINER) fail('Error: No such container: ' + args[2]);
  process.stdout.write(INSPECT + '\\n');
} else if (args[0] === 'exec' && args.at(-3) === CONTAINER && args.at(-2) === 'node') {
  const file = String(args.at(-1));
  const id = file.startsWith(DIR) ? file.slice(DIR.length).replace(/\\/server\\.mjs$/, '') : '';
  const launch = Object.hasOwn(LAUNCHES, id) ? LAUNCHES[id] : null;
  if (!launch) fail('stratum-eval: no fixture for ' + file);
  const child = spawn(launch.command, launch.args, {
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, ...launch.env },
  });
  child.on('error', (err) => fail(err.message));
  child.on('exit', (code) => process.exit(code ?? 1));
} else {
  fail('stratum-eval: unsupported command');
}
`;
}

/** Escribe el `docker` falso en `dir` (que va delante en el PATH). */
export function writeFakeRuntime(
  dir: string,
  box: string,
  launches: Record<string, FixtureLaunch>,
  platform: NodeJS.Platform = process.platform,
): void {
  mkdirSync(dir, { recursive: true });
  const module = join(dir, 'runtime.mjs');
  writeFileSync(module, runtimeModule(connectorsContainerName(box), box, launches), 'utf8');
  if (platform === 'win32') {
    writeFileSync(
      join(dir, 'docker.cmd'),
      `@"${process.execPath}" "%~dp0runtime.mjs" %*\r\n`,
      'utf8',
    );
    return;
  }
  const quote = (s: string): string => `'${s.split("'").join(`'\\''`)}'`;
  const file = join(dir, 'docker');
  writeFileSync(file, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(module)} "$@"\n`, 'utf8');
  chmodSync(file, 0o755);
}

/** Escribe el módulo del reloj y devuelve el `NODE_OPTIONS` que lo carga. */
export function writeClock(dir: string, offsetMs: number): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'clock.mjs');
  writeFileSync(file, clockModule(offsetMs), 'utf8');
  return `--import=${pathToFileURL(file).href}`;
}

export const EMBEDDING_DIMENSION = 384;
/**
 * Lo que comparten dos textos sin una palabra en común (similitud ≈ 0,5): por
 * encima del mínimo con el que se recupera un recuerdo y por debajo del umbral
 * con el que dos se dan por duplicados (0,9). Un escenario tiene pocos
 * recuerdos: se recuperan todos, primero los que comparten palabras.
 */
const COMMON_WEIGHT = 1;

/** Vector de palabras de un texto: determinista, sin modelo ni semántica. */
export function wordVector(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSION).fill(0);
  const words = new Set(
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]{3,}/gu) ?? [],
  );
  for (const word of words) {
    let hash = 7;
    for (const ch of word) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
    vec[1 + (hash % (EMBEDDING_DIMENSION - 1))]! += 1;
  }
  const norm = Math.hypot(...vec) || 1;
  for (let i = 0; i < vec.length; i++) vec[i]! /= norm;
  vec[0] = COMMON_WEIGHT;
  return vec;
}

export interface FakeEmbeddings {
  url: string;
  close: () => Promise<void>;
}

/** `POST …/embeddings` compatible con OpenAI sobre `wordVector`, solo en loopback. */
export function startFakeEmbeddings(): Promise<FakeEmbeddings> {
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      try {
        const { input } = JSON.parse(raw) as { input: string | string[] };
        const texts = Array.isArray(input) ? input : [input];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: texts.map((t, index) => ({ index, embedding: wordVector(String(t)) })),
          }),
        );
      } catch {
        res.writeHead(400).end();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/v1/embeddings`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
