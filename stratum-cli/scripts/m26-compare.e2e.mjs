// Run from stratum-cli after building the v22 test image. Never uses the live bot.
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { mockConfig, startMockLlm, text, toolCall } from './tui/mock-llm.mjs';

// Opt in only. No user documents or Telegram credentials are needed.
const provider = process.env.STRATUM_E2E_COMPARE_PROVIDER;
const live =
  provider &&
  (await import('../src/config/loader.ts')).loadConfig(homedir()).provider.providers[provider];
if (provider) assert.ok(live?.model, 'Select a configured provider');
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
const { ensureCompanionWorkspace } = await import('../src/host/companion.ts');
const { createSessionEnv } = await import('../src/runtime/session-env.ts');
const name = 'm264-' + randomBytes(5).toString('hex');
const image = process.env.STRATUM_E2E_BOX_IMAGE ?? 'stratum-m26-verify:22';
const { CompanionLink } = await import('../src/daemon/channel-companion.ts');
const { parseUpdate } = await import('../src/channels/telegram/api.ts');
const dataDir = join(home, '.stratum', 'companion');
const before = randomInt(100, 500);
const after = before + randomInt(5, 90);
const amounts = [before + '.75', after + '.75'];
let model, box, host, link;
try {
  if (!live)
    model = await startMockLlm(({ last }) => {
      if (last.role === 'tool') {
        const values = [...last.content.matchAll(/^[+-]Page 2: .*?(\d+\.75)/gm)].map((m) => m[1]);
        return text(
          values.map((v, i) => '#' + (i + 1) + ' página 2: ' + v).join('; ') || 'No change found',
        );
      }
      const paths = last.content.match(/\/exchange\/document-[a-f0-9-]+\.pdf/g);
      if (paths?.length !== 2) return text('No documents');
      return toolCall('exec', {
        target: 'container:' + name,
        command: 'stratum-read ' + paths[0] + ' --compare ' + paths[1],
      });
    });
  const raw = mockConfig(model?.baseUrl, {
    box: { enabled: true, name, runtime: 'docker', network: false, image },
    agent: { maxIterations: 5 },
  });
  if (live) raw.provider = { default: provider, providers: { [provider]: live } };
  const config = StratumConfigSchema.parse(raw);
  box = new BoxManager({ config: config.box });
  assert.equal(box.exchangeDir, join(dataDir, 'exchange'));
  assert.equal((await box.status()).state, 'absent');
  assert.equal((await box.start()).state, 'running');
  const files = new Map();
  for (const [i, amount] of amounts.entries()) {
    const pdf = await execa('docker', ['exec', '-i', 'stratum-box-' + name, 'python3', '-'], {
      input: `
from reportlab.pdfgen.canvas import Canvas
import io,base64
buf=io.BytesIO()
c=Canvas(buf)
c.drawString(50,720,"Invoice 417")
c.showPage()
c.drawString(50,720,"Hotel 130.00 EUR")
c.drawString(50,680,"Taxi ${amount} EUR")
c.save()
print(base64.b64encode(buf.getvalue()).decode())
`,
    });
    files.set(String(i + 1), Buffer.from(pdf.stdout, 'base64'));
  }
  const inputs = [];
  link = new CompanionLink({
    exchangeDir: box.exchangeDir,
    chats: () => [42],
    target: () => null,
    redact: (s) => s,
    download: async (ref) => files.get(ref.fileId),
    companion: {
      open: async () => ({
        running: false,
        waitAtSafePoint: async () => {},
        startRun: (input) => inputs.push(input),
      }),
    },
  });
  for (const id of [2, 1]) {
    const update = parseUpdate({
      update_id: id,
      message: {
        message_id: id,
        date: 1,
        chat: { id: 42, type: 'private' },
        media_group_id: 'album',
        document: { file_id: String(id), file_name: 'private.pdf' },
      },
    });
    await link.input(42, update.message);
  }
  await link.input(42, {
    text: 'Compara ambas facturas con stratum-read --compare. Indica solo el concepto modificado y ambos importes con sus fuentes, en el formato #1 página N: importe y #2 página N: importe.',
  });
  assert.equal(inputs.length, 1);
  assert.ok(!inputs[0].includes('private.pdf'));
  host = await SessionHost.create({
    config,
    router: new ProviderRouter(config),
    preset: 'companion',
    companionDataDir: dataDir,
    env: createSessionEnv({ cwd: ensureCompanionWorkspace(dataDir), env: {} }),
    gates: { confirm: async () => 'deny' },
  });
  let answer = '',
    diff = '';
  for await (const event of host.run(inputs[0])) {
    if (event.type === 'text_delta') answer += event.delta;
    if (event.type === 'tool_result' && event.name === 'exec') diff += event.result;
  }
  console.log({ model: live?.model ?? 'mock', amounts, answer });
  for (const [i, v] of amounts.entries()) {
    assert.ok(diff.includes((i === 0 ? '-' : '+') + 'Page 2: Taxi ' + v), diff.slice(0, 800));
    assert.match(
      answer.replaceAll(',', '.'),
      new RegExp('#' + (i + 1) + '[^#]*página 2[^#]*' + v.replace('.', '[.]'), 'i'),
    );
  }
  if (live) assert.match(answer, /taxi/i);
  console.log('PASS album → two private PDFs → page-level comparison and citations');
} finally {
  link?.stop();
  await host?.dispose({ cancelBackground: true });
  await model?.close();
  await box?.reset();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
