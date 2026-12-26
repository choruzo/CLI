// Run from stratum-cli after building the v22 test image. Never uses the live bot.
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { mockConfig, startMockLlm, text, toolCall } from './tui/mock-llm.mjs';

// Opt in only. No user documents or Telegram credentials are needed.
const provider = process.env.STRATUM_E2E_DRIVE_PROVIDER;
const live =
  provider &&
  (await import('../src/config/loader.ts')).loadConfig(homedir()).provider.providers[provider];
if (provider) assert.ok(live?.model, 'Select a configured provider');
const docker = (
  await execa('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
).stdout;
assert.match(docker, /^(npipe|unix):/);
const home = mkdtempSync(join(tmpdir(), 'stratum-drive-'));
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
const name = 'm265-' + randomBytes(5).toString('hex');
const image = process.env.STRATUM_E2E_BOX_IMAGE ?? 'stratum-m26-verify:22';

const { bundledCatalog, resolveActiveConnectors } = await import('../src/connectors/active.ts');
const { enableConnector, disableConnector, connectorsFile } =
  await import('../src/connectors/store.ts');
const { setConnectorSecrets } = await import('../src/connectors/secrets.ts');
const { McpServerClient } = await import('../src/tools/mcp/client.ts');
const { connectorProbe } = await import('../src/watches/probe.ts');
const { WatchScheduler } = await import('../src/daemon/watch-scheduler.ts');
const { RoutineScheduler } = await import('../src/daemon/routine-scheduler.ts');
const { RoutineStore, routinesFile } = await import('../src/routines/store.ts');
const { WatchStore, watchesFile } = await import('../src/watches/store.ts');
const { defineWatch } = await import('../src/watches/define.ts');

const dataDir = join(home, '.stratum', 'companion');
const secretsDir = join(home, '.stratum', 'daemon');
const catalog = bundledCatalog();
let version = 1,
  now = Date.now(),
  tick,
  model,
  box,
  host,
  watches,
  routines;
const amount = randomInt(100, 750) + '.75';
let pdf;
// The packaged server runs unchanged in the connectors box. Replace only HTTP
// inside its process. No real OAuth secret or Google account is ever used.
function offline(config) {
  const init = `
    globalThis.fetch=async (input)=>{
      const url=new URL(input);
      if(url.hostname==='oauth2.googleapis.com')return Response.json({access_token:'offline-access'});
      if(url.origin!=='https://www.googleapis.com'||url.pathname!=='/drive/v3/files/test_file')throw Error('unexpected URL');
      if(url.searchParams.get('alt')==='media')return new Response(Buffer.from('${pdf}','base64'));
      return Response.json({version:'${version}',mimeType:'application/pdf',trashed:false,capabilities:{canDownload:true}});
    };`;
  const args = [...config.args];
  assert.equal(args.at(-1), '/opt/stratum/connectors/drive/server.mjs');
  args.splice(
    -1,
    0,
    '--import',
    'data:text/javascript;base64,' + Buffer.from(init).toString('base64'),
  );
  return { ...config, args };
}
const runInBox = (...args) => execa('docker', ['exec', 'stratum-box-' + name, ...args]);
try {
  if (!live)
    model = await startMockLlm(({ last, said }) => {
      if (last.role !== 'tool')
        return toolCall('mcp__drive__drive_importar', {
          fuente: 'ventas',
          revision: said.match(/[a-f0-9]{24}/)?.[0],
        });
      const path = last.content.match(/\/exchange\/document-[a-f0-9-]+\.pdf/)?.[0];
      if (path)
        return toolCall('exec', { target: 'container:' + name, command: 'stratum-read ' + path });
      const value = last.content.match(/Total (\d+\.75)/)?.[1];
      if (value)
        return toolCall('exec', {
          target: 'container:' + name,
          command:
            "echo '" +
            JSON.stringify({ title: 'Informe', paragraphs: ['Total ' + value] }) +
            "' | stratum-write /exchange/informe.pdf",
        });
      return text('Terminado.');
    });
  const raw = mockConfig(model?.baseUrl, {
    box: { enabled: true, name, runtime: 'docker', network: false, image },
    agent: { maxIterations: 10 },
  });
  if (live) raw.provider = { default: provider, providers: { [provider]: live } };
  const config = StratumConfigSchema.parse(raw);
  box = new BoxManager({ config: config.box });
  assert.equal(box.exchangeDir, join(dataDir, 'exchange'));
  assert.equal((await box.status()).state, 'absent');
  assert.equal((await box.start()).state, 'running');
  assert.equal((await box.ensureConnectors()).state, 'running');
  pdf = (
    await runInBox(
      'python3',
      '-c',
      `import base64,io
from reportlab.pdfgen.canvas import Canvas
b=io.BytesIO()
c=Canvas(b)
c.drawString(55,720,"Total ${amount}")
c.save()
print(base64.b64encode(b.getvalue()).decode())`,
    )
  ).stdout;
  const opts = { dataDir, secretsDir, box: config.box };
  enableConnector(connectorsFile(dataDir), 'drive');
  setConnectorSecrets(secretsDir, catalog.get('drive').manifest, {
    DRIVE_CLIENT_ID: 'offline-client',
    DRIVE_CLIENT_SECRET: 'offline-secret',
    DRIVE_REFRESH_TOKEN: 'offline-refresh',
    DRIVE_SOURCES: 'ventas=test_file',
  });
  host = await SessionHost.create({
    config,
    router: new ProviderRouter(config),
    preset: 'companion',
    companionDataDir: dataDir,
    env: createSessionEnv({ cwd: ensureCompanionWorkspace(dataDir), env: {} }),
    gates: { confirm: async () => 'deny' },
    connectors: {
      async resolve() {
        const active = await resolveActiveConnectors(opts);
        for (const s of active.servers) s.config = offline(s.config);
        return active;
      },
    },
  });
  const runs = [],
    events = [],
    notices = [];
  let work;
  const session = {
    sessionId: 'routine-drive',
    running: false,
    async waitAtSafePoint() {},
    startRun(input) {
      runs.push(input);
      work = (async () => {
        for await (const e of host.run(input)) {
          if (e.type === 'tool_result' || e.type === 'tool_error') events.push(e);
        }
      })();
      return { id: 'run-drive', status: 'running' };
    },
    idle: () => work,
    snapshot: () => ({ messages: [] }),
  };
  routines = new RoutineScheduler({
    store: new RoutineStore(routinesFile(dataDir)),
    sessionFor: async () => session,
    existingSession: () => null,
    closeSession: async () => {},
  });
  routines.start();
  const routine = routines.add({
    name: 'Ventas',
    schedule: 'watch',
    prompt:
      'Importa la fuente ventas con drive_importar y la revisión exacta del aviso. Lee la copia con stratum-read. Crea /exchange/informe.pdf con stratum-write que incluya el total exacto con dos decimales. No envíes ni guardes versiones. Si falla la importación, detente.',
  });
  assert.equal(routine.nextFireAt, null);
  const probe = connectorProbe({
    ...opts,
    client: (cfg, before) => new McpServerClient(offline(cfg), undefined, undefined, before),
  });
  watches = new WatchScheduler({
    store: new WatchStore(watchesFile(dataDir)),
    probe,
    now: () => now,
    setTimer: (fn) => {
      tick = fn;
      return 1;
    },
    clearTimer: () => {},
    notify: (n) => {
      notices.push(n.kind);
    },
    launchRoutine: async (id, trigger) => {
      await routines.runFromWatch(id, trigger);
    },
  });
  watches.start();
  const def = defineWatch(
    {
      name: 'Ventas',
      connector: 'drive',
      check: 'drive_revision',
      args: { fuente: 'ventas' },
      condition: { kind: 'changes' },
      origin: 'person',
      routineId: routine.routine.id,
    },
    catalog,
    routines,
  );
  assert.ok(def.ok, def.error);
  watches.add(def.definition);
  const step = async () => {
    now += 3600000;
    tick();
    await watches.idle();
  };
  await step();
  await step();
  assert.equal(runs.length, 0);
  version++;
  await step();
  await work;
  assert.equal(runs.length, 1, JSON.stringify(watches.list()));
  const rev = runs[0].match(/[a-f0-9]{24}/)?.[0];
  assert.ok(rev);
  const imported = events.find((e) => e.name === 'mcp__drive__drive_importar');
  assert.ok(imported?.result?.includes(rev), JSON.stringify(events).slice(0, 800));
  assert.doesNotMatch(JSON.stringify(events), /JVBER|offline-secret|test_file|offline-access/);
  const file = readdirSync(box.exchangeDir).find((f) => f.startsWith('document-'));
  assert.equal(readFileSync(join(box.exchangeDir, file)).toString('base64'), pdf);
  const report = await runInBox('stratum-read', '/exchange/informe.pdf');
  assert.ok(report.stdout.replaceAll(',', '.').includes(amount), report.stdout);
  await step();
  assert.equal(runs.length, 1);
  disableConnector(connectorsFile(dataDir), 'drive');
  version++;
  await step();
  assert.deepEqual(notices, ['fired', 'suspended']);
  assert.equal(runs.length, 1);
  console.log('PASS drive → revision change → routine → PDF report → revocation', {
    model: live?.model ?? 'mock',
    amount,
    notices,
  });
} finally {
  watches?.stop();
  routines?.stop();
  await host?.dispose({ cancelBackground: true });
  await model?.close();
  await box?.reset();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
