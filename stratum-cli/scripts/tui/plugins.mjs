// PL3–PL4. npm de verdad con un registro local, sin publicar ni descargar
// nada externo. El proyecto y el HOME son exclusivos de esta prueba.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { launch } from './harness.mjs';
import { mockConfig, startMockLlm, text } from './mock-llm.mjs';

const cli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const mock = await startMockLlm(() => text('Recibido del proyecto.'));
const chat = launch({
  config: mockConfig(mock.baseUrl),
  files: {
    '.stratum/commands/localmd.md':
      '---\ndescription: Comprueba un proyecto\n---\nPregunta de prueba $ARGUMENTS',
    '.stratum/plugins/proyecto/index.mjs':
      "export default {id:'proyecto',apiVersion:1,setup(api){api.addPromptBlock({title:'prueba',body:'PROYECTO-AUTORIZADO'})}}",
  },
});
const name = 'stratum-plugin-pruebas';
const pack = join(chat.root, 'package');
const marker = join(chat.root, 'postinstall');
let latest;
const registry = createServer((req, res) => {
  if (req.url === '/' + name) {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        name,
        'dist-tags': { latest: latest.version },
        versions: { [latest.version]: latest.metadata },
      }),
    );
  } else if (req.url === '/pkg.tgz') {
    res.end(latest.bytes);
  } else {
    res.statusCode = 404;
    res.end();
  }
});
const env = {
  HOME: chat.home,
  USERPROFILE: chat.home,
  APPDATA: join(chat.home, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(chat.home, 'AppData', 'Local'),
  STRATUM_NO_PLUGINS: '0',
  npm_config_cache: join(chat.root, 'npm-cache'),
  npm_config_update_notifier: 'false',
  npm_config_fetch_retries: '0',
};
const run = async (...args) =>
  (await execa(process.execPath, [cli, ...args], { cwd: chat.project, env, timeout: 60000 }))
    .stdout;
async function publish(version) {
  const manifest = {
    name,
    version,
    stratum: { apiVersion: 1 },
    scripts: { postinstall: 'node script.cjs' },
  };
  const put = (path, data) => {
    const file = join(pack, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  put('package.json', JSON.stringify(manifest));
  put('script.cjs', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`);
  put('commands/saludo.md', 'Hola $ARGUMENTS ' + version);
  put(
    'skills/ejemplo/SKILL.md',
    '---\nname: ejemplo\ndescription: Prueba de skill\n---\nLee las instrucciones.',
  );
  put('agents/critico.md', '---\ndescription: Prueba de perfil\n---\nRevisa el código.');
  const { stdout } = await execa(
    'npm',
    ['pack', '--ignore-scripts', '--silent', '--pack-destination', chat.root],
    { cwd: pack, env },
  );
  const bytes = readFileSync(join(chat.root, stdout.trim()));
  const dist = {
    tarball: env.npm_config_registry + 'pkg.tgz',
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  };
  latest = { bytes, version, metadata: { ...manifest, dist } };
}
try {
  await chat.waitFor(/Confiar en esta versi/);
  await chat.submit('s');
  await chat.waitForBanner();
  await chat.submit('/localmd superada');
  await chat.waitFor(/Recibido del proyecto/);
  assert.match(mock.requests[0].messages[0].content, /PROYECTO-AUTORIZADO/);
  assert.match(mock.requests[0].messages.at(-1).content, /Pregunta de prueba superada/);
  await chat.waitForIdle();
  for (const action of ['disable', 'enable']) {
    await chat.submit('/plugins ' + action + ' proyecto');
    await chat.waitFor(
      action === 'disable' ? /Plugin proyecto desactivado/ : /Plugin proyecto activado/,
    );
    await chat.submit('/localmd ' + action);
    await chat.waitForIdle();
    assert.equal(
      mock.requests.at(-1).messages[0].content.includes('PROYECTO-AUTORIZADO'),
      action === 'enable',
    );
  }
  await chat.submit('/quit');
  assert.equal(JSON.parse(await run('plugin', 'list', '--json')).loaded[0].id, 'proyecto');
  await run('plugin', 'untrust');
  assert.equal(JSON.parse(await run('plugin', 'list', '--json')).loaded.length, 0);
  assert.equal(
    JSON.parse(await run('plugin', 'list', '--json', '--trust-project-plugins')).loaded[0].id,
    'proyecto',
  );
  assert.equal(JSON.parse(await run('plugin', 'list', '--json')).loaded.length, 0);
  await run('plugin', 'trust');
  assert.equal(JSON.parse(await run('plugin', 'list', '--json')).loaded[0].id, 'proyecto');
  writeFileSync(join(chat.project, '.stratum', 'commands', 'localmd.md'), 'Otro comando');
  assert.equal(JSON.parse(await run('plugin', 'list', '--json')).loaded.length, 0);
  console.log(
    '✓ PL4 · consentimiento en el chat, omisión, revocación, confianza temporal y cambio de huella',
  );
  await new Promise((resolve) => registry.listen(0, '127.0.0.1', resolve));
  env.npm_config_registry = 'http://127.0.0.1:' + registry.address().port + '/';
  await publish('1.0.0');
  assert.match(await run('plugin', 'add', name), /pruebas 1\.0\.0/);
  assert.ok(!existsSync(marker));
  assert.deepEqual(JSON.parse(await run('plugin', 'list', '--json')).loaded[0].commands, [
    '/saludo',
  ]);
  assert.match(await run('agents', 'list'), /critico/);
  assert.match(await run('skills', 'list'), /ejemplo  \[plugin\]/);
  await publish('1.1.0');
  assert.match(await run('plugin', 'update', 'pruebas'), /1\.0\.0 → 1\.1\.0/);
  assert.ok(!existsSync(marker));
  await run('plugin', 'remove', 'pruebas');
  assert.equal(JSON.parse(await run('plugin', 'list', '--json')).loaded.length, 0);
  console.log(
    '✓ PL3 · alta, catálogo, actualización y baja con npm real, sin ejecutar postinstall',
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (registry.listening) await new Promise((resolve) => registry.close(resolve));
  await chat.close();
  await mock.close();
}

// ConPTY deja abierto su canal de control en Windows incluso con el hijo ya
// cerrado. Igual que en los demás escenarios TUI, salir tras el desmontaje.
process.exit(process.exitCode ?? 0);
