import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockLlm, text, toolCall } from '../../stratum-cli/scripts/tui/mock-llm.mjs';
import { cliSessions, e2eConfig, launch, send, waitForIdle, waitForReady } from './harness.mjs';

/**
 * Modo código contra un `stratumd` real: `/init` desde una carpeta sin sesión
 * (la abre, escribe `STRATUM.md` y se ve como un turno), `/mcp reload` con un
 * server que conecta y otro que no, y el panel de subagentes.
 */
const MCP_SERVER = fileURLToPath(new URL('../../stratum-cli/src/tools/mcp/fixtures/test-mcp-server.mjs', import.meta.url));

describe('/init, /mcp reload y subagentes (E2E)', () => {
  let app;
  let mock;
  let project;
  let spawnLog;
  const s = () => app.session;
  const panelText = () => s().execute(`return document.querySelector('.side-panel')?.innerText ?? ''`);
  const spawns = () => readFileSync(spawnLog, 'utf8').trim().split('\n').length;
  const shot = async (name) => {
    const dir = process.env.STRATUM_E2E_SHOTS;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.png`), Buffer.from(await s().screenshot(), 'base64'));
  };

  const script = ({ last, said }) => {
    if (said.includes('subtarea')) {
      return last.role === 'tool' ? text('El fichero dice «version 1».', 20) : toolCall('read_file', { path: 'app.txt' });
    }
    if (last.role === 'tool') return text(said.includes('delega') ? 'Delegado.' : 'Escrito.', 20);
    if (said.includes('create or update')) {
      const focus = said.includes('mira los tests') ? 'los tests' : 'sin foco';
      return toolCall('write_file', { path: 'STRATUM.md', content: `# Proyecto\n\nFoco: ${focus}.\n` });
    }
    if (said.includes('delega')) return toolCall('delegate_task', { task: 'SUBTAREA: lee app.txt', profile: 'general' });
    return text('Vale.', 20);
  };

  before(async () => {
    project = realpathSync(mkdtempSync(join(tmpdir(), 'stratum-e2e-init-')));
    writeFileSync(join(project, 'app.txt'), 'version 1\n');
    spawnLog = join(project, 'spawns.log');
    mock = await startMockLlm(script);
    const server = (name, env) => ({ name, transport: 'stdio', command: process.execPath, args: [MCP_SERVER], env });
    const config = (baseUrl) => {
      const value = e2eConfig(baseUrl, {
        mcp: {
          servers: [server('bueno', { MCP_TEST_SPAWN_LOG: spawnLog }), server('roto', { MCP_TEST_EXIT_ON_START: '1' })],
        },
      });
      value.provider.providers.e2e.model = 'mock-model';
      return value;
    };
    app = await launch({ mock, config, env: { STRATUM_E2E_PICK: project } });
    await waitForReady(app.session);
  });
  after(async () => {
    await app?.close();
    await mock?.close();
    if (project) rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  });

  it('/init abre la sesión en la carpeta elegida y escribe STRATUM.md con el foco', async () => {
    await s().execute(`[...document.querySelectorAll('.mode-switch [role="radio"]')].find((b) => b.textContent.includes('Código')).click()`);
    await s().clickButton('Elegir carpeta…');
    await s().waitForText(project, { timeout: 20_000 });
    await send(s(), '/init mira los tests');
    await s().waitForText('Escrito.', { timeout: 60_000 });
    await waitForIdle(s());
    assert.match(readFileSync(join(project, 'STRATUM.md'), 'utf8'), /Foco: los tests\./);
    // En la conversación se ve lo que escribió la persona, no el prompt del daemon.
    const body = await s().bodyText();
    assert.ok(body.includes('/init mira los tests'), 'se ve el comando');
    assert.ok(!body.includes('Create or update'), 'no se ve el prompt');
    assert.equal((await cliSessions(app.home)).length, 1);
    await shot('10-init');
  });

  it('/mcp reload relanza los servers y dice cuáles no conectaron', async () => {
    const before = spawns();
    await send(s(), '/mcp reload');
    await s().waitForText('1 de 2 servers MCP conectados.', { timeout: 60_000 });
    assert.equal(spawns(), before + 1);
    await s().waitFor(async () => /bueno\s+connected/.test(await panelText()), { timeout: 20_000, message: 'el server en el montaje' });
    const layout = await s().execute(`
      const b = [...document.querySelectorAll('.side-panel button')].find((x) => x.textContent.trim() === 'Recargar');
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      const p = b.closest('.side-panel').getBoundingClientRect();
      return { inside: r.left >= p.left && r.right <= p.right, disabled: b.disabled };
    `);
    assert.deepEqual(layout, { inside: true, disabled: false });
    await shot('11-mcp');
    await s().clickButton('Recargar');
    await s().waitFor(async () => spawns() === before + 2, { timeout: 60_000, message: 'el botón también recarga' });
  });

  it('/subagents enseña el subagente del turno, sus herramientas y lo que entregó', async () => {
    await s().waitFor(
      () => s().execute(`return [...document.querySelectorAll('.side-panel button')].some((x) => x.textContent.trim() === 'Recargar' && !x.disabled)`),
      { timeout: 60_000, message: 'la recarga acaba' },
    );
    await send(s(), 'delega la lectura');
    await s().waitForText('Delegado.', { timeout: 60_000 });
    await waitForIdle(s());
    await send(s(), '/subagents');
    await s().waitFor(async () => /general[\s\S]*SUBTAREA: lee app\.txt[\s\S]*terminado/.test(await panelText()), {
      timeout: 20_000,
      message: 'el subagente terminado',
    });
    await s().execute(`document.querySelectorAll('.subagent-row details').forEach((d) => (d.open = true))`);
    const panel = await panelText();
    assert.match(panel, /1 herramienta/);
    assert.match(panel, /app\.txt\S*\s+hecha/);
    assert.match(panel, /version 1/);
    await shot('12-subagents');
  });
});
