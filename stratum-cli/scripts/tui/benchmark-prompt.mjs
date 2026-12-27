import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launch } from './harness.mjs';
import { probeEnv } from './response-phases.mjs';

const name = process.argv[2] ?? 'litellm';
const source = JSON.parse(readFileSync(join(homedir(), '.stratum', '.stratumrc.json'), 'utf8'));
const provider = source.provider.providers[name];
const expand = (s) => s.replace(/\$\{([^}]+)\}/g, (_, key) => process.env[key] ?? '');
const apiKey = expand(provider.apiKey ?? '');
const endpoint = expand(provider.baseUrl).replace(/\/$/, '') + '/chat/completions';
const env = probeEnv();
env.NODE_OPTIONS += ' --import=' + new URL('./prompt-probe.mjs', import.meta.url).href;
env.STRATUM_BENCH_KEY = apiKey;
provider.apiKey = '${STRATUM_BENCH_KEY}';
const config = {
  provider: { default: name, providers: { [name]: provider } },
  memory: { autoExtract: false },
};
const t = launch({ config, env, args: ['chat', '--read-only', '--no-plugins'] });
let body, actual;
try {
  await t.waitForBanner(30000);
  t.paste(
    'Escribe solo el nombre en español del color del cielo despejado. Sin herramientas. Ref. ' +
      Date.now(),
  );
  await t.waitFor(/cielo despejado/, 5000);
  t.paste('\r');
  await t.waitFor(/\bazul\b/i, 90000);
  await t.waitForIdle();
  body = JSON.parse(readFileSync(join(t.project, 'prompt-body.json'), 'utf8'));
  actual = JSON.parse(readFileSync(join(t.project, 'timing.json'), 'utf8')).promptTokens;
} finally {
  await t.close();
}
const { messages, tools, stream_options, tool_choice, ...options } = body;
const [system, user] = messages;
if (
  messages.length !== 2 ||
  system.role !== 'system' ||
  user.role !== 'user' ||
  typeof system.content !== 'string'
)
  throw Error('Formato de mensajes inesperado: ' + messages.map((m) => m.role));
const content = system.content;
const sections = content.split(
  /(?=^#{1,2} |^You are powered by the model named |^Here is some useful information about the environment)/m,
);
const label = (s, i) =>
  !i
    ? 'Introduction'
    : s.startsWith('#')
      ? s.split('\n')[0].replace(/^#+ /, '')
      : s.startsWith('You are powered')
        ? 'Model'
        : 'Environment';
if (!Number.isInteger(actual) || tools.length < 2)
  throw Error('Se requieren usage y al menos dos herramientas');
async function count(messages, tools) {
  const request = { ...options, stream: false, max_tokens: 1, messages };
  delete request.max_completion_tokens;
  if (tools?.length) Object.assign(request, { tools, tool_choice });
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
    },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw Error('HTTP ' + response.status);
  const tokens = (await response.json()).usage?.prompt_tokens;
  if (!Number.isInteger(tokens)) throw Error('Falta usage.prompt_tokens');
  return tokens;
}
const base = await count([user]);
const result = { model: body.model, actual, base, sections: [], tools: [] };
let prefix = '',
  previous = base;
for (const [i, s] of sections.entries()) {
  prefix += s;
  const total = await count([{ ...system, content: prefix }, user]);
  result.sections.push({
    name: label(s, i),
    bytes: Buffer.byteLength(s),
    tokens: total - previous,
  });
  previous = total;
}
result.system = previous - base;
previous = base;
for (const [i, tool] of tools.entries()) {
  const total = await count([user], tools.slice(0, i + 1));
  result.tools.push({
    name: tool.function.name,
    bytes: Buffer.byteLength(JSON.stringify(tool)),
    parameterBytes: Buffer.byteLength(JSON.stringify(tool.function.parameters)),
    tokens: total - previous,
  });
  previous = total;
}
result.toolBlock = previous - base;
// Aislar el marco de herramientas incluido al añadir la primera función.
// Se compara la segunda sola con su incremento tras la primera.
const wrapper = (await count([user], [tools[1]])) - base - result.tools[1].tokens;
result.toolTemplate = wrapper;
result.tools[0].tokens -= wrapper;
const empty = tools.map((t) => ({
  ...t,
  function: { ...t.function, parameters: { type: 'object', properties: {} } },
}));
previous = base + wrapper;
for (const [i, row] of result.tools.entries()) {
  const total = await count([user], empty.slice(0, i + 1));
  row.emptyTokens = total - previous;
  row.parameterTokens = row.tokens - row.emptyTokens;
  previous = total;
}
result.withoutParameters = previous - base;
result.full = await count(messages, tools);
result.residual = result.full - base - result.system - result.toolBlock;
console.log(JSON.stringify(result, null, 2));
if (result.full !== actual || result.residual !== 0) process.exitCode = 1;
