#!/usr/bin/env node
/** Cliente de `pilot`: cada orden es un proceso corto que habla con el laboratorio (`server.mjs`). */
import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { TARGETS, build, buildState, buildWarning, running } from './build.mjs';
import { parseReply } from './model.mjs';
import { LAB_PREFIX, logFile, readState, stateFile } from './state.mjs';

const HELP = `pilot — maneja la CLI, Desktop y Dot de Stratum en un laboratorio aislado

  build [cli|desktop|dot]…       compila lo que haga falta (sin nombres: los tres) [--force]
  doctor                         qué hay compilado, drivers y qué falta
  up                             crea el laboratorio
     --config f.json             bloques de config que sustituyen a los de serie (p. ej. un provider real)
     --script f.mjs              guion del modelo (export default ({ said, last }) => pasos)
     --files dir                 copia dir al proyecto        --no-daemon   sin stratumd
  down | status                  lo apaga y lo borra | rutas, clave de aprobador, qué hay abierto

  open <cli|desktop|dot>         [--as nombre] [--cols n --rows n] [-- args de stratum]
  look <s>                       lo que se ve, como texto; [e12] son referencias [--all: con scrollback]
  click <s> <e12|nombre|css=…>   [--double]
  type <s> <texto>               [--into e12|nombre|css=…] [--clear] [--enter]
  key <s> <tecla> [veces]        enter, esc, tab, up, ctrl+c, shift+tab…
  wait <s> <regex>               [--gone] [--timeout ms]
  shot <s> [fichero.png]         captura; imprime la ruta (sin fichero, se borra con down)
  windows <s> | window <s> <n|regex>   ventanas de una app (desbloqueo, confirmación)
  size <s> <ancho> <alto>        px en una ventana, columnas y filas en un terminal
  eval <s> <js> | console <s>    JS en la página (con return) | consola del webview
  close <s>

  reply <texto|json>…            encola respuestas del modelo: '{"tool":"exec","args":{"command":"dir"}}'
  requests [--last n] [--raw]    lo que ha recibido el modelo
  stratum -- <args>              la CLI de un tirón en el laboratorio (ps --json, daemon status…)
  logs [--grep re] [--last n]

  --look en open, click, type, key, wait, window y size enseña el resultado.
  --lab nombre usa otro laboratorio.`;

const { values, positionals, tokens } = parseArgs({
  allowPositionals: true,
  tokens: true,
  options: {
    lab: { type: 'string', default: 'default' },
    look: { type: 'boolean' },
    force: { type: 'boolean' },
    config: { type: 'string' },
    script: { type: 'string' },
    files: { type: 'string' },
    'no-daemon': { type: 'boolean' },
    as: { type: 'string' },
    cols: { type: 'string' },
    rows: { type: 'string' },
    all: { type: 'boolean' },
    double: { type: 'boolean' },
    into: { type: 'string' },
    clear: { type: 'boolean' },
    enter: { type: 'boolean' },
    gone: { type: 'boolean' },
    timeout: { type: 'string' },
    last: { type: 'string' },
    raw: { type: 'boolean' },
    grep: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const number = (value, what) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${what}: hace falta un número, no «${value}»`);
  return n;
};
const need = (value, what) => {
  if (value === undefined) throw new Error(`falta ${what} (pilot --help)`);
  return value;
};
/** Git Bash convierte un argumento `/model` en `C:/Program Files/Git/model`: se deshace. */
const unmangle = (text) => text?.replace(/^[A-Za-z]:\/(?:[^/]+\/)?Git\/(?=[\w-]+(?:\s|$))/, '/');

function call(state, payload) {
  return new Promise((done, fail) => {
    const req = request({ socketPath: state.pipe, method: 'POST', path: '/' }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        const { ok, out } = JSON.parse(body);
        if (ok) done(out);
        else fail(new Error(out));
      });
    });
    req.on('error', (err) => fail(Object.assign(new Error(`el laboratorio no responde (${err.code}): pilot down y vuelve a empezar`), { gone: true })));
    req.end(JSON.stringify(payload));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lab = values.lab;

async function up() {
  if (existsSync(stateFile(lab))) throw new Error(`el laboratorio «${lab}» ya existe: pilot status o pilot down`);
  const warning = buildWarning('cli');
  if (['missing', 'building'].includes(buildState('cli'))) throw new Error(warning);
  if (warning) console.error(warning);
  const log = openSync(logFile(lab), 'w');
  const options = {
    lab,
    config: values.config ? JSON.parse(readFileSync(values.config, 'utf8')) : null,
    script: values.script ? resolve(values.script) : null,
    files: values.files ? resolve(values.files) : null,
    daemon: !values['no-daemon'],
  };
  const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'server.mjs')], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, STRATUM_PILOT_OPTIONS: JSON.stringify(options) },
  });
  let exited = false;
  child.on('exit', () => (exited = true));
  child.unref();
  for (let i = 0; i < 600 && !exited; i++) {
    const state = readState(lab);
    if (state) return call(state, { command: 'status' });
    await sleep(100);
  }
  throw new Error(`el laboratorio no arrancó:\n${readFileSync(logFile(lab), 'utf8')}`);
}

async function down() {
  const state = readState(lab);
  if (!state) return 'no había laboratorio';
  try {
    await call(state, { command: 'down' });
    for (let i = 0; i < 300 && existsSync(stateFile(lab)); i++) await sleep(100);
    if (existsSync(stateFile(lab))) throw new Error(`no termina de apagarse: mira ${logFile(lab)}`);
    const complaints = readFileSync(logFile(lab), 'utf8').trim();
    if (complaints) return `apagado, con avisos:\n${complaints}`;
    rmSync(logFile(lab), { force: true });
    return 'apagado';
  } catch (err) {
    if (!err.gone) throw err;
  }
  // El proceso murió: se recoge lo suyo, y solo si es de verdad suyo.
  if (dirname(state.root) !== resolve(tmpdir()) || !basename(state.root).startsWith(LAB_PREFIX)) {
    throw new Error(`${stateFile(lab)} apunta fuera de un laboratorio (${state.root}): no se toca`);
  }
  const { stopDaemon } = await import('../../stratum-desktop/e2e/harness.mjs');
  if (existsSync(state.root)) stopDaemon(join(state.root, 'home'), { force: true });
  rmSync(state.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  rmSync(stateFile(lab), { force: true });
  rmSync(logFile(lab), { force: true });
  return 'el laboratorio había muerto: recogido';
}

async function doctor() {
  const { nativeDriver } = await import('./surfaces.mjs');
  const { tauriDriver } = await import('../../stratum-desktop/e2e/harness.mjs');
  const lines = Object.keys(TARGETS).map((n) => `${n.padEnd(8)} ${buildWarning(n) ?? 'compilado y al día'}`);
  const driver = await nativeDriver();
  lines.push(`tauri-driver  ${tauriDriver()}`);
  lines.push(`driver nativo ${driver.path ?? 'NO encontrado: ver scripts/pilot/README.md'}`);
  if (driver.webview) lines.push(`WebView2      ${driver.webview}${driver.driver && driver.driver < Number(driver.webview.split('.')[0]) ? ' (driver de una versión anterior: suele valer si la diferencia es pequeña)' : ''}`);
  const dots = await running('stratum-dot');
  lines.push(`Dot abiertos  ${dots}${dots ? ' → ciérralo antes de `pilot open dot` (instancia única)' : ''}`);
  return lines.join('\n');
}

async function main() {
  const end = tokens.find((t) => t.kind === 'option-terminator');
  const rest = end ? tokens.filter((t) => t.kind === 'positional' && t.index > end.index).map((t) => t.value) : [];
  const [command, name, ...args] = end ? positionals.slice(0, positionals.length - rest.length) : positionals;
  if (values.help || !command) return HELP;

  if (command === 'build') {
    const names = name ? [name, ...args] : Object.keys(TARGETS);
    for (const n of names) if (!TARGETS[n]) throw new Error(`no sé compilar «${n}»`);
    const done = [];
    for (const n of names) done.push(`${n}: ${(await build(n, { force: values.force })) ? 'compilado' : 'ya estaba al día'}`);
    return done.join('\n');
  }
  if (command === 'doctor') return doctor();
  if (command === 'up') return up();
  if (command === 'down') return down();

  const state = readState(lab);
  if (!state) throw new Error(`no hay laboratorio «${lab}»: pilot up`);
  const send = (extra = {}) => call(state, { command, look: values.look, ...extra });
  const s = () => need(name, 'qué manejar (cli, desktop, dot o su --as)');
  switch (command) {
    case 'open': {
      if (!TARGETS[name]) throw new Error('open cli|desktop|dot');
      const warning = buildWarning(name);
      if (['missing', 'building'].includes(buildState(name))) throw new Error(warning);
      if (warning) console.error(warning);
      return send({ app: name, as: values.as, args: rest, cols: number(values.cols, '--cols'), rows: number(values.rows, '--rows') });
    }
    case 'look':
      return send({ name: s(), all: values.all, look: false });
    case 'click':
      return send({ name: s(), target: need(args[0], 'qué pulsar'), double: values.double });
    case 'type':
      return send({ name: s(), text: unmangle(need(args[0] ?? rest[0], 'el texto')), into: values.into, clear: values.clear, enter: values.enter });
    case 'key':
      return send({ name: s(), key: need(args[0], 'la tecla'), times: number(args[1], 'veces') });
    case 'wait':
      return send({ name: s(), pattern: need(args[0], 'la expresión'), gone: values.gone, timeout: number(values.timeout, '--timeout') });
    case 'shot':
      return send({ name: s(), file: args[0] && resolve(args[0]), look: false });
    case 'window':
      return send({ name: s(), which: need(args[0], 'qué ventana') });
    case 'size':
      return send({ name: s(), width: need(number(args[0], 'ancho'), 'el ancho'), height: need(number(args[1], 'alto'), 'el alto') });
    case 'eval':
      return send({ name: s(), script: need(args[0], 'el código') });
    case 'windows':
    case 'console':
    case 'close':
      return send({ name: s(), look: false });
    case 'reply':
      return send({ replies: [need(name, 'la respuesta'), ...args].map(parseReply), look: false });
    case 'requests':
      return send({ last: number(values.last, '--last'), raw: values.raw, look: false });
    case 'logs':
      return send({ grep: values.grep, last: number(values.last, '--last'), look: false });
    case 'stratum':
      return send({ args: rest.length ? rest : [name, ...args].filter(Boolean), look: false });
    case 'status':
      return send({ look: false });
    default:
      throw new Error(`orden desconocida: ${command} (pilot --help)`);
  }
}

try {
  const out = await main();
  if (out) console.log(out);
} catch (err) {
  console.error(`✗ ${err.message}`);
  process.exitCode = 1;
}
