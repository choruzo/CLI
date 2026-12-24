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
 */

const SECRET = 'sk-e2e-no-debe-verse';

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
          tools: { confirmDestructive: false },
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
  });
});
