import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { startMockLlm, text, toolCall } from '../../stratum-cli/scripts/tui/mock-llm.mjs';
import { e2eConfig, launch, makeHome, send, waitForIdle, waitForReady } from './harness.mjs';
import { nativeWindows } from './native-window.mjs';

/**
 * Desktop resuelve lo que el asistente espera de una persona con las mismas
 * piezas que Stratum Dot (M8/M9): la autoridad de aprobar es otra conexión
 * (`dot_link::approver`), la clave se teclea en una ventana nativa aparte, y
 * lo sensible solo sale si se confirma en otra ventana nativa. Contra un
 * `stratumd` real con `approver.json`.
 *
 *   «guarda la clave» → write_file outputs/.env (ruta sensible: pide aprobación)
 *     → tarjeta bloqueada → Desbloquear (ventana `desktop-unlock`)
 *     → Aprobar → confirmación (ventana `desktop-confirm`) → el fichero existe
 *   + cancelar la confirmación no envía nada; denegar va directo; preguntas
 *   + permitir 10 minutos: no vuelve a preguntar hasta que se revoca
 *   + modo código, entorno que pide su frase: se teclea en la ventana nativa
 */

const KEY = `clave-e2e-${randomBytes(6).toString('hex')}`;
const WRONG = `mala-${randomBytes(6).toString('hex')}`;

/** El `approver.json` que escribe `stratum approvals set-key` (scrypt). */
function approverFile(key) {
  const params = { N: 1 << 15, r: 8, p: 1 };
  const salt = randomBytes(16);
  const hash = scryptSync(key.normalize('NFKC'), salt, 32, { ...params, maxmem: 256 * params.N * 8 });
  return JSON.stringify({
    version: 1,
    algorithm: 'scrypt',
    ...params,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
    createdAt: new Date().toISOString(),
  });
}

const lastTool = (messages) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m.tool_calls?.length) return m.tool_calls.at(-1).function.name;
  }
  return null;
};

const script = ({ messages, last, said }) => {
  if (last.role === 'tool') {
    const out = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
    if (lastTool(messages) === 'question') return text(`Anotado: ${out.includes('producción') ? 'producción' : 'otra'}.`, 30);
    return text(/denied|rejected|not approved|denegad/i.test(out) ? 'No lo he guardado.' : 'Guardado.', 30);
  }
  if (said.includes('pregunta')) {
    return toolCall('question', { questions: [{ question: '¿Qué entorno?', options: ['pruebas', 'producción'] }] });
  }
  if (said.includes('cambia')) return toolCall('write_file', { path: 'nota.txt', content: 'hola\n' });
  if (said.includes('guarda')) return [...text('Lo guardo.', 30), ...toolCall('write_file', { path: 'outputs/.env', content: said.includes('de nuevo') ? 'TOKEN=2\n' : 'TOKEN=1\n' })];
  return text('Vale.', 30);
};

describe('aprobar desde Desktop (E2E, broker nativo y confirmación)', () => {
  let app;
  let mock;
  let main;
  let project;
  const s = () => app.session;

  let win;

  const cardButton = (label) =>
    s().execute(
      `const b = [...document.querySelectorAll('.pending-card button')].find((x) => x.textContent.trim() === arguments[0]);
       return b ? { disabled: b.disabled } : null;`,
      label,
    );
  async function clickInCard(label) {
    const ok = await s().execute(
      `const b = [...document.querySelectorAll('.pending-card button')].find((x) => x.textContent.trim() === arguments[0]);
       if (!b || b.disabled) return false;
       b.setAttribute('data-e2e-target', '1');
       return true;`,
      label,
    );
    assert.ok(ok, `botón «${label}» habilitado en la tarjeta`);
    await s().click(await s().find('[data-e2e-target="1"]'));
    await s().execute(`document.querySelector('[data-e2e-target="1"]')?.removeAttribute('data-e2e-target')`);
  }
  const authority = () => s().execute(`return document.querySelector('.pending-requests__authority')?.getAttribute('data-state') ?? null`);
  const switchMode = (label) =>
    s().execute(
      `[...document.querySelectorAll('.mode-switch [role="radio"]')].find((b) => b.textContent.includes(arguments[0])).click()`,
      label,
    );
  const cards = () => s().execute(`return document.querySelectorAll('.pending-card').length`);

  /** Pulsa `label` en la tarjeta; se abre la confirmación nativa; se confirma (o se cancela) allí. */
  const confirmNative = (label, opts = {}) => win.confirm(() => clickInCard(label), { main, ...opts });

  async function unlock(key, { expectOk = true } = {}) {
    const before = await win.handles();
    await s().clickButton('Desbloquear');
    const handle = await s().waitFor(
      async () => (await win.handles()).find((h) => !before.includes(h)) ?? (before.length > 1 ? before.find((h) => h !== main) : null),
      { timeout: 20_000, message: 'la ventana de desbloqueo' },
    );
    await win.windowTo(handle);
    await s().waitForElement('#key', { timeout: 20_000 });
    assert.equal(await s().execute('return document.title'), 'Desbloquear aprobaciones — Stratum Desktop');
    assert.match(await s().execute('return location.origin'), /desktop-unlock/);
    await win.assertNoIpc();
    await s().execute(`document.getElementById('key').value = ''`);
    await s().type(await s().find('#key'), key);
    assert.equal(await s().execute(`return document.getElementById('key').value`), key);
    await s().clickClosing(await s().find('#submit'));
    return finishUnlock(handle, { expectOk });
  }

  async function finishUnlock(handle, { expectOk }) {
    if (expectOk) {
      await win.gone(handle);
      await win.windowTo(main);
      await s().waitFor(async () => (await authority()) === 'ready', { message: 'desbloqueado' });
      return null;
    }
    await s().waitFor(
      async () => /No se pudo desbloquear/.test(await s().execute(`return document.getElementById('status').textContent`)),
      { timeout: 20_000, message: 'el error de desbloqueo' },
    );
    // El campo no conserva lo tecleado.
    assert.equal(await s().execute(`return document.getElementById('key').value`), '');
    return handle;
  }

  /** La carpeta de la conversación (la única bajo la raíz de Desktop). */
  function conversationDir() {
    const root = join(app.home, '.stratum', 'desktop', 'workspaces');
    const dirs = existsSync(root) ? readdirSync(root) : [];
    assert.equal(dirs.length, 1, `carpetas: ${dirs.join(', ')}`);
    return join(root, dirs[0]);
  }

  before(async () => {
    mock = await startMockLlm(script);
    const home = makeHome();
    mkdirSync(join(home, '.stratum', 'daemon'), { recursive: true });
    writeFileSync(join(home, '.stratum', 'daemon', 'approver.json'), approverFile(KEY));
    // Mismo modelo que anuncia el mock de la CLI.
    const config = (baseUrl) => {
      const value = e2eConfig(baseUrl);
      value.provider.providers.e2e.model = 'mock-model';
      // Todo cambio en este equipo pide teclear su nombre (no aplica al asistente, que va a su carpeta).
      value.environments = { equipo: { match: ['local'], policy: 'confirm-always', confirmation: 'typed' } };
      return value;
    };
    project = realpathSync(mkdtempSync(join(tmpdir(), 'stratum-e2e-proj-')));
    app = await launch({ home, mock, config, env: { STRATUM_E2E_PICK: project } });
    await waitForReady(app.session);
    win = nativeWindows(app.session);
    main = await win.current();
  });
  after(async () => {
    await app?.close();
    await mock?.close();
    if (project) rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  });

  it('bloqueado: la tarjeta se ve y no resuelve; en la principal no hay campo de clave', async () => {
    await send(s(), 'guarda la clave en .env');
    await s().waitForText('Necesita tu aprobación', { timeout: 60_000 });
    assert.equal(await authority(), 'locked');
    assert.deepEqual(await cardButton('Aprobar'), { disabled: true });
    assert.deepEqual(await cardButton('Denegar'), { disabled: true });
    assert.equal(await s().execute(`return document.querySelectorAll('input[type="password"]').length`), 0);
  });

  it('una clave mala no desbloquea; la buena sí, en la ventana nativa', async () => {
    const window = await unlock(WRONG, { expectOk: false });
    // Sin bucles: la página deja volver a probar pasado un momento (el broker espera lo mismo).
    assert.equal(await s().execute(`return document.getElementById('submit').disabled`), true);
    await s().waitFor(async () => !(await s().execute(`return document.getElementById('submit').disabled`)), {
      timeout: 10_000,
      message: 'deja volver a probar',
    });
    await s().type(await s().find('#key'), KEY);
    await s().clickClosing(await s().find('#submit'));
    await finishUnlock(window, { expectOk: true });
  });

  it('cancelar la confirmación no envía nada; confirmar aprueba y el fichero existe', async () => {
    await confirmNative('Aprobar', { cancel: true, expect: [/write_file/, /\.env/] });
    assert.equal(await cards(), 1);
    assert.equal(await s().execute(`return document.querySelectorAll('.pending-card [role="alert"]').length`), 0);
    // Tras cancelar, la puerta espera un segundo antes de abrir otra confirmación.
    await new Promise((r) => setTimeout(r, 1500));
    await confirmNative('Aprobar', { expect: [/Aprobar/] });
    await s().waitFor(async () => (await cards()) === 0, { timeout: 30_000, message: 'la tarjeta se retira' });
    await s().waitForText('Guardado.', { timeout: 30_000 });
    await waitForIdle(s());
    assert.equal(readFileSync(join(conversationDir(), 'outputs', '.env'), 'utf-8'), 'TOKEN=1\n');
  });

  it('denegar va directo, sin ventana de confirmación', async () => {
    await send(s(), 'guarda otra vez');
    await s().waitFor(async () => (await cards()) === 1, { timeout: 60_000, message: 'otra aprobación' });
    const before = await win.handles();
    await clickInCard('Denegar');
    await s().waitForText('No lo he guardado.', { timeout: 30_000 });
    assert.deepEqual(await win.handles(), before);
    await waitForIdle(s());
  });

  it('las preguntas se contestan con su confirmación nativa', async () => {
    await send(s(), 'hazme una pregunta');
    await s().waitForText('¿Qué entorno?', { timeout: 60_000 });
    await s().execute(
      `[...document.querySelectorAll('.pending-card label')].find((l) => l.textContent.includes('producción')).querySelector('input').click()`,
    );
    await confirmNative('Enviar respuestas', { expect: [/Enviar respuestas/, /producción/] });
    await s().waitForText('Anotado: producción.', { timeout: 30_000 });
    await waitForIdle(s());
  });

  it('un entorno que pide su frase: se teclea en la ventana nativa y sin ella no se aprueba', async () => {
    await switchMode('Código');
    await s().clickButton('Elegir carpeta…');
    await s().waitForText(basename(project), { timeout: 20_000 });
    await send(s(), 'cambia la nota');
    await s().waitForText('Pide su frase de confirmación', { timeout: 60_000 });
    assert.equal(await s().execute(`return document.querySelector('.pending-card [data-phrase] code').textContent`), 'local');
    // Ni para la sesión ni durante un rato: de una en una.
    assert.equal(await cardButton('Permitir en esta sesión'), null);
    assert.equal(await cardButton('10 min'), null);
    assert.equal(existsSync(join(project, 'nota.txt')), false);
    await confirmNative('Aprobar', {
      phrase: 'local',
      expect: [/write_file/, /Para aprobar, escribe local/, /equipo/, /se aprueba de una en una/],
      name: 'confirmar-frase',
    });
    await s().waitFor(() => existsSync(join(project, 'nota.txt')), { timeout: 30_000, message: 'el fichero' });
    await waitForIdle(s());
    await switchMode('Chat');
    await s().waitForText('Anotado: producción.', { timeout: 20_000 });
  });

  it('permitir 10 minutos: la ventana dice cuánto y qué, no vuelve a preguntar y se revoca', async () => {
    const saved = join(conversationDir(), 'outputs', '.env');
    const grants = () => s().execute(`return [...document.querySelectorAll('.active-grants li')].map((li) => li.innerText)`);
    await send(s(), 'guarda con permiso');
    await s().waitFor(async () => (await cards()) === 1, { timeout: 60_000, message: 'otra aprobación' });
    await win.shot('tarjeta-concesion');
    await confirmNative('10 min', {
      expect: [/Permitir 10 minutos/, /durante 10 minutos, cada llamada siguiente de write_file/, /Puedes revocarlo antes/],
      reject: [/any target| on local/],
      name: 'confirmar-concesion',
    });
    await s().waitFor(async () => (await cards()) === 0, { timeout: 30_000, message: 'la tarjeta se retira' });
    await waitForIdle(s());
    assert.match((await grants()).join(), /write_file[\s\S]*quedan 10 min/);

    // La siguiente no pregunta: se hace.
    await send(s(), 'guarda de nuevo');
    await s().waitFor(() => readFileSync(saved, 'utf-8') === 'TOKEN=2\n', { timeout: 60_000, message: 'guardado sin preguntar' });
    await waitForIdle(s());
    assert.equal(await cards(), 0);
    await win.shot('concesion-vigente');

    // Revocar va directo; que vuelve a preguntar lo comprueba el caso siguiente.
    const before = await win.handles();
    await s().click(await s().find('.active-grants button'));
    await s().waitFor(async () => (await grants()).length === 0, { message: 'el permiso se retira' });
    assert.deepEqual(await win.handles(), before);
  });

  it('bloquear suelta la autoridad', async () => {
    await send(s(), 'guarda una vez más');
    await s().waitFor(async () => (await cards()) === 1, { timeout: 60_000, message: 'otra aprobación' });
    await s().clickButton('Bloquear');
    await s().waitFor(async () => (await authority()) === 'locked', { message: 'bloqueado' });
    assert.deepEqual(await cardButton('Aprobar'), { disabled: true });
  });
});
