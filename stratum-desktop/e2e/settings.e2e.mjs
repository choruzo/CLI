import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { e2eConfig, launch, readConfig, waitForReady } from './harness.mjs';
import { nativeWindows } from './native-window.mjs';

/**
 * Ajustes contra la CLI real: lo escribe `stratum config set|unset --global` y
 * lo sensible pasa por la ventana de confirmación nativa.
 *
 *   nivel A (vueltas por turno) → se restablece al momento
 *   nivel B (una guarda) → confirmación: cancelar no escribe, confirmar sí
 *   quitar un provider → confirmación; el de por defecto, con otros, no se deja
 *   listas y mapas → de elemento en elemento, confirmando; lo que protege, solo a más
 */

const SECRET = 'sk-e2e-no-debe-verse';
const HIDDEN = 'literal-e2e-tapado';

describe('Ajustes: restablecer y quitar un provider (E2E)', () => {
  let app;
  let main;
  let win;
  const s = () => app.session;

  const row = (path) => `.settings-field[data-path="${path}"]`;
  const inRow = (path, script) => s().execute(`const el = document.querySelector(arguments[0]); ${script}`, row(path));
  async function clickCss(css) {
    const el = await s().waitForElement(css);
    await s().execute(`document.querySelector(arguments[0]).scrollIntoView({ block: 'center' })`, css);
    await s().click(el);
  }
  const removeButton = (alias) => `[aria-label="Quitar el provider ${alias}"]`;
  /** Tras cancelar, la puerta espera un momento antes de abrir otra confirmación. */
  const cooldown = () => new Promise((r) => setTimeout(r, 1500));

  before(async () => {
    app = await launch({
      config: (baseUrl) => {
        const value = e2eConfig(baseUrl, {
          agent: { maxIterations: 7 },
          tools: {
            confirmDestructive: false,
            redaction: { extraPatterns: [{ value: HIDDEN, reason: 'cliente' }] },
          },
          environments: { produccion: { match: ['ssh:prod'], tier: 'production' } },
        });
        value.provider.providers.viejo = {
          type: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:9/v1',
          apiKey: SECRET,
          model: 'antiguo',
        };
        return value;
      },
    });
    await waitForReady(app.session);
    win = nativeWindows(app.session);
    main = await win.current();
    await s().clickButton('Ajustes (Ctrl+,)');
    await s().waitForElement(removeButton('viejo'), { timeout: 30_000 });
  });
  after(async () => {
    await app?.close();
  });

  it('un ajuste libre se restablece al momento y vuelve a decir «por defecto»', async () => {
    const path = 'agent.maxIterations';
    assert.equal(readConfig(app.home).agent.maxIterations, 7);
    await clickCss(`${row(path)} .settings-reset`);
    await s().waitFor(() => inRow(path, `return el.innerText.includes('por defecto') && !el.querySelector('.settings-reset')`), {
      message: 'el valor por defecto',
    });
    assert.equal(readConfig(app.home).agent?.maxIterations, undefined);
    assert.equal((await win.handles()).length, 1, 'sin ventana de confirmación');
  });

  it('una guarda se restablece solo si se confirma en la ventana nativa', async () => {
    const path = 'tools.confirmDestructive';
    const reset = () => clickCss(`${row(path)} .settings-reset`);
    const expect = [/tools\.confirmDestructive/, /Confirmar lo destructivo/, /\(por defecto\)/];
    await win.confirm(reset, { main, cancel: true, expect, name: 'ajustes-restablecer' });
    assert.equal(readConfig(app.home).tools.confirmDestructive, false);
    await cooldown();
    await win.confirm(reset, { main, expect });
    await s().waitFor(() => inRow(path, `return !el.querySelector('.settings-reset')`), { message: 'restablecido' });
    assert.equal(readConfig(app.home).tools?.confirmDestructive, undefined);
  });

  it('el provider por defecto no se deja quitar; otro sí, confirmando y sin enseñar su clave', async () => {
    assert.equal(await s().execute(`return document.querySelector(arguments[0]).disabled`, removeButton('e2e')), true);
    await win.confirm(() => clickCss(removeButton('viejo')), {
      main,
      expect: [/Quitar el provider «viejo»/, /127\.0\.0\.1:9/, /Se borran su dirección/],
      reject: [new RegExp(SECRET)],
      name: 'ajustes-quitar-provider',
    });
    await s().waitFor(async () => (await s().findAll(removeButton('viejo'))).length === 0, { message: 'sin su ficha' });
    const { provider } = readConfig(app.home);
    assert.deepEqual(Object.keys(provider.providers), ['e2e']);
    assert.equal(provider.default, 'e2e');
    await cooldown();
  });

  /** Escribe en un campo de la fila como lo haría una persona. */
  async function type(css, text) {
    await clickCss(css);
    await s().type(await s().waitForElement(css), text);
  }
  const saved = (path) =>
    s().waitFor(() => inRow(path, `return el.innerText.includes('Guardado')`), { message: `${path} guardado` });

  it('un host se añade confirmando, y solo ese; uno mal escrito ni pregunta', async () => {
    const path = 'tools.webFetch.allowHosts';
    const input = `${row(path)} .settings-list__add input`;
    const add = `${row(path)} .settings-list__add button`;
    await type(input, 'http://x');
    await clickCss(add);
    await s().waitFor(() => inRow(path, `return el.innerText.includes('Escribe un host')`), { message: 'el motivo' });
    assert.equal((await win.handles()).length, 1);
    await s().execute(`const i = document.querySelector(arguments[0]); i.focus(); i.select();`, input);
    await s().type(await s().waitForElement(input), 'localhost:3000');
    await win.confirm(() => clickCss(add), {
      main,
      expect: [/tools\.webFetch\.allowHosts/, /Añadir «localhost:3000»/, /red local/],
      name: 'ajustes-lista',
    });
    await saved(path);
    assert.deepEqual(readConfig(app.home).tools.webFetch.allowHosts, ['localhost:3000']);
    await cooldown();
  });

  it('un comando vigilado solo ofrece endurecerse', async () => {
    const path = 'tools.guardedCommands';
    const select = `${row(path)} [data-guard="gitPush"] select`;
    const options = await s().execute(`return [...document.querySelector(arguments[0]).options].map((o) => o.value)`, select);
    assert.deepEqual(options, ['confirm', 'confirm-always', 'block']);
    const block = () =>
      s().execute(
        `const el = document.querySelector(arguments[0]);
         el.scrollIntoView({ block: 'center' });
         Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, 'block');
         el.dispatchEvent(new Event('change', { bubbles: true }));`,
        select,
      );
    await win.confirm(block, { main, expect: [/git push: confirmar/, /git push: bloquear/], name: 'ajustes-guardas' });
    await saved(path);
    assert.deepEqual(readConfig(app.home).tools.guardedCommands, { gitPush: 'block' });
    await cooldown();
    // Aunque el webview lo pida a mano, aflojar no llega ni a preguntar.
    const refused = await s().execute(`
      return window.__TAURI_INTERNALS__
        .invoke('desktop_settings_set', { path: 'tools.guardedCommands', value: { guard: 'gitPush', action: 'allow' } })
        .then(() => 'ok', (e) => e.message);
    `);
    assert.match(refused, /solo se endurece/);
    assert.equal((await win.handles()).length, 1);
  });

  it('un texto que se oculta no se enseña nunca, ni el nuevo ni los que había', async () => {
    const path = 'tools.redaction.extraPatterns';
    const fresh = 'otro-literal-e2e';
    await type(`${row(path)} .settings-input--secret`, fresh);
    await type(`${row(path)} input:not(.settings-input--secret)`, 'proyecto');
    await win.confirm(() => clickCss(`${row(path)} .settings-list__add button`), {
      main,
      expect: [/\[redacted: proyecto\]/, /no se muestra/],
      reject: [new RegExp(fresh), new RegExp(HIDDEN)],
      name: 'ajustes-redaccion',
    });
    await saved(path);
    const page = await s().execute(`
      const inputs = [...document.querySelectorAll('input')].map((i) => i.value).join(' ');
      return window.__TAURI_INTERNALS__.invoke('desktop_settings_get').then((v) => document.body.innerText + inputs + JSON.stringify(v));
    `);
    assert.ok(!page.includes(HIDDEN) && !page.includes(fresh));
    assert.deepEqual(readConfig(app.home).tools.redaction.extraPatterns, [
      { value: HIDDEN, reason: 'cliente' },
      { value: fresh, reason: 'proyecto' },
    ]);
    await cooldown();
  });

  it('la visión de un modelo con puntos y barras se declara desde su provider', async () => {
    const path = 'provider.providers.e2e.models';
    await clickCss('[aria-label="Provider e2e"] .settings-advanced > summary');
    await type(`${row(path)} input[aria-label$=": modelo"]`, 'org/qwen3.6:9b');
    await type(`${row(path)} input[aria-label$="ventana de contexto"]`, '8192');
    await win.confirm(() => clickCss(`${row(path)} .settings-list__add button`), {
      main,
      expect: [/Ajustes por modelo · e2e/, /org\/qwen3\.6:9b: ventana de 8192 tokens/],
      name: 'ajustes-modelo',
    });
    await saved(path);
    assert.deepEqual(readConfig(app.home).provider.providers.e2e.models['org/qwen3.6:9b'], { contextWindow: 8192 });
    await cooldown();
  });

  it('un entorno no se queda sin destinos', async () => {
    const path = 'environments.produccion.match';
    await clickCss(`${row(path)} .settings-list button`);
    await s().waitFor(() => inRow(path, `return el.innerText.includes('al menos un destino')`), { message: 'el motivo' });
    assert.deepEqual(readConfig(app.home).environments.produccion.match, ['ssh:prod']);
  });

  it('las listas caben en su columna', async () => {
    for (const [name, path] of [
      ['ajustes-herramientas', 'tools.guardedCommands'],
      ['ajustes-herramientas-2', 'tools.redaction.extraPatterns'],
      ['ajustes-modelos', 'provider.providers.e2e.models'],
      ['ajustes-entorno', 'environments.produccion.match'],
    ]) {
      const over = await inRow(path, `
        el.scrollIntoView({ block: 'center' });
        const box = el.getBoundingClientRect();
        return [...el.querySelectorAll('*')].filter((c) => c.getBoundingClientRect().right > box.right + 1).length;
      `);
      assert.equal(over, 0, path);
      await win.shot(name);
    }
  });
});
