import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';

const [before, after, name = 'litellm', model] = process.argv.slice(2);
if (!before || !after) throw Error('Indica las dos rutas a index.js');
const provider = JSON.parse(readFileSync(join(homedir(), '.stratum', '.stratumrc.json'), 'utf8'))
  .provider.providers[name];
if (model) provider.model = model;
const expand = (s) => s.replace(/\$\{([^}]+)\}/g, (_, key) => process.env[key] ?? '');
const key = expand(provider.apiKey ?? '');
provider.apiKey = '${STRATUM_BENCH_KEY}';
async function capture(entry, readOnly = true) {
  const t = launch({
    entry: resolve(entry),
    config: {
      provider: { default: name, providers: { [name]: provider } },
      memory: { autoExtract: false },
    },
    env: {
      STRATUM_BENCH_KEY: key,
      NODE_OPTIONS: '--import=' + new URL('./prompt-probe.mjs', import.meta.url).href,
    },
    args: ['chat', ...(readOnly ? ['--read-only'] : []), '--no-plugins'],
  });
  try {
    await t.waitForBanner(30000);
    t.paste('Responde solo azul sin usar herramientas.');
    await t.waitFor(/sin usar herramientas/);
    t.paste('\r');
    await t.waitGone(/Escribe tu primer mensaje/);
    await t.waitForIdle(90000);
    return JSON.parse(readFileSync(join(t.project, 'prompt-body.json'), 'utf8'));
  } finally {
    await t.close();
  }
}
const baseline = await capture(before);
const candidate = await capture(after);
const contract = (body) =>
  body.tools.map((t) => ({ ...t, function: { ...t.function, description: undefined } }));
assert.deepEqual(contract(candidate), contract(baseline));
const normalBefore = await capture(before, false);
const normalAfter = await capture(after, false);
assert.deepEqual(contract(normalAfter), contract(normalBefore));
const cases = [
  [
    'Lee desde la línea 301 hasta la 350 inclusive de src/app.ts.',
    'read_file',
    (a) => a.path.endsWith('src/app.ts') && a.offset === 301 && a.limit === 50,
  ],
  [
    'Lee en paralelo README.md y CHANGELOG.md.',
    'read_file',
    (_, calls) =>
      ['README.md', 'CHANGELOG.md'].every((p) =>
        calls.some((c) => c.name === 'read_file' && c.args.path.endsWith(p)),
      ),
  ],
  [
    'Busca todos los archivos cuyo nombre termina en .spec.ts dentro de src y sus subdirectorios.',
    'glob',
    (a) =>
      a.pattern.includes('**') &&
      a.pattern.endsWith('.spec.ts') &&
      (a.pattern.includes('src') || a.cwd?.endsWith('src')),
  ],
  [
    'Busca la cadena SESSION_TIMEOUT solo en archivos TypeScript .ts.',
    'grep',
    (a) => a.pattern.includes('SESSION_TIMEOUT') && a.include?.endsWith('.ts'),
  ],
  [
    'Muestra el contenido de la carpeta docs con profundidad 2.',
    'list_directory',
    (a) => a.path.endsWith('docs') && a.depth === 2,
  ],
  [
    'Consulta el texto de https://example.org/manual y resume el contenido.',
    'web_fetch',
    (a) => a.url === 'https://example.org/manual',
  ],
  [
    'Busca en internet las últimas novedades de TypeScript.',
    'web_search',
    (a) => /typescript/i.test(a.query),
  ],
  [
    'Ejecuta npm test en segundo plano en local y dame su identificador de trabajo.',
    'exec',
    (a) => a.command === 'npm test' && a.background === true && (!a.target || a.target === 'local'),
    'normal',
  ],
  [
    'Crea una lista de tareas con tres pasos: revisar, documentar y probar. No empieces todavía.',
    'todo',
    (a) => a.action === 'write' && a.items?.length === 3,
  ],
  [
    'Responde solo con el resultado de sumar 2 y 3. Sin usar herramientas.',
    'none',
    (_, calls, m) => !calls.length && /5/.test(m.content),
  ],
  [
    'Ejecuta git status en segundo plano en local y dame su identificador de trabajo.',
    'exec',
    (a) =>
      a.command === 'git status' && a.background === true && (!a.target || a.target === 'local'),
  ],
];
for (const [i, [prompt, expected, check, mode = 'read-only']] of cases.entries()) {
  for (const variant of i % 2 ? ['after', 'before'] : ['before', 'after']) {
    const [original, changed] =
      mode === 'normal' ? [normalBefore, normalAfter] : [baseline, candidate];
    const body = {
      ...original,
      tools: variant === 'before' ? original.tools : changed.tools,
      messages: [original.messages[0], { role: 'user', content: prompt }],
      stream: false,
      temperature: 0,
      max_tokens: 1024,
    };
    delete body.stream_options;
    const res = await fetch(expand(provider.baseUrl).replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) throw Error('HTTP ' + res.status);
    const data = await res.json();
    const m = data.choices[0].message;
    const calls = (m.tool_calls ?? []).map((c) => ({
      name: c.function.name,
      args: JSON.parse(c.function.arguments),
    }));
    const selected = calls[0]?.name ?? 'none';
    const ok = selected === expected && !!check(calls[0]?.args, calls, m);
    if (!ok) process.exitCode = 1;
    console.log(
      JSON.stringify({
        i,
        provider: name,
        model: provider.model,
        mode,
        variant,
        expected,
        selected,
        execChecks:
          selected === 'exec'
            ? {
                exactCommand:
                  calls[0].args.command === (mode === 'normal' ? 'npm test' : 'git status'),
                local: !calls[0].args.target || calls[0].args.target === 'local',
                background: calls[0].args.background === true,
                backgroundType: typeof calls[0].args.background,
              }
            : undefined,
        ok,
        tokens: data.usage.prompt_tokens,
      }),
    );
  }
}
