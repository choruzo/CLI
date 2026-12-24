/**
 * Las ventanas nativas de Desktop (desbloqueo y confirmación) vistas desde
 * WebDriver: son otra ventana de la misma app, así que se cambia a ella, se
 * comprueba y se vuelve a la principal.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function nativeWindows(session) {
  /** Peticiones de ventanas (W3C): el cliente mínimo no las trae. */
  async function wd(method, path, body) {
    const res = await fetch(`${session.base}/session/${session.id}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.value?.error) throw new Error(`${method} ${path}: ${json.value?.error ?? res.status}`);
    return json.value;
  }
  const handles = () => wd('GET', '/window/handles');
  const current = () => wd('GET', '/window');
  const windowTo = (handle) => wd('POST', '/window', { handle });
  const newWindow = (before) =>
    session.waitFor(async () => (await handles()).find((h) => !before.includes(h)) ?? null, {
      timeout: 20_000,
      message: 'una ventana nueva',
    });
  const gone = (handle) =>
    session.waitFor(async () => !(await handles()).includes(handle), {
      timeout: 20_000,
      message: 'la ventana se cierra',
    });

  /** En la ventana nativa no hay IPC: ningún `desktop_*` se atiende. */
  async function assertNoIpc() {
    const invoked = await session.execute(`
      const ipc = window.__TAURI_INTERNALS__;
      if (!ipc) return 'no-ipc';
      const tries = [['desktop_approver_status', {}], ['desktop_approve', { sessionId: 'x', approvalId: 'y', forSession: false }]];
      return Promise.all(tries.map(([cmd, args]) => ipc.invoke(cmd, args).then(() => cmd + ':ok', () => cmd + ':denied')));
    `);
    assert.ok(invoked === 'no-ipc' || invoked.every((r) => r.endsWith(':denied')), JSON.stringify(invoked));
  }

  /**
   * Nada se sale de la ventana: ni texto cortado a lo ancho, ni los botones
   * fuera de la vista (con la página en su sitio o desplazándose hasta ellos).
   */
  async function assertLayout() {
    const box = await session.execute(`
      const ok = document.getElementById('ok');
      ok.scrollIntoView({ block: 'nearest' });
      const r = ok.getBoundingClientRect();
      const result = {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        visible: r.width > 0 && r.top >= 0 && r.bottom <= innerHeight + 1 && r.left >= 0 && r.right <= innerWidth + 1,
      };
      scrollTo(0, 0);
      return result;
    `);
    assert.ok(box.overflow <= 1, `la confirmación se sale ${box.overflow} px a lo ancho`);
    assert.ok(box.visible, 'el botón de confirmar se puede ver entero');
  }

  /** Con `STRATUM_E2E_SHOTS`, una captura de la ventana en la que se está. */
  async function shot(name) {
    const dir = process.env.STRATUM_E2E_SHOTS;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.png`), Buffer.from(await session.screenshot(), 'base64'));
  }

  /**
   * `open` abre la confirmación nativa; aquí se comprueba y se confirma (o se
   * cancela). `phrase`: lo que hay que teclear, y antes, que sin ella no deja.
   */
  async function confirm(open, { main, expect = [], reject = [], cancel = false, phrase, name } = {}) {
    const before = await handles();
    await open();
    const handle = await newWindow(before);
    await windowTo(handle);
    await session.waitForElement('#ok', { timeout: 20_000 });
    assert.match(await session.execute('return location.origin'), /desktop-confirm/);
    await assertNoIpc();
    await session.waitFor(
      async () => (await session.execute(`return document.getElementById('facts').innerText`)).length > 0,
      { message: 'lo que hay que confirmar' },
    );
    const body = await session.execute('return document.body.innerText');
    for (const pattern of expect) assert.match(body, pattern);
    for (const pattern of reject) assert.doesNotMatch(body, pattern);
    // El foco empieza en Cancelar, nunca en confirmar.
    assert.equal(await session.execute('return document.activeElement?.id'), 'cancel');
    await assertLayout();
    if (name) await shot(name);
    const okDisabled = () => session.execute(`return document.getElementById('ok').disabled`);
    if (cancel) {
      await session.clickClosing(await session.find('#cancel'));
    } else {
      if (phrase !== undefined) {
        const field = await session.find('#phrase');
        await session.type(field, `${phrase}x`);
        // Pasada la espera mínima, una frase que no es la suya sigue sin dejar.
        await new Promise((r) => setTimeout(r, 1500));
        assert.equal(await okDisabled(), true, 'con otra frase no se puede confirmar');
        await session.type(field, '\uE003'); // Retroceso: queda la buena
      }
      await session.waitFor(async () => !(await okDisabled()), { timeout: 10_000, message: 'deja confirmar' });
      await session.clickClosing(await session.find('#ok'));
    }
    await gone(handle);
    await windowTo(main);
  }

  return { handles, current, windowTo, newWindow, gone, assertNoIpc, shot, confirm };
}
