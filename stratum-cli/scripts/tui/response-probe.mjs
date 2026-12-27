// Solo se precarga en el proceso de prueba. No se guarda texto, claves ni cabeceras completas.
import { writeFileSync } from 'node:fs';

const { StratumAgent } = await import(process.env.STRATUM_BENCH_AGENT);
const { OpenAICompatible } = await import(process.env.STRATUM_BENCH_PROVIDER);
const marks = { requests: 0 };
const runTurn = StratumAgent.prototype.runTurn;
StratumAgent.prototype.runTurn = function (...args) {
  marks.turn = Date.now();
  return runTurn.apply(this, args);
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (!String(url).endsWith('/chat/completions')) return originalFetch(url, opts);
  // Control sintético: mismo transporte, modelo y opciones de generación.
  // Se elimina el contexto solo en esta petición del proceso de prueba.
  if (process.env.STRATUM_BENCH_PROMPT) {
    const body = JSON.parse(opts.body);
    body.messages = [{ role: 'user', content: process.env.STRATUM_BENCH_PROMPT }];
    delete body.tools;
    delete body.tool_choice;
    opts = { ...opts, body: JSON.stringify(body) };
  }
  opts = { ...opts, headers: { ...opts.headers, 'Cache-Control': 'no-cache' } };
  marks.requests++;
  marks.fetch = Date.now();
  const response = await originalFetch(url, opts);
  marks.headers = Date.now();
  marks.proxyCacheHit = response.headers.get('x-litellm-cache-hit');
  const overhead = response.headers.get('x-litellm-overhead-duration-ms');
  if (overhead && Number.isFinite(Number(overhead))) marks.proxyOverhead = Number(overhead);
  return response;
};
const complete = OpenAICompatible.prototype.complete;
OpenAICompatible.prototype.complete = async function* (...args) {
  marks.provider = Date.now();
  for await (const chunk of complete.apply(this, args)) {
    const delta = chunk.choices?.[0]?.delta;
    if (delta?.reasoning_content || delta?.reasoning) marks.thinking ??= Date.now();
    if (delta?.content) marks.text ??= Date.now();
    if (chunk.usage) {
      marks.promptTokens = chunk.usage.prompt_tokens;
      marks.cached = chunk.usage.prompt_tokens_details?.cached_tokens;
      marks.reasoningTokens = chunk.usage.completion_tokens_details?.reasoning_tokens;
    }
    yield chunk;
  }
  writeFileSync('timing.json', JSON.stringify(marks));
};
