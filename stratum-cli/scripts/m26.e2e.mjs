// Windows, desde stratum-cli: node --import tsx scripts/m26.e2e.mjs
// Dot y caja reales. Solo se simulan las respuestas de Telegram y del proveedor.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';

import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { execa } from 'execa';

import { mockConfig, startMockLlm, text, toolCall } from './tui/mock-llm.mjs';

const app = resolve('../stratum-dot/target/debug/stratum-dot.exe');
const dropScript = resolve('scripts/m26-drop.ps1');
const cli = resolve('dist/index.js');
const version = JSON.parse(readFileSync('package.json')).version;
assert.equal(process.platform, 'win32');
for (const path of [app, cli]) assert.ok(path && existsSync(path), 'Check Dot and CLI');
await execa('powershell.exe', [
  '-NoProfile',
  '-Command',
  'if(Get-Process stratum-dot -ErrorAction SilentlyContinue){exit 1}',
]);
const image = process.env.STRATUM_E2E_BOX_IMAGE ?? 'stratum-m26-verify:22';
const dockerHost = (
  await execa('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
).stdout;
assert.ok(dockerHost.startsWith('npipe:'), 'Use a local Docker engine');
const code = () => randomBytes(6).toString('hex');
const name = 'm26-' + code();
const home = mkdtempSync(join(tmpdir(), 'stratum-m26-'));
const root = join(home, '.stratum');
const dir = join(root, 'daemon');
const exchange = join(root, 'companion', 'exchange');
const sessions = join(dir, 'sessions');
const env = process.env;
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'roaming'),
  LOCALAPPDATA: join(home, 'local'),
  DOCKER_HOST: dockerHost,
  DOCKER_CONFIG: join(home, '.docker'),
  STRATUM_DOT_CLI: cli,
  STRATUM_NO_PLUGINS: '1',
  NO_COLOR: '1',
});
delete env.DOCKER_CONTEXT;
env.WEBVIEW2_USER_DATA_FOLDER = join(home, 'webview');
delete env.STRATUM_NO_DAEMON;
assert.equal(homedir(), home);
for (const path of [env.APPDATA, env.LOCALAPPDATA, dir]) mkdirSync(path, { recursive: true });

const { Stratumd } = await import('../src/daemon/daemon.ts');
const { BoxManager } = await import('../src/box/manager.ts');
const { loadConfig } = await import('../src/config/loader.ts');
const { HttpTelegramApi } = await import('../src/channels/telegram/api.ts');
const { writeTelegramFile, TELEGRAM_SCHEMA_VERSION } =
  await import('../src/channels/telegram/store.ts');

async function until(label, probe, ms = 40000) {
  const end = Date.now() + ms;
  do {
    const result = await probe();
    if (result) return result;
    await sleep(150);
  } while (Date.now() < end);
  throw new Error('Timeout: ' + label);
}

// El guion no conoce los códigos. La respuesta se construye solo con stdout de exec.
const calls = [];
const mock = await startMockLlm(({ said, last }) => {
  if (said.startsWith('you maintain the structured memory')) return text('{"items":[]}');
  if (said.startsWith('you keep the running summary')) return text('Document test finished.');
  if (last.role === 'tool') {
    const found = /M26-([a-f0-9]{12})/.exec(last.content);
    if (!found) console.error('Unexpected tool output:', String(last.content).slice(0, 300));
    return text(found ? 'Leído ' + found[1] : 'Error de lectura');
  }
  const path = /\[document: (\/exchange\/document-[a-f0-9-]+\.(?:pdf|docx))\]/.exec(said)?.[1];
  if (!path) return text('No document');
  calls.push(path);
  return toolCall('exec', { command: 'stratum-read ' + path, target: 'container:' + name });
});

// Transporte simulado en el límite HTTP de Telegram. El parseo, la autorización,
// la descarga y el envío de respuestas los hace el canal real.
const updates = [],
  sent = [],
  downloaded = [],
  files = new Map();
let sequence = 1;
function sendFile(id, bytes, size = bytes.length, userId = 42) {
  files.set(id, bytes);
  const message_id = sequence++;
  updates.push({
    update_id: message_id,
    message: {
      message_id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: 'private' },
      from: { id: userId, first_name: 'M26', is_bot: false },
      caption: 'Lee el código del documento',
      document: { file_id: id, file_size: size, file_name: id + '.docx' },
    },
  });
}
async function transport(url, init) {
  const path = new URL(url).pathname;
  const method = path.split('/').at(-1);
  const body = JSON.parse(init.body ?? '{}');
  const ok = (result) => Response.json({ ok: true, result });
  if (path.startsWith('/file/')) {
    downloaded.push(method);
    return new Response(files.get(method));
  }
  switch (method) {
    case 'getMe':
      return ok({ id: 777, first_name: 'Test', username: 'test_bot', is_bot: true });
    case 'getUpdates':
      await sleep(100);
      return ok(updates.splice(0));
    case 'getFile':
      return ok({ file_path: 'docs/' + body.file_id, file_size: files.get(body.file_id).length });
    case 'sendMessage':
      sent.push(body);
      return ok({ message_id: sequence++ });
    case 'sendChatAction':
      return ok(true);
    default:
      throw new Error('Unexpected Telegram method');
  }
}

let daemon, box, dot;
const liveSessions = () => readdirSync(sessions).filter((f) => f.startsWith('sess_'));
try {
  console.log('Isolated test', name);
  const config = mockConfig(mock.baseUrl, {
    box: { name, image, runtime: 'docker', enabled: true, network: false },
    channels: { telegram: { enabled: true } },
  });
  writeFileSync(join(root, '.stratumrc.json'), JSON.stringify(config));
  writeTelegramFile(dir, {
    schemaVersion: TELEGRAM_SCHEMA_VERSION,
    token: '123456789:' + 'A'.repeat(35),
    bot: { id: 777, username: 'test_bot' },
    updatedAt: new Date().toISOString(),
    paired: [{ userId: 42, chatId: 42, name: 'Test', pairedAt: new Date().toISOString() }],
  });
  const global = loadConfig(home);
  const manager = new BoxManager({ config: global.box });
  assert.equal(manager.exchangeDir, exchange);
  const before = await manager.status();
  assert.equal(before.state, 'absent', before.reason);
  box = manager;
  assert.equal((await box.start()).state, 'running');
  daemon = await Stratumd.start({
    config: global,
    version,
    env: { ...env },
    box,
    sessionsDir: sessions,
    health: null,
    channels: {
      api: (token) => new HttpTelegramApi({ token, fetch: transport }),
      sendIntervalMs: 0,
    },
  });
  console.log('Daemon ready, box running offline');
  const tgCode = code(),
    dotCode = code();
  const result = await execa(
    'docker',
    [
      'run',
      '--rm',
      '-i',
      '--network',
      'none',
      '--entrypoint',
      'python3',
      image,
      '-',
      '--fixtures',
      tgCode,
      dotCode,
    ],
    { input: readFileSync('scripts/test-documents.py') },
  );
  const [docx, pdf] = result.stdout.split(/\r?\n/).map((x) => Buffer.from(x, 'base64'));
  const localFile = join(home, 'Resumen prueba M26.pdf');
  writeFileSync(localFile, pdf);
  const secondFile = join(home, 'Factura privada M26.docx');
  writeFileSync(secondFile, docx);
  sendFile('unpaired', docx, docx.length, 73);
  sendFile('too-large', docx, 10485761);
  await until('Telegram rejects oversized document', () =>
    sent.some((m) => m.text.includes('10 MiB')),
  );
  assert.deepEqual(downloaded, []);
  assert.equal(calls.length, 0);
  sendFile('invoice', docx);
  await until('Telegram response from actual tool', () =>
    sent.some((m) => m.chat_id === 42 && m.text.includes(tgCode)),
  );
  assert.deepEqual(downloaded, ['invoice']);
  assert.equal(calls.length, 1);
  assert.deepEqual(readFileSync(join(exchange, calls[0].split('/').at(-1))), docx);
  assert.equal(liveSessions().length, 1);
  const [first] = liveSessions();
  assert.ok(first);
  console.log(
    'PASS Telegram: unpaired and >10 MiB blocked before download, DOCX → exec → reply',
    tgCode,
    first,
  );
  if (env.STRATUM_E2E_SHOTS) mkdirSync(env.STRATUM_E2E_SHOTS, { recursive: true });
  dot = execa(app, [], { cwd: home, reject: false, windowsHide: false });
  await execa(
    'powershell.exe',
    ['-NoProfile', '-STA', '-File', dropScript, localFile, String(dot.pid), tgCode, dotCode, secondFile],
    { cwd: home, timeout: 130000, windowsHide: true, stdout: 'inherit' },
  );
  await until('Dot reply mirrored to Telegram', () =>
    sent.some((m) => m.chat_id === 42 && m.text.includes(dotCode)),
  );
  assert.equal(calls.length, 2);
  const added = readdirSync(exchange).filter((file) => !calls.includes('/exchange/' + file));
  assert.equal(added.length, 2);
  for (const file of added)
    assert.deepEqual(readFileSync(join(exchange,file)),file.endsWith('.pdf') ? pdf : docx);
  assert.ok(
    sent.some(
      (m) =>
        m.chat_id === 42 && m.text.includes(calls[1]) && m.text.includes('Lee el codigo del PDF'),
    ),
  );
  assert.ok(sent.every((m) => !m.text.includes(home) && !m.text.includes('Resumen prueba')));
  assert.deepEqual(readFileSync(join(exchange, calls[1].split('/').at(-1))), pdf);
  assert.ok(existsSync(join(sessions, 'archived', first, 'conversation.jsonl')));
  assert.equal(liveSessions().length, 1);
  const [second] = liveSessions();
  assert.ok(second && first !== second);
  console.log('PASS PDF -> exec -> Dot and Telegram', dotCode, second);
} catch (error) {
  console.error(error.message, error.stack?.split('\n').slice(-4).join('\n'));
  console.error(
    'calls',
    calls,
    'sent',
    sent.map((m) => m.text.slice(0, 160)),
  );
  process.exitCode = 1;
} finally {
  if (dot) {
    await Promise.race([dot, sleep(1000)]);
    dot.kill();
    await dot;
  }
  await daemon?.shutdown();
  await mock.close();
  if (box) await box.reset();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
