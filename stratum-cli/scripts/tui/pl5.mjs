// PL5 · ConPTY/xterm, dos clientes reales y un daemon con HOME temporal.
import assert from 'node:assert/strict';
import { plugin } from './pl5-plugin.mjs';
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { randomBytes, scryptSync } from 'node:crypto';
import { join } from 'node:path';
import { launch, sleep } from './harness.mjs';
import { mockConfig, startMockLlm, defaultScript, text, toolCall } from './mock-llm.mjs';

const key = 'aprobador-local-pl5';
const salt = randomBytes(16);
const params = { N: 1 << 15, r: 8, p: 1 };
const hash = scryptSync(key, salt, 32, { ...params, maxmem: 256 * params.N * 8 });
const auth = JSON.stringify({
  version: 1,
  algorithm: 'scrypt',
  ...params,
  salt: salt.toString('hex'),
  hash: hash.toString('hex'),
  createdAt: new Date().toISOString(),
});
const mock = await startMockLlm((req) =>
  req.said.includes('despacio') && req.last.role === 'user'
    ? [...text('Voy a revisar el directorio', 500), ...toolCall('list_directory', { path: '.' })]
    : defaultScript(req),
);
const t = launch({
  config: mockConfig(mock.baseUrl, { daemon: { autoStart: false } }),
  args: ['chat', '--plugin', 'muestra.mjs'],
  files: { 'muestra.mjs': plugin(1), 'victima.txt': 'x' },
  homeFiles: { '.stratum/daemon/approver.json': auth },
  env: { STRATUM_NO_PLUGINS: '0' },
});
const put = (v) => writeFileSync(join(t.project, 'muestra.mjs'), v);
let other;
try {
  await t.waitForBanner();
  await t.submit('primer mensaje');
  await t.waitFor(/Hola desde/);
  await t.waitForIdle();
  await t.submit('/panels');
  await t.waitFor(/Paneles disponibles/);
  await t.waitFor(/Servicios/);
  await t.key('space');
  await t.key('enter');
  await t.waitFor(/archivos|Sin repositorio Git/);
  await t.key('esc', 2);
  await t.waitForIdle();
  await t.submit('/panel pin muestra');
  await t.waitFor(/prueba-1/);
  await t.submit('/layout compact');
  await t.waitFor(/◧ Git/);
  await t.submit('/layout split');
  await t.waitFor(/prueba-1/);
  assert.equal(t.scrollback().split('primer mensaje').length - 1, 1);
  const beforeResize = t.raw().length;
  t.resize(76, 20);
  await t.waitFor(/◧ Git/);
  t.resize(114, 36);
  await t.waitFor(/prueba-1/);
  assert.doesNotMatch(t.raw().slice(beforeResize), /Hola desde el mock/);
  console.log('✓ PL5.2 · selector, panel asíncrono, compact, split y dos cambios de tamaño');
  put(plugin(2));
  await t.submit('/plugins reload muestra');
  await t.waitFor(/prueba-2/);
  put('export default {');
  await t.submit('/plugins reload muestra');
  await t.waitFor(/Se conserva la versión anterior/);
  assert.match(t.screen(), /prueba-2/);
  await t.submit('/plugins errors');
  await t.waitFor(/no se pudo importar/);
  await t.submit('/plugins watch');
  await t.waitFor(/Recarga automática activada/);
  await sleep(300);
  put(plugin(3));
  await t.waitFor(/prueba-3/);
  await t.submit('/plugins watch');
  await t.waitFor(/Recarga automática desactivada/);
  await t.submit('/layout reset');
  await t.waitGone(/prueba-3/);
  await t.submit('segundo mensaje');
  await t.waitForIdle();
  assert.match(mock.requests.at(-1).messages[0].content, /VERSION-3/);
  assert.ok(mock.requests.at(-1).messages.some((m) => m.content === 'primer mensaje'));
  console.log('✓ PL5.1 · recarga individual, rollback, vigilancia e historial');
  await t.submit('/muestra');
  await t.waitFor(/Elige servicio/);
  await t.key('esc');
  await t.waitForIdle();
  await t.submit('/muestra');
  await t.waitFor(/Elige servicio/);
  await t.submit('red');
  await t.waitFor(/Elige opciones/);
  await t.key('down');
  await t.key('space');
  await t.key('enter');
  await t.waitFor(/Cantidad/);
  await t.submit('2');
  await t.waitFor(/Se requieren tres/);
  await t.key('backspace');
  await t.submit('3');
  await t.waitFor(/Nombre completo/);
  await t.submit('Ana');
  await t.waitFor(/Región/);
  await t.key('enter');
  await t.waitFor(/Ver cambios/);
  await t.key('s');
  await t.waitFor(/\+despues/);
  await t.key('enter');
  await t.waitFor(/redis \/ dos \/ 3 \/ true/);
  console.log('✓ PL5.3 · cancelación, búsqueda, multiselección, validación, confirmación y diff');
  const commands = join(t.project, '.stratum', 'commands');
  mkdirSync(commands, { recursive: true });
  writeFileSync(join(commands, 'prlocal.md'), 'Proyecto de prueba');
  await t.submit('/plugins reload');
  await t.waitFor(/Confianza del proyecto/);
  await t.key('n');
  await t.waitFor(/Revisa la nueva huella/);
  await t.submit('/plugins reload');
  await t.waitFor(/Confianza del proyecto/);
  await t.key('s');
  await t.waitForIdle();
  await t.submit('/prlocal');
  await t.waitForIdle();
  assert.match(mock.requests.at(-1).messages.at(-1).content, /Proyecto de prueba/);
  console.log('✓ PL5.1 · denegar y renovar la autorización de comandos locales');
  other = launch({ beside: t, args: ['chat', '--daemon'] });
  await other.waitFor(/Attached to /, 30000);
  await other.submit('borra el fichero');
  await other.waitFor(/victima\.txt/);
  await t.submit('/sessions live');
  await t.waitFor(/waiting.*borra/);
  await t.key('enter');
  await t.waitFor(/I escribir/);
  await t.waitFor(/! pendiente/);
  await t.key('a');
  await t.waitFor(/Aprobación de herramienta/);
  await t.key('n');
  await t.waitFor(/Clave de aprobador/);
  await t.submit(key);
  await t.waitFor(/Solicitud resuelta/);
  assert.ok(!t.raw().includes(key));
  assert.ok(existsSync(join(t.project, 'victima.txt')));
  await t.waitFor(/· idle ·/);
  await t.key('i');
  await t.waitFor(/Nuevo turno/);
  await t.submit('despacio');
  await t.waitFor(/· running ·/);
  await t.key('p');
  await t.waitFor(/· paused ·/, 22000);
  await t.key('r');
  await t.waitFor(/resumed|· running ·/);
  await t.waitFor(/· idle ·/, 25000);
  await t.key('esc');
  await t.waitFor(/Enter abrir/);
  await t.key('esc');
  await t.waitForIdle();
  await t.submit('/quit');
  assert.equal(await t.waitExit(), 0);
  console.log(
    '✓ PL5.4 · stratumd, denegación con clave enmascarada, nuevo turno, pausa y reanudación',
  );
} catch (err) {
  console.error(err);
  other?.shot('Segundo cliente', { last: 10 });
  process.exitCode = 1;
} finally {
  await other?.close();
  if (existsSync(join(t.home, '.stratum', 'daemon', 'endpoint.json'))) {
    const stop = launch({ beside: t, args: ['daemon', 'stop', '--force'] });
    try {
      assert.equal(await stop.waitExit(), 0);
    } finally {
      await stop.close();
    }
  }
  await t.close();
  await mock.close();
}
process.exit(process.exitCode ?? 0);
