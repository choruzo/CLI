/**
 * Humo de `pilot`: maneja las tres apps solo con sus órdenes, como lo haría un
 * agente. Necesita lo compilado (`pilot build`) y, para Dot, que no haya otro abierto.
 *
 *   node scripts/pilot/smoke.mjs [cli desktop dot]
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PILOT = join(dirname(fileURLToPath(import.meta.url)), 'pilot.mjs');
const LAB = `smoke-${process.pid}`;
const apps = process.argv.length > 2 ? process.argv.slice(2) : ['cli', 'desktop', 'dot'];
for (const app of apps) if (!['cli', 'desktop', 'dot'].includes(app)) throw new Error(`no hay humo para «${app}»`);

/** Una orden de `pilot`: su salida, o un error con lo que dijo. */
const pilot = (...args) =>
  new Promise((done, fail) =>
    execFile(process.execPath, [PILOT, '--lab', LAB, ...args], { encoding: 'utf8', windowsHide: true }, (err, out, complaint) =>
      err ? fail(new Error(`pilot ${args.join(' ')}\n${complaint}`)) : done(out.trimEnd()),
    ),
  );
const field = async (name) => new RegExp(`^${name}\\s+(.+)$`, 'm').exec(await pilot('status'))[1].trim();
const isPng = (file) => readFileSync(file).subarray(1, 4).toString() === 'PNG';

/** La ventana nativa tarda en abrirse: se insiste hasta que se puede cambiar a ella. */
async function windowOf(name, which) {
  for (let i = 0; ; i++) {
    try {
      return await pilot('window', name, which);
    } catch (err) {
      if (i === 20) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

let failed = 0;
async function check(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    console.log(`✓ ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  } catch (err) {
    failed++;
    console.log(`✗ ${name}\n  ${err.message.split('\n').join('\n  ')}`);
  }
}

const REMOVE = process.platform === 'win32' ? 'Remove-Item victima.txt' : 'rm victima.txt';
const files = mkdtempSync(join(tmpdir(), 'pilot-smoke-files-'));
writeFileSync(join(files, 'victima.txt'), 'x\n');

try {
  await pilot('up', '--files', files);
  const project = await field('proyecto');
  const victim = join(project, 'victima.txt');

  if (apps.includes('cli')) {
    await check('cli: conversa, captura y cancela una operación destructiva', async () => {
      await pilot('open', 'cli');
      await pilot('reply', 'Hola desde pilot.', JSON.stringify({ tool: 'exec', args: { command: REMOVE } }), 'No lo toco.');
      await pilot('type', 'cli', 'hola', '--enter');
      await pilot('wait', 'cli', 'Hola desde pilot');
      await pilot('wait', 'cli', '↵ enviar');
      assert.ok(isPng(await pilot('shot', 'cli')));
      await pilot('type', 'cli', 'limpia', '--enter');
      await pilot('wait', 'cli', 'Operación destructiva');
      await pilot('key', 'cli', 'n');
      await pilot('wait', 'cli', 'No lo toco');
      assert.ok(existsSync(victim));
      assert.match(await pilot('requests'), /user: limpia/);
      await pilot('close', 'cli');
    });
  }

  if (apps.includes('desktop')) {
    await check('desktop: conversa por nombre y por referencia, y enseña su consola', async () => {
      await pilot('open', 'desktop');
      await pilot('reply', 'Hola desde pilot.');
      await pilot('type', 'desktop', 'buenas', '--into', 'Mensaje para el asistente', '--enter');
      await pilot('wait', 'desktop', 'Hola desde pilot');
      const ref = /\[(e\d+)\] button "Nueva"/.exec(await pilot('look', 'desktop'))[1];
      await pilot('click', 'desktop', ref);
      await pilot('wait', 'desktop', '¿En qué puedo ayudarte\\?');
      await pilot('type', 'desktop', 'uno', '--into', 'Mensaje para el asistente');
      const after = await pilot('type', 'desktop', 'dos', '--into', 'Mensaje para el asistente', '--clear', '--look');
      assert.match(after, /textbox "Mensaje para el asistente" = "dos"/);
      assert.equal(await pilot('eval', 'desktop', 'console.warn("marca"); return { error: 1 }'), '{\n  "error": 1\n}');
      assert.match(await pilot('console', 'desktop'), /marca/);
      await assert.rejects(pilot('click', 'desktop', 'e'), /elige por referencia/);
      assert.ok(isPng(await pilot('shot', 'desktop')));
    });
  }

  if (apps.includes('dot')) {
    await check('dot: aprueba lo que pide la CLI, con desbloqueo y confirmación nativa', async () => {
      await Promise.all([pilot('open', 'dot'), pilot('open', 'cli', '--as', 'par')]);
      await pilot('reply', JSON.stringify({ tool: 'exec', args: { command: REMOVE } }), 'Listo, borrado.');
      await pilot('type', 'par', 'limpia', '--enter');
      await pilot('wait', 'par', 'Operación destructiva');
      await pilot('click', 'dot', 'Approval Center');
      await pilot('wait', 'dot', 'Approval required');
      await assert.rejects(pilot('click', 'dot', 'Approve'), /deshabilitado/);
      await pilot('click', 'dot', 'Unlock approvals');
      await windowOf('dot', 'unlock');
      await pilot('type', 'dot', await field('aprobador'), '--enter');
      await pilot('wait', 'dot', 'Unlocked:');
      await pilot('click', 'dot', 'Approve');
      await windowOf('dot', 'confirm');
      await pilot('wait', 'dot', 'Remove-Item|rm victima');
      assert.ok(existsSync(victim), 'nada se ejecuta antes de confirmar');
      // El botón se activa un momento después de abrirse la ventana.
      for (let i = 0; /button "Approve".*disabled/.test(await pilot('look', 'dot')) && i < 20; i++);
      await pilot('click', 'dot', 'Approve');
      await pilot('wait', 'par', 'Listo, borrado');
      assert.ok(!existsSync(victim));
      assert.ok(isPng(await pilot('shot', 'dot')));
    });
  }
} finally {
  await check('down: apaga y no deja nada', async () => {
    const home = await field('HOME');
    assert.equal(await pilot('down'), 'apagado');
    assert.ok(!existsSync(dirname(home)));
  });
  rmSync(files, { recursive: true, force: true });
}
process.exitCode = failed === 0 ? 0 : 1;
