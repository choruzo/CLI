/**
 * El laboratorio: un proceso en segundo plano con un HOME y un proyecto
 * temporales, un modelo guionizado, un `stratumd` propio y las aplicaciones que
 * se abran. Vive entre una orden de `pilot` y la siguiente (por eso se puede
 * mirar, pensar y actuar) y se apaga con `down` o tras un rato sin órdenes.
 *
 * Lo lanza `pilot up`; recibe las órdenes por un pipe local de nombre aleatorio.
 */
import { execFile } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mockConfig } from '../../stratum-cli/scripts/tui/mock-llm.mjs';
import { CLI, isolatedEnv, stopDaemon, writeConfig } from '../../stratum-desktop/e2e/harness.mjs';
import { describeRequest, startModel } from './model.mjs';
import { LAB_PREFIX, stateFile } from './state.mjs';
import { openTerminal, openWindow } from './surfaces.mjs';

const options = JSON.parse(process.env.STRATUM_PILOT_OPTIONS);
delete process.env.STRATUM_PILOT_OPTIONS;
// El laboratorio decide si hay daemon; el entorno de quien lo lanza, no.
delete process.env.STRATUM_NO_DAEMON;

const IDLE_MS = 45 * 60_000;
const root = mkdtempSync(join(tmpdir(), LAB_PREFIX));
const home = join(root, 'home');
const project = join(root, 'project');
const shots = join(root, 'shots');
for (const dir of [join(home, '.stratum', 'daemon'), project, shots]) mkdirSync(dir, { recursive: true });

const surfaces = new Map();
let model;
let shotCount = 0;
let lastUsed = Date.now();
let busy = 0;

/** La clave de aprobador **de este laboratorio**: vale solo en su HOME temporal. */
const approverKey = `pilot-${randomBytes(4).toString('hex')}`;
function writeApprover() {
  const params = { N: 1 << 15, r: 8, p: 1 };
  const salt = randomBytes(16);
  const hash = scryptSync(approverKey, salt, 32, { ...params, maxmem: 256 * params.N * 8 });
  writeFileSync(
    join(home, '.stratum', 'daemon', 'approver.json'),
    JSON.stringify({
      version: 1,
      algorithm: 'scrypt',
      ...params,
      salt: salt.toString('hex'),
      hash: hash.toString('hex'),
      createdAt: new Date().toISOString(),
    }),
  );
}

async function start() {
  const script = options.script ? (await import(pathToFileURL(options.script).href)).default : undefined;
  if (options.script && typeof script !== 'function') throw new Error(`${options.script} no exporta por defecto un guion`);
  model = await startModel(script);
  const base = {
    ...mockConfig(model.baseUrl),
    memory: { autoExtract: false, embeddingWarmup: false },
    daemon: { autoStart: false, persistSessions: true },
    desktop: { notifications: { enabled: false }, globalHotkey: '', updates: { autoCheck: false } },
    logging: { level: 'debug', file: { enabled: true } },
  };
  // Lo de `--config` sustituye por bloques: con su propio `provider`, el modelo es el suyo.
  writeConfig(home, { ...base, ...(options.config ?? {}) });
  if (options.files) cpSync(options.files, project, { recursive: true });
  writeApprover();
  if (options.daemon) {
    const said = await stratum(['daemon', 'start']);
    if (!existsSync(join(home, '.stratum', 'daemon', 'endpoint.json'))) throw new Error(`stratum daemon start: ${said}`);
  }
}

const surface = (name) => {
  const found = surfaces.get(name);
  if (!found) throw new Error(`no hay nada abierto como «${name}» (abierto: ${[...surfaces.keys()].join(', ') || 'nada'})`);
  return found;
};

function labEnv(app) {
  const env = isolatedEnv(home);
  env.STRATUM_DOT_CLI = CLI;
  env.STRATUM_DOT_NO_AUTOSTART = '1';
  if (app === 'cli') delete env.NO_COLOR;
  return env;
}

/** `stratum <args>` de un tirón, en el HOME y el proyecto del laboratorio. */
function stratum(args) {
  return new Promise((done) => {
    // Nunca síncrono: el modelo vive en este proceso y se quedaría mudo.
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      { env: labEnv(), cwd: project, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const code = err ? (err.killed ? 'cortado a los 120 s' : err.code) : 0;
        done(`${stdout}${stderr}${code === 0 ? '' : `\n(código de salida: ${code})`}`.trim());
      },
    );
    child.stdin.end();
  });
}

function logs({ grep, last = 40 }) {
  const re = grep ? new RegExp(grep, 'i') : null;
  const lines = [];
  for (const dir of [join(home, '.stratum', 'logs'), join(home, '.stratum', 'daemon')]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((n) => /\.(jsonl|log)$/.test(n))) {
      for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
        if (line && (!re || re.test(line))) lines.push(`${name}: ${line}`);
      }
    }
  }
  return lines.slice(-last).join('\n') || '(nada)';
}

const commands = {
  async open({ app, as = app, args, cols, rows }) {
    if (surfaces.has(as)) throw new Error(`«${as}» ya está abierto (usa --as para otro)`);
    const opened =
      app === 'cli'
        ? openTerminal({ root, args: args?.length ? args : undefined, cols, rows, env: { STRATUM_DOT_CLI: CLI } })
        : await openWindow({ app, env: labEnv(app) });
    surfaces.set(as, opened);
    if (await opened.ready()) return `${as} abierto`;
    return `${as} abierto, pero no está listo (${app === 'cli' ? 'sin prompt' : 'sin conexión con stratumd'}): míralo con look`;
  },
  look: ({ name, all }) => surface(name).look({ all }),
  click: ({ name, target, double }) => surface(name).click(target, { double }),
  type: ({ name, text, into, clear, enter }) => surface(name).type(text, { into, clear, enter }),
  key: ({ name, key, times }) => surface(name).key(key, times),
  wait: ({ name, pattern, gone, timeout }) => surface(name).wait(new RegExp(pattern, 'im'), { gone, timeout }),
  async shot({ name, file }) {
    const to = file ?? join(shots, `${String(++shotCount).padStart(2, '0')}-${name}.png`);
    await surface(name).shot(to);
    return to;
  },
  eval: async ({ name, script }) => JSON.stringify(await surface(name).eval(script), null, 2) ?? 'undefined',
  windows: ({ name }) => surface(name).windows(),
  window: ({ name, which }) => surface(name).window(which),
  size: ({ name, width, height }) => surface(name).size(width, height),
  console: async ({ name }) => (await surface(name).console()) || '(consola vacía)',
  async close({ name }) {
    const closing = surface(name);
    surfaces.delete(name);
    await closing.close();
  },
  stratum: ({ args }) => stratum(args),
  reply({ replies }) {
    model.enqueue(replies);
    return `${model.queued()} respuesta(s) en cola`;
  },
  requests({ last = 1, raw }) {
    const from = Math.max(0, model.requests.length - last);
    const picked = model.requests.slice(from);
    if (picked.length === 0) return 'el modelo no ha recibido nada';
    return picked.map((r, i) => (raw ? JSON.stringify(r, null, 2) : describeRequest(r, from + i + 1))).join('\n\n');
  },
  logs,
  status: () =>
    [
      `HOME      ${home}`,
      `proyecto  ${project}`,
      `aprobador ${approverKey}`,
      `modelo    ${model.requests.length} petición(es), ${model.queued()} respuesta(s) en cola`,
      `abierto   ${[...surfaces].map(([n, s]) => `${n} [${s.kind}, ${s.state()}]`).join(', ') || 'nada'}`,
    ].join('\n'),
};

/** Tras actuar, un respiro para que la interfaz se repinte antes de mirar. */
const SETTLE_MS = 500;

async function handle({ command, look, ...args }) {
  if (command === 'down') {
    setImmediate(() => void shutdown(0));
    return 'apagando';
  }
  if (!Object.hasOwn(commands, command)) throw new Error(`orden desconocida: ${command}`);
  const out = await commands[command](args);
  if (!look) return out;
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  const seen = await surface(args.name ?? args.as ?? args.app).look();
  return [out, seen].filter(Boolean).join('\n');
}

const pipe =
  process.platform === 'win32' ? `\\\\.\\pipe\\stratum-pilot-${randomBytes(16).toString('hex')}` : join(root, 'pilot.sock');
const server = createServer(async (req, res) => {
  busy++;
  let body = '';
  for await (const chunk of req) body += chunk;
  let answer;
  try {
    answer = { ok: true, out: (await handle(JSON.parse(body))) ?? '' };
  } catch (err) {
    answer = { ok: false, out: err.message };
  }
  busy--;
  lastUsed = Date.now();
  res.end(JSON.stringify(answer));
});
server.requestTimeout = 0;

let closing = false;
async function shutdown(code) {
  if (closing) return;
  closing = true;
  for (const s of surfaces.values()) await Promise.resolve(s.close()).catch((err) => console.error(err));
  stopDaemon(home, { force: true });
  await model?.close();
  // Windows tarda en soltar el directorio de un proceso que acaba de morir.
  for (let i = 1; i <= 30; i++) {
    try {
      rmSync(root, { recursive: true, force: true });
      break;
    } catch (err) {
      if (i === 30) console.error(`no se pudo borrar ${root}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  // Lo último: mientras el fichero exista, el laboratorio no ha terminado de irse.
  rmSync(stateFile(options.lab), { force: true });
  process.exit(code);
}

setInterval(() => {
  if (busy === 0 && Date.now() - lastUsed > IDLE_MS) void shutdown(0);
}, 60_000).unref();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown(0));
// Un fallo suelto (una ventana que se cierra a medias) no se lleva el laboratorio.
process.on('unhandledRejection', (err) => console.error('sin capturar:', err));

try {
  await start();
  await new Promise((done, fail) => server.once('error', fail).listen(pipe, done));
  writeFileSync(stateFile(options.lab), JSON.stringify({ pid: process.pid, pipe, root: resolve(root) }));
} catch (err) {
  console.error(err.message);
  await shutdown(1);
}
