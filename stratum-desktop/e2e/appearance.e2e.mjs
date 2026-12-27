import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, e2eConfig, send, waitForReady, waitForIdle } from './harness.mjs';
import { GREETING, MODEL } from './mock-llm.mjs';

test('Desktop carga el chat y el editor por demanda y conserva el tema', async () => {
  const app = await launch({
    config(url) {
      const config = e2eConfig(url);
      config.provider.providers.e2e.models = { [MODEL]: { reasoningEffort: 'high' } };
      return config;
    },
  });
  const s = app.session;
  const capture = async (name) => {
    const dir = process.env.STRATUM_E2E_ARTIFACTS;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name + '.png'), Buffer.from(await s.screenshot(), 'base64'));
  };
  const open = async () => {
    await s.clickButton('Ajustes (Ctrl+,)');
    await s.waitForElement('.appearance select');
  };
  try {
    await waitForReady(s);
    await send(s, 'Hola');
    await s.waitForText(GREETING, { timeout: 60_000 });
    await waitForIdle(s);
    await s.waitForElement('.message--agent .markdown p');
    for (const mode of ['light', 'dark']) {
      await open();
      if (mode === 'dark') assert.equal(await s.execute("return document.querySelector('.appearance select').value"), 'light');
      await s.execute(`
        const select = document.querySelector('.appearance select');
        select.value = arguments[0];
        select.dispatchEvent(new Event('change', { bubbles: true }));
      `, mode);
      await s.waitFor(() => s.execute('return document.documentElement.style.colorScheme === arguments[0]', mode));
      const row = '.settings-field[data-path="provider.providers.e2e.models"]';
      await s.waitForElement(row, { timeout: 45_000 });
      await capture('settings-' + mode);
      await s.execute(`
        const row = document.querySelector(arguments[0]);
        row.closest('details').open = true;
        row.querySelector('[aria-label="Editar e2e-model"]').click();
        row.scrollIntoView({block:'center', behavior:'instant'});
      `, row);
      const values = await s.execute(`
        const row = document.querySelector(arguments[0]);
        return [...row.querySelectorAll('select')].map(e => e.value);
      `, row);
      assert.ok(values.includes('high'));
      await capture('model-' + mode);
      await s.click(await s.find('.settings__header button[aria-label="Cerrar"]'));
      await s.waitFor(() => s.execute("return !document.querySelector('.appearance')"));
      await capture('chat-' + mode);
    }
  } finally {
    await app.close();
  }
});
