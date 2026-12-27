import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launch } from './harness.mjs';

const name = process.argv[2] ?? 'litellm';
const source = JSON.parse(readFileSync(join(homedir(), '.stratum', '.stratumrc.json'), 'utf8'));
const provider = source.provider.providers[name];
if (!provider) throw new Error('Proveedor global desconocido');
// El harness escribe config en un HOME temporal. Mantener la clave en el entorno.
const env = {};
if (provider.apiKey && !provider.apiKey.includes('${')) {
  env.STRATUM_BENCH_KEY = provider.apiKey;
  provider.apiKey = '${STRATUM_BENCH_KEY}';
}
const config = {
  provider: { default: name, providers: { [name]: provider } },
  memory: { autoExtract: false },
};
const prompt = 'Escribe solo el nombre en español del color del cielo despejado. Sin herramientas.';
for (let sample = 0; sample < 6; sample++) {
  const start = performance.now();
  const t = launch({ config, env, args: ['chat', '--read-only', '--no-plugins'] });
  try {
    await t.waitForBanner(30000);
    const ready = performance.now();
    t.paste(prompt);
    await t.waitFor(/cielo despejado/, 5000);
    const sent = performance.now();
    t.paste('\r');
    await t.waitFor(/\bazul\b/i, 90000);
    const visible = performance.now();
    await t.waitForIdle();
    console.log(
      JSON.stringify({
        model: provider.model,
        sample,
        startup: Math.round(ready - start),
        input: Math.round(sent - ready),
        response: Math.round(visible - sent),
        total: Math.round(visible - start),
      }),
    );
  } catch {
    // Los errores del harness incluyen la pantalla completa del terminal.
    throw new Error(
      `Muestra ${sample} fallida. Comprueba el proveedor y que la respuesta sea «azul».`,
    );
  } finally {
    await t.close();
  }
}
