import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';

// Resuelve las clases del build actual sin depender del hash de los chunks.
export function probeEnv() {
  const dist = new URL('../../dist/', import.meta.url);
  const chunks = readdirSync(dist)
    .filter((name) => /^chunk-.*\.js$/.test(name))
    .map((name) => new URL(name, dist));
  function locate(name) {
    const matches = chunks.filter((url) =>
      readFileSync(url, 'utf8').includes('var ' + name + ' = class {'),
    );
    if (matches.length !== 1) throw new Error('No se pudo identificar ' + name + ' en dist');
    return matches[0].href;
  }
  const probe = new URL('./response-probe.mjs', import.meta.url);
  return {
    NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? '') + ' --import=' + probe.href).trim(),
    STRATUM_BENCH_AGENT: locate('StratumAgent'),
    STRATUM_BENCH_PROVIDER: locate('OpenAICompatible'),
  };
}

export function tcpConnect(baseUrl) {
  const url = new URL(baseUrl);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const socket = createConnection(port, url.hostname);
    socket.setTimeout(5000, () => socket.destroy(new Error('Timeout TCP')));
    socket.once('error', reject);
    socket.once('connect', () => {
      const ms = performance.now() - start;
      socket.destroy();
      resolve(Number(ms.toFixed(2)));
    });
  });
}

export function breakdown(project, enter, visible) {
  const m = JSON.parse(readFileSync(join(project, 'timing.json'), 'utf8'));
  const times = [
    enter,
    m.turn,
    m.provider,
    m.fetch,
    m.headers,
    m.thinking ?? m.text,
    m.text,
    visible,
  ];
  if (m.requests !== 1 || times.some((v, i) => !Number.isFinite(v) || (i && v < times[i - 1]))) {
    throw new Error('Se requiere una petición con contenido y marcas de tiempo ordenadas');
  }
  return {
    dispatch: m.turn - enter,
    context: m.provider - m.turn,
    serialize: m.fetch - m.provider,
    headers: m.headers - m.fetch,
    firstDelta: (m.thinking ?? m.text) - m.headers,
    hasReasoning: !!m.thinking,
    proxyCacheHit: m.proxyCacheHit,
    reasoningToText: m.thinking ? m.text - m.thinking : null,
    display: visible - m.text,
    proxyOverhead: m.proxyOverhead,
    promptTokens: m.promptTokens,
    cached: m.cached,
    reasoningTokens: m.reasoningTokens,
  };
}
