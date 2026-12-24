/**
 * Lo que se maneja: un terminal con la CLI o la ventana de Desktop o de Dot. Las
 * tres se ven como texto y se tocan con las mismas operaciones; lo que no tiene
 * sentido en una (pulsar un botón en un terminal) lo dice en vez de callar.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { KEYS, launch } from '../../stratum-cli/scripts/tui/harness.mjs';
import { freePort, tauriDriver } from '../../stratum-desktop/e2e/harness.mjs';
import { Session } from '../../stratum-desktop/e2e/webdriver.mjs';
import { TARGETS, running } from './build.mjs';
import { FIELD, OUTLINE, RESOLVE } from './page.mjs';
import { termToPng } from './term-image.mjs';

const run = promisify(execFile);
const WINDOWS = process.platform === 'win32';
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Espera a que lo que se ve case (o deje de casar) con `re`. */
async function waitText(read, re, { gone = false, timeout = 20_000, alive = () => true } = {}) {
  const until = Date.now() + timeout;
  let seen = '';
  for (;;) {
    seen = await read();
    if (re.test(seen) !== gone) return;
    if (!alive()) throw new Error(`el proceso terminó esperando ${re}\n${seen}`);
    if (Date.now() > until) throw new Error(`${timeout} ms y ${gone ? 'sigue' : 'no aparece'} ${re}\n${seen}`);
    await sleep(100);
  }
}

// ── La CLI en un terminal ────────────────────────────────────────────────────

export function openTerminal({ root, args = ['chat'], cols, rows, env }) {
  const t = launch({ beside: { root }, args, cols, rows, env });
  const only = (what) => () => {
    throw new Error(`un terminal no tiene ${what}: usa key/type`);
  };
  const ended = () => (t.exited() ? `\n(el proceso terminó con código ${t.exited().exitCode})` : '');
  return {
    kind: 'cli',
    /** Con el prompt en pantalla; lo tecleado antes se pierde. Otra orden (`ps`) no tiene prompt: hasta que calla. */
    async ready() {
      let [seen, since] = ['', Date.now()];
      for (const until = Date.now() + 20_000; Date.now() < until; await sleep(100)) {
        const now = t.screen();
        if (now !== seen) [seen, since] = [now, Date.now()];
        if (t.exited()) return true;
        const quiet = Date.now() - since;
        if (/❯❯/.test(now) ? quiet > 400 : now.trim() && quiet > 3000) return true;
      }
      return false;
    },
    look: async ({ all } = {}) => (all ? t.scrollback() : t.screen()) + ended(),
    async type(text, { into, clear, enter } = {}) {
      if (into) only('campos')();
      if (clear) await t.key('ctrl+u');
      await t.type(text);
      if (enter) {
        await sleep(150);
        await t.key('enter');
      }
    },
    async key(name, times = 1) {
      const known = KEYS[name.toLowerCase()] ?? (/^ctrl\+[a-z]$/i.test(name) ? String.fromCharCode(name.toLowerCase().charCodeAt(5) - 96) : null);
      if (known === null && name.length > 1) {
        throw new Error(`tecla desconocida «${name}» (valen ${Object.keys(KEYS).join(', ')}, ctrl+letra o un carácter)`);
      }
      await t.key(known ?? name, times);
    },
    wait: (re, opts) => waitText(async () => t.screen() + ended(), re, { ...opts, alive: () => !t.exited() }),
    shot: (file) => termToPng(t.cells(), file, root),
    size: async (cols, rows) => t.resize(cols, rows),
    state: () => (t.exited() ? `terminó (${t.exited().exitCode})` : 'abierta'),
    close: () => t.close(),
    click: only('botones'),
    eval: only('página'),
    windows: only('ventanas'),
    window: only('ventanas'),
    console: only('consola'),
  };
}

// ── El driver nativo (Windows) ───────────────────────────────────────────────

const major = (version) => Number(version?.split('.')[0]) || 0;

/** El driver más cercano: el de la versión, o el más nuevo que no la pase. */
export function pickDriver(versions, wanted) {
  const sorted = [...versions].sort((a, b) => b - a);
  return sorted.find((v) => v <= wanted) ?? sorted.at(-1) ?? null;
}

/** `{ path, driver, webview }`; `path: null` deja que tauri-driver lo busque en el PATH. */
export async function nativeDriver() {
  if (process.env.STRATUM_E2E_NATIVE_DRIVER) return { path: process.env.STRATUM_E2E_NATIVE_DRIVER };
  if (!WINDOWS) return { path: null };
  const key = 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  const webview = await run('reg', ['query', key, '/v', 'pv'], { windowsHide: true }).then(
    ({ stdout }) => /REG_SZ\s+(\S+)/.exec(stdout)?.[1],
    () => undefined,
  );
  const dir = join(homedir(), '.stratum-e2e-tools');
  const versions = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((n) => /^v\d+$/.test(n) && existsSync(join(dir, n, 'msedgedriver.exe')))
    .map((n) => Number(n.slice(1)));
  const driver = pickDriver(versions, major(webview) || Infinity);
  return { path: driver ? join(dir, `v${driver}`, 'msedgedriver.exe') : null, driver, webview };
}

// ── Desktop y Dot en su ventana ──────────────────────────────────────────────

const WD_KEYS = {
  enter: '\uE007', esc: '\uE00C', escape: '\uE00C', tab: '\uE004', space: ' ', backspace: '\uE003', delete: '\uE017',
  up: '\uE013', down: '\uE015', left: '\uE012', right: '\uE014', home: '\uE011', end: '\uE010', pageup: '\uE00E', pagedown: '\uE00F',
};
const MODIFIERS = { ctrl: '\uE009', shift: '\uE008', alt: '\uE00A', meta: '\uE03D' };

/** `ctrl+shift+a` → las teclas de WebDriver, modificadores primero. */
export function parseChord(name) {
  const parts = name === '+' ? ['+'] : name.toLowerCase().split('+');
  const last = parts.pop();
  const key = WD_KEYS[last] ?? (last.length === 1 ? (name.length === 1 ? name : last) : null);
  if (key === null || parts.some((p) => !MODIFIERS[p])) throw new Error(`tecla desconocida «${name}»`);
  return [...parts.map((p) => MODIFIERS[p]), key];
}

export async function openWindow({ app, env }) {
  const image = app === 'dot' ? 'stratum-dot' : 'stratum-desktop';
  // Dot es de instancia única en todo el equipo: con el de la persona abierto, el
  // nuestro saldría en el acto y solo traería el suyo al frente.
  if (app === 'dot' && (await running(image)) > 0) {
    throw new Error('ya hay un Stratum Dot abierto (el tuyo o el de otra prueba) y solo cabe uno: ciérralo antes');
  }
  const port = await freePort();
  const args = ['--port', String(port), '--native-port', String(await freePort())];
  const { path } = await nativeDriver();
  if (path) args.push('--native-driver', path);
  const driver = spawn(tauriDriver(), args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  let spawnError = null;
  driver.on('error', (err) => (spawnError = err));
  for (const stream of [driver.stdout, driver.stderr]) stream.on('data', (d) => (log = (log + d).slice(-20_000)));

  let session;
  try {
    session = await Session.create(`http://127.0.0.1:${port}`, TARGETS[app].artifact, 60_000, {
      'ms:loggingPrefs': { browser: 'ALL' },
    });
    await session.waitForElement(app === 'dot' ? '.top' : '.titlebar', { timeout: 30_000 });
  } catch (err) {
    // Una ventana abierta y vacía es un fallo del webview, no del driver: se cuenta lo que hay.
    const seen = await session
      ?.execute('return `${location.href}\\n${document.body?.innerText.slice(0, 2000) || "(ventana vacía)"}`')
      .catch((e) => e.message);
    if (seen) log = `${seen}\n${log}`;
    await session?.close();
    driver.kill();
    throw new Error(`no arrancó ${app}: ${(spawnError ?? err).message}\n--- ventana y tauri-driver ---\n${log}`);
  }

  async function wd(method, path, body) {
    const res = await fetch(`${session.base}/session/${session.id}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.value?.error) throw new Error(`${json.value?.error ?? res.status}: ${json.value?.message ?? path}`);
    return json.value;
  }

  let current = await wd('GET', '/window');
  const handles = () => wd('GET', '/window/handles');
  /** La ventana en la que se estaba, o la primera si se cerró (una confirmación contestada). */
  async function focus() {
    const all = await handles();
    if (all.length === 0) throw new Error(`${app} no tiene ninguna ventana abierta`);
    if (!all.includes(current)) {
      current = all[0];
      await wd('POST', '/window', { handle: current });
    }
    return all;
  }
  async function windows() {
    const all = await focus();
    const list = [];
    for (const handle of all) {
      if (all.length > 1) await wd('POST', '/window', { handle });
      const { title, url } = await session.execute('return { title: document.title, url: location.href }');
      list.push({ handle, title, url, current: handle === current });
    }
    if (all.length > 1) await wd('POST', '/window', { handle: current });
    return list;
  }
  const listed = (list) => list.map((w, i) => `${w.current ? '*' : ' '} ${i + 1}. ${w.title || '(sin título)'} — ${w.url}`).join('\n');

  async function element(script, ...rest) {
    await focus();
    const found = await session.execute(script, ...rest);
    if (found.problem) throw new Error(found.problem);
    return found.el[ELEMENT];
  }
  async function press(keys) {
    await wd('POST', '/actions', {
      actions: [
        {
          type: 'key',
          id: 'teclado',
          actions: [
            ...keys.map((value) => ({ type: 'keyDown', value })),
            ...[...keys].reverse().map((value) => ({ type: 'keyUp', value })),
          ],
        },
      ],
    });
  }
  const bodyText = async () => {
    await focus();
    return session.bodyText();
  };

  return {
    kind: app,
    /** Conectada con `stratumd` (sin él se queda en su pantalla de desconexión, que también se puede mirar). */
    ready: () =>
      session
        .waitFor(
          () =>
            session.execute(
              app === 'dot'
                ? `return document.querySelector('[data-connection]')?.getAttribute('data-connection') === 'connected'`
                : `const t = document.querySelector('#chat-input'); return !!t && !t.disabled`,
            ),
          { timeout: 30_000 },
        )
        .then(
          () => true,
          () => false,
        ),
    async look() {
      const list = await windows();
      const outline = await session.execute(OUTLINE);
      return list.length > 1 ? `${outline}\n\nVentanas (pilot window <n>):\n${listed(list)}` : outline;
    },
    async click(target, { double } = {}) {
      const el = await element(RESOLVE, target, {});
      await (double ? session.doubleClick(el) : session.click(el));
    },
    async type(text, { into, clear, enter } = {}) {
      const el = into ? await element(RESOLVE, into, { editable: true }) : await element(FIELD);
      if (clear) {
        // `clear` de WebDriver no avisa a un campo controlado de React.
        await session.click(el);
        await press(parseChord('ctrl+a'));
        await press(parseChord('backspace'));
      }
      await session.type(el, enter ? text + WD_KEYS.enter : text);
    },
    async key(name, times = 1) {
      await focus();
      for (let i = 0; i < times; i++) await press(parseChord(name));
    },
    wait: (re, opts) => waitText(bodyText, re, opts),
    async shot(file) {
      await focus();
      writeFileSync(file, Buffer.from(await session.screenshot(), 'base64'));
    },
    async eval(script) {
      await focus();
      // Envuelto: un valor con un campo `error` lo tomaría el cliente por un fallo.
      const [value] = await session.execute(
        `return Promise.resolve((function () { ${script}\n })()).then((v) => [v])`,
      );
      return value;
    },
    windows: async () => listed(await windows()),
    async window(which) {
      const list = await windows();
      const re = new RegExp(which, 'i');
      const hit = /^\d+$/.test(which) ? list[Number(which) - 1] : list.find((w) => re.test(`${w.title} ${w.url}`));
      if (!hit) throw new Error(`no hay ventana «${which}»:\n${listed(list)}`);
      current = hit.handle;
      await wd('POST', '/window', { handle: current });
    },
    async size(width, height) {
      await focus();
      await wd('POST', '/window/rect', { width, height });
    },
    /** Lo que la página ha escrito en su consola desde la última vez. */
    async console() {
      const entries = await wd('POST', '/se/log', { type: 'browser' });
      return entries.map((e) => `${e.level} ${e.message}`).join('\n');
    },
    state: () => (driver.exitCode === null ? 'abierta' : 'el driver ha terminado'),
    async close() {
      await session.close();
      driver.kill();
      // Hasta que el proceso no se va, no se puede borrar su HOME ni abrir otro Dot.
      if (app === 'dot') for (let i = 0; i < 25 && (await running(image)) > 0; i++) await sleep(200);
      else await sleep(800);
    },
  };
}
