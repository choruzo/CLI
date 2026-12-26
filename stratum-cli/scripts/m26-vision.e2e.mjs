// Run from stratum-cli after building the v22 test image. Never uses the live bot.
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { mockConfig, startMockLlm, text, toolCall } from './tui/mock-llm.mjs';

// Opt in only. No user documents or Telegram credentials are needed.
const provider = process.env.STRATUM_E2E_VISION_PROVIDER;
const live =
  provider &&
  (await import('../src/config/loader.ts')).loadConfig(homedir()).provider.providers[provider];
if (provider)
  assert.ok(live?.models?.[live.model]?.vision, 'Select a provider with declared vision');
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
const name = 'm263-' + randomBytes(5).toString('hex');
const image = process.env.STRATUM_E2E_BOX_IMAGE ?? 'stratum-m26-verify:22';
const dataDir = join(home, '.stratum', 'companion');
const path = '/exchange/scan.pdf';
const amount = randomInt(100, 999) + '.75';
const colors = ['red', 'green', 'blue', 'orange'];
for (let i = colors.length - 1; i > 0; i--) {
  const j = randomInt(i + 1);
  [colors[i], colors[j]] = [colors[j], colors[i]];
}

let model,
  host,
  box,
  sawImage = false;
try {
  if (!live)
    model = await startMockLlm(({ messages }) => {
      const parts = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
      const png = parts.find((p) => p.type === 'image_url');
      if (!png)
        return messages.some((m) => m.role === 'tool')
          ? text('Missing image')
          : toolCall('inspect_document', { path, page: 2 });
      sawImage = png.image_url.url.startsWith('data:image/png;base64,iVBOR');
      return text('Done');
    });
  const raw = mockConfig(model?.baseUrl, {
    box: { enabled: true, name, runtime: 'docker', network: false, image },
    agent: { maxIterations: 5 },
  });
  if (live) raw.provider = { default: provider, providers: { [provider]: live } };
  else {
    const mock = raw.provider.providers.mock;
    mock.models = { [mock.model]: { vision: { coordinates: 'pixels' } } };
  }
  const config = StratumConfigSchema.parse(raw);
  box = new BoxManager({ config: config.box });
  assert.equal(box.exchangeDir, join(dataDir, 'exchange'));
  assert.equal((await box.status()).state, 'absent');
  assert.equal((await box.start()).state, 'running');
  await execa('docker', ['exec', '-i', 'stratum-box-' + name, 'python3', '-'], {
    input: `
from PIL import Image, ImageDraw, ImageFont
from reportlab.pdfgen.canvas import Canvas
from reportlab.lib.utils import ImageReader
img=Image.new("RGB",(1300,950),"white")
draw=ImageDraw.Draw(img)
font=ImageFont.truetype("DejaVuSans.ttf",44)
for y,row in enumerate([("", "Quarter 1","Quarter 2"), ("Item","Jan","Feb","Apr","May"),
                        ("Hotel","501.40","112.40","265.90","399.75"),
                        ("Taxi","122.75","235.90","${amount}","170.25")]):
    for x,word in zip(([50,410,890] if y==0 else [50,300,550,800,1050]),row):
        draw.text((x,55+y*95),word,font=font,fill="black")
for i,color in enumerate(${JSON.stringify(colors)}):
    draw.rectangle((100+i*300,760-i*85,285+i*300,885),fill=color)
doc=Canvas("${path}",pagesize=img.size)
doc.drawString(50,760,"Cover")
doc.showPage()
doc.drawImage(ImageReader(img),0,0)
doc.save()
`,
  });
  host = await SessionHost.create({
    config,
    router: new ProviderRouter(config),
    preset: 'companion',
    companionDataDir: dataDir,
    env: createSessionEnv({ cwd: ensureCompanionWorkspace(dataDir), env: {} }),
    gates: { confirm: async () => 'deny' },
  });
  let answer = '',
    ocr = '';
  for await (const event of host.run(
    '[Document: ' +
      path +
      '] Use inspect_document on page 2. Read the Taxi amount for Apr (Quarter 2), then list the four bar colors from left to right in English. Reply only with the number and colors.',
  )) {
    if (event.type === 'text_delta') answer += event.delta;
    if (event.type === 'tool_result' && event.name === 'inspect_document') ocr += event.result;
    if (event.type === 'tool_error') throw Error('Tool failed: ' + event.name);
  }
  assert.ok(ocr.includes('Page 2/2') && ocr.includes(amount), ocr.slice(0, 800));
  assert.ok(!ocr.includes('iVBOR') && !ocr.includes(colors.join(' ')));
  if (live) {
    console.log(live.model, { expected: [amount, ...colors], answer });
    assert.ok(answer.includes(amount));
    assert.deepEqual(answer.toLowerCase().match(/red|green|blue|orange/g), colors);
  } else assert.ok(sawImage);
  console.log(
    'PASS page 2, OCR amount',
    amount,
    live ? 'and model visual answer' : 'and PNG in mock request',
  );
} finally {
  await host?.dispose({ cancelBackground: true });
  await model?.close();
  await box?.reset();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
