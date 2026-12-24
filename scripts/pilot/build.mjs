/**
 * ¿Lo compilado corresponde al código que hay ahora? Probar un binario viejo es
 * el fallo más fácil de cometer aquí, así que cada `pilot build` guarda la huella
 * de las fuentes con las que compiló y `pilot open` avisa si ya no coincide.
 *
 * La huella es del contenido (hash de git por fichero), no de fechas ni de
 * commits: compilar y después hacer commit no la cambia.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const run = promisify(execFile);
const WINDOWS = process.platform === 'win32';
const EXE = WINDOWS ? '.exe' : '';
const STAMPS = join(REPO, 'stratum-cli', 'node_modules', '.cache', 'stratum-pilot');

export const TARGETS = {
  cli: {
    artifact: join(REPO, 'stratum-cli', 'dist', 'index.js'),
    cwd: join(REPO, 'stratum-cli'),
    script: 'build',
    sources: ['stratum-cli/src', 'stratum-cli/tsup.config.ts', 'stratum-cli/package.json'],
  },
  desktop: {
    artifact:
      process.env.STRATUM_E2E_APP ??
      join(REPO, 'stratum-desktop', 'src-tauri', 'target', 'debug', `stratum-desktop${EXE}`),
    cwd: join(REPO, 'stratum-desktop'),
    script: 'e2e:build',
    sources: [
      'stratum-desktop/src',
      'stratum-desktop/src-tauri',
      'stratum-desktop/index.html',
      'stratum-desktop/vite.config.ts',
      'stratum-desktop/package.json',
      'stratum-dot/crates/dot-link',
      'stratum-cli/src/protocol',
      'stratum-cli/src/trace',
      'stratum-cli/src/cli/ui/theme.ts',
      'stratum-cli/src/cli/ui/thinking-phrases.ts',
    ],
  },
  dot: {
    artifact:
      process.env.STRATUM_DOT_E2E_APP ??
      join(REPO, 'stratum-dot', 'target', 'debug', `stratum-dot${EXE}`),
    cwd: join(REPO, 'stratum-dot'),
    script: 'e2e:build',
    sources: [
      'stratum-dot/src',
      'stratum-dot/src-tauri',
      'stratum-dot/crates',
      'stratum-dot/index.html',
      'stratum-dot/vite.config.ts',
      'stratum-dot/package.json',
      'stratum-dot/Cargo.toml',
      'stratum-dot/Cargo.lock',
      'stratum-cli/src/protocol',
    ],
  },
};

/** Los tests no entran en el binario: tocarlos no lo deja viejo. */
const isTest = (path) => /\.(test|fixtures)\.[a-z]+$|\/tests\/|\/__fixtures__\//.test(path);

const git = (repo, args, input) =>
  execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
const zlist = (out) => out.split('\0').filter(Boolean);

/** Huella del contenido actual de `sources`, con lo no commiteado incluido. */
export function fingerprint(sources, repo = REPO) {
  const hashes = new Map();
  for (const line of zlist(git(repo, ['ls-files', '-s', '-z', '--', ...sources]))) {
    const [meta, path] = line.split('\t');
    hashes.set(path, meta.split(' ')[1]);
  }
  const touched = [
    ...zlist(git(repo, ['diff', '--name-only', '-z', '--', ...sources])),
    ...zlist(git(repo, ['ls-files', '-o', '--exclude-standard', '-z', '--', ...sources])),
  ];
  const present = [];
  for (const path of new Set(touched)) {
    if (existsSync(join(repo, path))) present.push(path);
    else hashes.delete(path);
  }
  if (present.length > 0) {
    const out = git(repo, ['hash-object', '--stdin-paths'], `${present.join('\n')}\n`);
    out
      .trim()
      .split('\n')
      .forEach((hash, i) => hashes.set(present[i], hash.trim()));
  }
  const sum = createHash('sha256');
  for (const path of [...hashes.keys()].filter((p) => !isTest(p)).sort()) {
    sum.update(`${path}\0${hashes.get(path)}\n`);
  }
  return sum.digest('hex');
}

const stampFile = (name) => join(STAMPS, `${name}.json`);

/** Con el pid de quien compila: abrir la app mientras tanto impide sustituir su ejecutable. */
const lockFile = (name) => join(STAMPS, `${name}.building`);
function building(name) {
  try {
    process.kill(Number(readFileSync(lockFile(name), 'utf8')), 0);
    return true;
  } catch {
    return false; // sin fichero, o quien lo dejó ya no vive
  }
}

/**
 * `building` (otro `pilot build` en marcha), `missing` (sin compilar), `fresh`, `stale` (el código cambió) o `unknown` (lo
 * compiló otro comando: no se sabe de qué código salió).
 */
export function buildState(name) {
  if (building(name)) return 'building';
  const { artifact, sources } = TARGETS[name];
  if (!existsSync(artifact)) return 'missing';
  let stamp;
  try {
    stamp = JSON.parse(readFileSync(stampFile(name), 'utf8'));
  } catch {
    return 'unknown';
  }
  if (stamp.artifact !== artifact || stamp.mtimeMs !== statSync(artifact).mtimeMs) return 'unknown';
  return stamp.fingerprint === fingerprint(sources) ? 'fresh' : 'stale';
}

export function buildWarning(name) {
  const state = buildState(name);
  if (state === 'fresh') return null;
  const why = {
    building: 'se está compilando ahora mismo; espera a que termine',
    missing: 'no está compilado',
    stale: 'el código ha cambiado desde que se compiló: estás viendo una versión vieja',
    unknown: 'no se sabe de qué código salió este binario (no lo compiló pilot)',
  }[state];
  return `AVISO ${name}: ${why}.${state === 'building' ? '' : ` → pilot build ${name}`}`;
}

/** Procesos vivos con este ejecutable (de quien sean). */
export async function running(image) {
  if (WINDOWS) {
    const { stdout } = await run('tasklist', ['/FI', `IMAGENAME eq ${image}.exe`, '/NH', '/FO', 'CSV'], { windowsHide: true });
    return stdout.split('\n').filter((l) => l.startsWith('"')).length;
  }
  return run('pgrep', ['-xc', image.slice(0, 15)]).then(({ stdout }) => Number(stdout), () => 0);
}

/** Compila `name` si hace falta. Devuelve si compiló. */
export async function build(name, { force = false } = {}) {
  const state = buildState(name);
  if (state === 'building') throw new Error(buildWarning(name));
  if (!force && state === 'fresh') return false;
  const target = TARGETS[name];
  // Antes de compilar: lo que se edite mientras tanto no está en el binario.
  const print = fingerprint(target.sources);
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const env = {
    ...process.env,
    [pathKey]: `${join(homedir(), '.cargo', 'bin')}${delimiter}${process.env[pathKey] ?? ''}`,
  };
  mkdirSync(STAMPS, { recursive: true });
  writeFileSync(lockFile(name), String(process.pid));
  const code = await new Promise((done, fail) => {
    // Orden fija y sin datos de fuera: en Windows `npm` es un .cmd y pide shell.
    const child = spawn(`npm run ${target.script}`, { cwd: target.cwd, env, shell: true, stdio: 'inherit' });
    child.on('error', fail);
    child.on('exit', done);
  }).finally(() => rmSync(lockFile(name), { force: true }));
  if (code !== 0) {
    const open = name === 'cli' ? 0 : await running(`stratum-${name}`);
    const hint = open ? `: hay un stratum-${name} abierto y Windows no deja sustituir su ejecutable` : '';
    throw new Error(`la compilación de ${name} falló (código ${code})${hint}`);
  }
  writeFileSync(
    stampFile(name),
    JSON.stringify({
      artifact: target.artifact,
      mtimeMs: statSync(target.artifact).mtimeMs,
      fingerprint: print,
    }),
  );
  return true;
}
