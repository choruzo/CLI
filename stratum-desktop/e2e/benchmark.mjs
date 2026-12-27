/** Native Desktop benchmark. Run with the e2e drivers and a locally built binary. */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import {
  APP,
  makeHome,
  launch,
  startDaemon,
  stopDaemon,
  writeConfig,
  e2eConfig,
  send,
  waitForIdle,
} from './harness.mjs';
import { startMockLlm, GREETING } from './mock-llm.mjs';

const fixed = process.env.STRATUM_BENCH_SCROLL === 'fixed';
const home = makeHome();
const mock = await startMockLlm();
const results = [];
const log = (row) => {
  results.push(row);
  console.log(JSON.stringify(row));
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let app;
let running = false;
function start() {
  const t = performance.now();
  startDaemon(home);
  running = true;
  log({ daemonCheckAndStartMs: Math.round(performance.now() - t) });
}
function stop() {
  stopDaemon(home, { force: true });
  running = false;
}
async function close() {
  await app.close({ keepHome: true });
  app = undefined;
}
function cpuSample() {
  const times = cpus().map(c => c.times);
  return {
    idle: times.reduce((n, t) => n + t.idle, 0),
    total: times.reduce((n, t) => n + t.user + t.sys + t.idle + t.nice + t.irq, 0),
  };
}
function cpuLoad(start) {
  const end = cpuSample();
  return Math.round(1000 * (1 - (end.idle - start.idle) / (end.total - start.total))) / 10;
}
async function open(scenario) {
  const cpu = cpuSample();
  const wall = Date.now();
  const t = performance.now();
  app = await launch({ home, mock, daemon: false });
  const titleMs = Math.round(performance.now() - t);
  const s = app.session;
  await s.waitFor(() => s.execute("return !!document.querySelector('#chat-input:enabled')"), {
    interval: 20,
  });
  const readyMs = Math.round(performance.now() - t);
  const cpuDuring = cpuLoad(cpu);
  if (scenario === 'history') {
    await s.waitForElement('.conv-item__title');
    await s.execute(
      "if (!localStorage.getItem('stratum.desktop.selectedSession')) document.querySelector('.conv-item__title').click()",
    );
    await s.waitFor(
      () => s.execute("return document.querySelectorAll('.message--agent .markdown p').length >= 100"),
      { interval: 20 },
    );
  }
  const renderedMs = Math.round(performance.now() - t);
  await wait(500);
  const info = await s.execute(`
    return { origin:performance.timeOrigin, fcpMs: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null,
      width:innerWidth,height:innerHeight, count:document.querySelectorAll('.message-list > .message').length,
      script:document.querySelector('script[type=module]')?.src.split('/').pop()}`);
  const native = {};
  if (process.platform === 'win32') {
    const started = Number(
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          'Get-Process stratum-desktop | Where-Object { $_.Path -eq $env:BENCH_APP } | Sort-Object StartTime -Descending | Select-Object -First 1 | ForEach-Object { ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds() }',
        ],
        { env: { ...process.env, BENCH_APP: APP }, windowsHide: true, encoding: 'utf8' },
      ).trim(),
    );
    if (started >= wall) {
      native.processReadyMs = readyMs + wall - started;
      native.processRenderedMs = renderedMs + wall - started;
      native.processPaintMs = info.fcpMs == null ? null : Math.round(info.origin + info.fcpMs - started);
    }
  }
  log({ scenario, cpuDuring, titleMs, readyMs, renderedMs, ...native, ...info });
  return s;
}

function seed() {
  const root = join(home, '.stratum', 'daemon', 'sessions');
  const dirs = readdirSync(root).filter((id) => existsSync(join(root, id, 'conversation.jsonl')));
  if (dirs.length !== 1) throw Error('Expected exactly one isolated chat: ' + dirs.length);
  const file = join(root, dirs[0], 'conversation.jsonl');
  const header = readFileSync(file, 'utf8').split('\n')[0];
  const lines = [];
  for (let i = 0; i < 500; i++) {
    const response =
      'El módulo **' +
      i +
      '** procesa los registros de la sesión. ' +
      'Comprueba el estado antes de actualizar la vista y conserva la selección del usuario.\n\n' +
      '- Lee la configuración local.\n- Valida los datos y registra el resultado.' +
      (i % 5 === 0 ? '\n\n```js\nconst id = ' + i + ';\nconsole.log(id);\n```\n' : '');
    for (const [kind, text] of [
      ['user', 'Revisa el módulo ' + i],
      ['assistant', response],
    ]) {
      const at = Date.now() - 1000000 + lines.length;
      const msg = { id: 'm' + (lines.length + 1), kind, runId: 'bench-' + i, at, text };
      lines.push(JSON.stringify({ t: 'chat', at, msg }));
    }
  }
  writeFileSync(file, header + '\n' + lines.join('\n') + '\n');
}

// Run inside WebView2 so frame times exclude WebDriver round trips.
async function measure(s, task) {
  await s.execute(`
    window.benchResult = null;
    const scroller = document.querySelector('.conversation__scroll');
    const count = () => document.querySelectorAll('.message-list > .message').length;
    const before = count();
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    (async () => {
      ${task}
    })().catch(e => window.benchResult = { failure: String(e) });
  `);
  const result = await s.waitFor(() => s.execute('return window.benchResult'), {
    interval: 50,
    timeout: 60000,
  });
  if (result.failure) throw Error(result.failure);
  log(result);
}
const scroll = `
  const max = scroller.scrollHeight - scroller.clientHeight;
  const times = [];
  for(let i=0;i<=120;i++){
    scroller.scrollTop = max - i * ${fixed ? '40' : '(max / 120)'};
    times.push(await frame());
  }
  const gaps = times.slice(1).map((t,i) => t-times[i]).sort((a,b)=>a-b);
  window.benchResult = { messages:before, nodes:scroller.querySelectorAll('*').length,
    mode:'${fixed ? 'fixed' : 'full'}', maxScroll:max, fps:Math.round(120000/(times[120]-times[0])), p95:gaps[113], worst:gaps[119],
    over33:gaps.filter(g=>g>33.4).length };
`;
const page = `
  scroller.scrollTop = 0;
  await frame(); await frame();
  const button = document.querySelector('.conversation__older button');
  if (!button || button.disabled) throw Error('Missing history button at ' + before);
  const start = performance.now();
  button.click();
  while (count() === before) await frame();
  await frame(); await frame();
  window.benchResult = {loaded:count(), pageMs:Math.round(performance.now()-start)};
`;
try {
  writeConfig(home, e2eConfig(mock.baseUrl));
  start();
  if (process.env.STRATUM_BENCH_EMPTY === '1') {
    // Mismo perfil y daemon. Dos calentamientos explícitos y diez lanzamientos.
    for (let i = 0; i < 12; i++) {
      let idle;
      for (let attempt = 0; attempt < 30; attempt++) {
        const sample = cpuSample();
        await wait(1500);
        idle = cpuLoad(sample);
        if (idle <= 25) break;
        console.log('Esperando CPU libre', idle);
      }
      if (idle > 25) throw Error('CPU ocupada antes de abrir Desktop');
      const s = await open('empty');
      const row = results.at(-1);
      Object.assign(row, { warmup: i < 2, cpuBefore: idle });
      if (row.count || !row.processReadyMs || await s.execute("return !!document.querySelector('.conv-item__title')"))
        throw Error('Se esperaba Desktop vacío con tiempo de proceso');
      await close();
    }
  } else {
    for (let i = 0; i < 5; i++) {
      const s = await open('empty');
      if (i === 4) {
        await send(s, 'Hola');
        await s.waitForText(GREETING);
        await waitForIdle(s);
        await wait(500);
      }
      await close();
    }
    stop();
    seed();
    start();
    for (let i = 0; i < 3; i++) {
      const s = await open('history');
      await wait(500);
      for (let n = 200; n <= 1000; n += 50) {
        if (n > 200) {
          await measure(s, page);
          if (results.at(-1).loaded !== n) throw Error('Unexpected message count');
        }
        if ([200, 500, 1000].includes(n)) await measure(s, scroll);
      }
      await close();
    }
  }
  if (process.argv[2])
    writeFileSync(process.argv[2], JSON.stringify(results, null, 2) + '\n', { flag: 'wx' });
} finally {
  if (app) await close();
  if (running) stop();
  await mock.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
