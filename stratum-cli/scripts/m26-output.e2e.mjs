// Run from stratum-cli after building the v22 test image. Never uses the live bot.
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { execa } from 'execa';
import { mockConfig, startMockLlm, text, toolCall } from './tui/mock-llm.mjs';

const docker = (
  await execa('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
).stdout;
assert.match(docker, /^(npipe|unix):/);
const home = mkdtempSync(join(tmpdir(), 'stratum-output-'));
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'roaming'),
  LOCALAPPDATA: join(home, 'local'),
  DOCKER_HOST: docker,
  DOCKER_CONFIG: join(home, '.docker'),
  STRATUM_NO_PLUGINS: '1',
});
delete process.env.DOCKER_CONTEXT;
const { StratumConfigSchema } = await import('../src/config/schema.ts');
const { BoxManager } = await import('../src/box/manager.ts');
const { ProviderRouter } = await import('../src/providers/router.ts');
const { SessionHost } = await import('../src/host/session-host.ts');
const { SessionPublisher } = await import('../src/host/session-publisher.ts');
const { ensureCompanionWorkspace } = await import('../src/host/companion.ts');
const { createSessionEnv } = await import('../src/runtime/session-env.ts');
const { CompanionLink } = await import('../src/daemon/channel-companion.ts');
const { TelegramOutbox } = await import('../src/channels/telegram/outbox.ts');
const { FakeTelegramApi } = await import('../src/channels/telegram/api.fixtures.ts');
const { eventSchema, sessionSnapshotSchema } = await import('../src/protocol/schemas.ts');

const name = 'm26-' + randomBytes(6).toString('hex');
const image = process.env.STRATUM_E2E_BOX_IMAGE ?? 'stratum-m26-verify:22';
const dataDir = join(home, '.stratum', 'companion');
const invoice = '/exchange/invoice.docx';
const sheet = '/exchange/expenses.xlsx';
const pdf = '/exchange/report.pdf';
const exec = (command, spec) =>
  toolCall('exec', {
    command,
    target: 'container:' + name,
    ...(spec ? { stdin: JSON.stringify(spec) } : {}),
  });
let step = 0;
const model = await startMockLlm(({ last, said }) => {
  if (!said.includes('m26') || step > 4) return text('Done');
  switch (step++) {
    case 0:
      return exec('stratum-read ' + invoice);
    case 1: {
      const match = /Taxi (\d+\.\d+) EUR/.exec(last.content);
      if (!match) return text('No amount');
      return exec('stratum-write ' + sheet, {
        rows: [
          ['Concepto', 'EUR'],
          ['Taxi', Number(match[1])],
        ],
      });
    }
    case 2:
      return exec('stratum-write ' + pdf, { source: sheet, title: 'Informe de gastos' });
    case 3:
      return toolCall('send_document', { path: sheet });
    case 4:
      return toolCall('send_document', { path: pdf });
  }
});
let host, link, box;
try {
  const config = StratumConfigSchema.parse(
    mockConfig(model.baseUrl, {
      box: { enabled: true, name, runtime: 'docker', network: false, image },
    }),
  );
  const manager = new BoxManager({ config: config.box });
  assert.equal(manager.exchangeDir, join(dataDir, 'exchange'));
  assert.equal((await manager.status()).state, 'absent');
  box = manager;
  assert.equal((await box.start()).state, 'running');
  const container = 'stratum-box-' + name;
  const amount = randomInt(100, 999) + '.75';
  await execa('docker', ['exec', '-i', container, 'stratum-write', invoice], {
    input: JSON.stringify({ title: 'Factura', paragraphs: ['Taxi ' + amount + ' EUR'] }),
  });
  const approvals = [];
  host = await SessionHost.create({
    config,
    router: new ProviderRouter(config),
    preset: 'companion',
    companionDataDir: dataDir,
    env: createSessionEnv({ cwd: ensureCompanionWorkspace(dataDir), env: {} }),
    gates: {
      confirm: async (description) => {
        approvals.push(description);
        return 'approve';
      },
    },
  });
  const api = new FakeTelegramApi();
  const outbox = new TelegramOutbox({ api, minIntervalMs: 0 });
  const target = {
    send() {},
    sendMarkdown() {},
    typing() {},
    sendDocument(chatId, document, valid) {
      outbox.send(chatId, { text: '', document, valid });
    },
  };
  link = new CompanionLink({
    exchangeDir: manager.exchangeDir,
    chats: () => [42],
    target: () => target,
    redact: (s) => s,
    companion: { currentId: () => host.sessionId },
  });
  const failures = [];
  const publisher = new SessionPublisher({
    host,
    hostInfo: { kind: 'daemon', client: 'daemon', connected: true },
    sink: {
      onEvents(batch) {
        for (const event of batch) {
          if (!eventSchema.safeParse(event).success) failures.push('Invalid event: ' + event.type);
          link.observe(event);
        }
      },
      onOverflow() {
        failures.push('Overflow');
      },
    },
  });
  publisher.start();
  for await (const event of host.run('M26: convierte la factura en XLSX y PDF y comparte ambos.')) {
    if (event.type === 'tool_error') failures.push(event.error);
    if (event.type === 'tool_result') console.log(event.name, event.result.slice(0, 200));
  }
  await setImmediate();
  await outbox.flush();
  assert.deepEqual(failures, []);
  assert.equal(approvals.length, 2);
  const snapshot = sessionSnapshotSchema.parse(publisher.snapshot());
  const ids = snapshot.messages
    .filter((m) => m.kind === 'tool' && m.document)
    .map((m) => m.document);
  assert.equal(ids.length, 2);
  assert.equal(api.filesSent.length, 2);
  for (const [i, path] of [sheet, pdf].entries()) {
    const item = api.filesSent[i];
    assert.equal(item.as, 'document');
    assert.equal(item.chatId, 42);
    const original = readFileSync(join(dataDir, path.slice(1)));
    assert.deepEqual(Buffer.from(item.file.data), original);
    assert.deepEqual(readFileSync(join(dataDir, 'documents', ids[i])), original);
    const { stdout } = await execa('docker', ['exec', container, 'stratum-read', path]);
    assert.ok(stdout.includes(amount) && stdout.includes('Taxi'));
  }
  console.log(
    'PASS Invoice -> XLSX and PDF, two simulated approvals, Dot snapshot and Telegram bytes',
    amount,
  );
} finally {
  link?.stop();
  await host?.dispose({ cancelBackground: true });
  await model.close();
  await box?.reset();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
