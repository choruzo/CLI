/**
 * Arnés de la suite E2E (D7, M12): cada `launch()` arranca la app de verdad a
 * través de tauri-driver, con un HOME propio (config, daemon, sesiones,
 * carpetas de conversación y datos del webview aislados de los del usuario) y
 * un servidor OpenAI de mentira (`mock-llm.mjs`).
 *
 * Desde M12 Desktop es un cliente de `stratumd`: el **test** arranca el daemon
 * con la CLI compilada (`stratum daemon start`) antes de abrir la app, y la
 * app conecta por el mecanismo oficial. No lo arranca la app: lo que lanza la
 * app cuelga del driver nativo, y cerrar la app (matar `tauri-driver`) se lo
 * llevaría por delante (la misma trampa que en Stratum Dot).
 *
 * Requisitos: `npm run build` en `stratum-cli/`, `npm run e2e:build` (app de
 * depuración con la feature `e2e`), `tauri-driver` en el PATH o en
 * `~/.cargo/bin`, y el driver nativo: `msedgedriver` de la versión de WebView2
 * en Windows (`STRATUM_E2E_NATIVE_DRIVER` o en el PATH) y `WebKitWebDriver` en
 * Linux.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL, startMockLlm } from './mock-llm.mjs';
import { Session } from './webdriver.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WINDOWS = process.platform === 'win32';

export const APP =
  process.env.STRATUM_E2E_APP ??
  join(ROOT, 'src-tauri', 'target', 'debug', WINDOWS ? 'stratum-desktop.exe' : 'stratum-desktop');

/** La CLI compilada: la que arranca y para el daemon del test. */
export const CLI = process.env.STRATUM_E2E_CLI ?? join(ROOT, '..', 'stratum-cli', 'dist', 'index.js');

export function tauriDriver() {
  const local = join(homedir(), '.cargo', 'bin', WINDOWS ? 'tauri-driver.exe' : 'tauri-driver');
  return existsSync(local) ? local : 'tauri-driver';
}

export function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

/** Config de pruebas: el provider es el mock y nada sale de la máquina. */
export function e2eConfig(baseUrl, extra = {}) {
  return {
    provider: {
      default: 'e2e',
      providers: {
        e2e: { type: 'openai-compatible', baseUrl, apiKey: '', model: MODEL, contextWindow: 16384 },
      },
    },
    memory: { autoExtract: false, embeddingWarmup: false },
    // El daemon lo arranca el test; las sesiones se guardan (M11) para el reinicio.
    daemon: { autoStart: false, persistSessions: true },
    desktop: {
      notifications: { enabled: false },
      globalHotkey: '',
      updates: { autoCheck: false },
      ...extra.desktop,
    },
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'desktop')),
  };
}

/** Un HOME de pruebas que se conserva entre dos `launch` (para reabrir la app). */
export function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'stratum-e2e-'));
  mkdirSync(join(home, '.stratum'), { recursive: true });
  return home;
}

export function configPath(home) {
  return join(home, '.stratum', '.stratumrc.json');
}

export function writeConfig(home, config) {
  writeFileSync(configPath(home), `${JSON.stringify(config, null, 2)}\n`);
}

export function readConfig(home) {
  return JSON.parse(readFileSync(configPath(home), 'utf8'));
}

export function isolatedEnv(home, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    // La app no arranca daemon (lo hace el test) y, si lo necesitara, usaría esta CLI.
    STRATUM_DESKTOP_CLI: CLI,
    STRATUM_DESKTOP_NO_AUTOSTART: '1',
    NO_COLOR: '1',
    ...extra,
  };
  delete env.STRATUM_NO_DAEMON;
  // `node --test` marca a sus hijos como procesos de test: la CLI y el daemon
  // que se lanzan desde aquí no lo son (heredarlo cambia cómo escribe un hijo).
  delete env.NODE_TEST_CONTEXT;
  if (WINDOWS) {
    env.APPDATA = join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(home, 'AppData', 'Local');
    mkdirSync(env.APPDATA, { recursive: true });
    mkdirSync(env.LOCALAPPDATA, { recursive: true });
  } else {
    env.XDG_CONFIG_HOME = join(home, '.config');
    env.XDG_DATA_HOME = join(home, '.local', 'share');
    env.XDG_CACHE_HOME = join(home, '.cache');
  }
  return env;
}

/**
 * La CLI del test, con el HOME aislado. Con plazo: es síncrona, y una que no
 * vuelva deja mudo el fichero entero (ni los plazos del test llegan a saltar).
 */
export function stratum(home, args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: isolatedEnv(home), encoding: 'utf-8', timeout: 60_000 });
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`stratum ${args.join(' ')}: no terminó en 60 s\n${r.stdout}${r.stderr}`);
  return r;
}

/** En la CI, por qué paso va el arranque: si algo se cuelga, el log dice dónde. */
function step(what) {
  if (process.env.STRATUM_E2E_ARTIFACTS) console.log(`[e2e] ${new Date().toISOString()} ${what}`);
}

export const daemonRunning = (home) => stratum(home, ['daemon', 'status']).status === 0;

/** Arranca el daemon del test (si no lo está ya). */
export function startDaemon(home) {
  if (daemonRunning(home)) return;
  const r = stratum(home, ['daemon', 'start']);
  if (r.status !== 0) throw new Error(`stratum daemon start: ${r.stderr || r.stdout}`);
}

export function stopDaemon(home, { force = false } = {}) {
  stratum(home, ['daemon', 'stop', ...(force ? ['--force'] : [])]);
}

/**
 * `stratum ps --json`: lo que ve la CLI (otro cliente del mismo daemon).
 * Asíncrono a propósito: el modelo falso vive en este proceso, y un
 * `spawnSync` lo dejaría sin emitir mientras dura.
 */
export function cliSessions(home) {
  return new Promise((resolvePs, reject) => {
    execFile(process.execPath, [CLI, 'ps', '--json'], { env: isolatedEnv(home) }, (err, stdout) =>
      err ? reject(err) : resolvePs(JSON.parse(stdout).sessions),
    );
  });
}

/**
 * Mata al driver y suelta su salida. Lo que él lanzó (WebKit, D-Bus) puede
 * seguir vivo con ella abierta, y leerla impediría que acabe el proceso del test.
 */
function release(driver) {
  driver.kill();
  driver.stdout.destroy();
  driver.stderr.destroy();
  driver.unref();
}

/** Si 10 s después de cerrar el proceso sigue vivo, dice qué lo retiene (no lo alarga: `unref`). */
let linger;
function reportLinger() {
  linger = setTimeout(() => step(`sigue vivo por: ${process.getActiveResourcesInfo().join(', ')}`), 10_000);
  linger.unref();
}

/**
 * Arranca la app. `config`: objeto a escribir (con `baseUrl` del mock ya
 * dentro) o una función que recibe la `baseUrl`. `daemon: false` no arranca el
 * daemon (para probar la pantalla sin Stratum). Devuelve la sesión y cómo
 * cerrar todo.
 */
export async function launch({ home = makeHome(), config, env = {}, mock, daemon = true } = {}) {
  const llm = mock ?? (await startMockLlm());
  const value = typeof config === 'function' ? config(llm.baseUrl) : (config ?? e2eConfig(llm.baseUrl));
  writeConfig(home, value);
  clearTimeout(linger);
  if (daemon) {
    step('arranca el daemon');
    startDaemon(home);
  }
  const port = await freePort();
  const nativePort = await freePort();
  const args = ['--port', String(port), '--native-port', String(nativePort)];
  if (process.env.STRATUM_E2E_NATIVE_DRIVER) {
    args.push('--native-driver', process.env.STRATUM_E2E_NATIVE_DRIVER);
  }
  const driver = spawn(tauriDriver(), args, {
    env: isolatedEnv(home, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let driverLog = '';
  driver.stdout.on('data', (d) => (driverLog += d));
  driver.stderr.on('data', (d) => (driverLog += d));

  step('abre la app');
  let session;
  try {
    session = await Session.create(`http://127.0.0.1:${port}`, APP);
    // La TitleBar se pinta en cuanto carga el webview; el input, cuando
    // Desktop conecta con el daemon.
    await session.waitForElement('.titlebar', { timeout: 30_000 });
  } catch (err) {
    release(driver);
    if (!mock) await llm.close();
    throw new Error(`No arrancó la app: ${err.message}\n--- tauri-driver ---\n${driverLog}`);
  }

  step('app abierta');
  return {
    session,
    home,
    mock: llm,
    driverLog: () => driverLog,
    /**
     * Cierra la app (la sesión) y el driver. `keepHome` para relanzar sobre el
     * mismo HOME (y entonces el daemon sigue, como sigue al cerrar Desktop).
     */
    async close({ keepHome = false, keepMock = false } = {}) {
      step('cierra la app');
      await saveArtifacts(session, home, driverLog);
      await session.close();
      release(driver);
      await new Promise((r) => setTimeout(r, 800));
      if (!keepHome) {
        step('para el daemon');
        stopDaemon(home, { force: true });
      }
      if (!keepMock && !mock) await llm.close();
      if (!keepHome) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      reportLinger();
    },
  };
}

/**
 * Con `STRATUM_E2E_ARTIFACTS` (la CI), al cerrar cada app se guarda una
 * captura, el log de tauri-driver y los logs de la app y del agente, para
 * diagnosticar un fallo sin poder ver la ventana.
 */
async function saveArtifacts(session, home, driverLog) {
  const root = process.env.STRATUM_E2E_ARTIFACTS;
  if (!root) return;
  const dir = join(root, `${Date.now()}-${basename(home)}`);
  mkdirSync(dir, { recursive: true });
  try {
    const png = await session.screenshot();
    writeFileSync(join(dir, 'screenshot.png'), Buffer.from(png, 'base64'));
  } catch {
    /* sin ventana ya */
  }
  writeFileSync(join(dir, 'tauri-driver.log'), driverLog);
  for (const logs of [
    join(home, '.stratum', 'logs'),
    join(home, '.stratum', 'daemon'),
    join(home, '.local', 'share', 'dev.stratum.desktop', 'logs'),
    join(home, 'AppData', 'Local', 'dev.stratum.desktop', 'logs'),
  ]) {
    if (existsSync(logs)) {
      cpSync(logs, join(dir, 'logs', `${basename(dirname(logs))}-${basename(logs)}`), { recursive: true });
    }
  }
}

/** Espera a que el input esté habilitado: Desktop conectado con el daemon. */
export async function waitForReady(session, timeout = 60_000) {
  return session.waitFor(
    () =>
      session.execute(
        `const t = document.querySelector('#chat-input'); return !!t && !t.disabled;`,
      ),
    { timeout, message: 'el input habilitado (conectado con stratumd)' },
  );
}

/** Escribe un mensaje en el input y lo envía con Enter. */
export async function send(session, text) {
  const input = await session.find('#chat-input');
  await session.click(input);
  await session.type(input, text);
  await session.type(input, '\uE007'); // Enter
}

/** Espera a que no haya turno en marcha (sin botón «Detener»). */
export async function waitForIdle(session, timeout = 60_000) {
  await session.waitFor(async () => !(await session.button('Detener')), {
    timeout,
    message: 'fin del turno',
  });
}
