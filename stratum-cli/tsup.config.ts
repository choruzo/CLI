import { defineConfig } from 'tsup';
import { readFileSync } from 'fs';

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8')) as { version: string };

export default defineConfig([
  {
    entry: {
      index: 'src/cli/index.ts',
      plugin: 'src/plugins/api.ts',
      // M20: server de fixtures de Renfe para `stratum eval` (nunca va en la imagen de la caja).
      'eval-connectors/renfe': 'src/connector-servers/renfe/fixture-server.ts',
      // M24: los demás, con fixtures o contra el mundo falso de los evals (tampoco van en la imagen).
      'eval-connectors/google': 'src/connector-servers/google/fixture-server.ts',
      'eval-connectors/open-meteo': 'src/connector-servers/open-meteo/fixture-server.ts',
      'eval-connectors/aemet': 'src/connector-servers/aemet/fixture-server.ts',
      'eval-connectors/crtm': 'src/connector-servers/crtm/fixture-server.ts',
      // M25: el worker de voz, en su propio proceso (lo lanza `client.ts` con IPC).
      'voice-worker': 'src/voice/worker.ts',
    },
    format: ['esm'],
    target: 'node22',
    clean: true,
    dts: { entry: { plugin: 'src/plugins/api.ts' } },
    shims: true,
    splitting: true,
    // Ink usa throttle de es-toolkit/compat. Resolverlo en el build evita abrir
    // cientos de módulos al arrancar la TUI. React y Yoga siguen externos.
    noExternal: ['ink', 'es-toolkit'],
    // Dependencias CommonJS de Ink (signal-exit y react-reconciler) dentro de ESM.
    banner: {
      js: "import { createRequire as createNodeRequire } from 'node:module'; const require = createNodeRequire(import.meta.url);",
    },
    bundle: true,
    // Dependencias opcionales nativas / pesadas: nunca se bundlean. Se resuelven
    // en runtime vía import dinámico y degradan si no están instaladas.
    // `ssh2` no es opcional, pero resuelve su binding nativo (`cpu-features`,
    // `sshcrypto.node`) con requires dinámicos y degrada a JS puro: bundlearlo
    // rompe esa resolución.
    external: [
      'react-devtools-core',
      '@xenova/transformers',
      'better-sqlite3',
      'sqlite-vec',
      'ssh2',
      'onnxruntime-node',
    ],
    define: {
      __VERSION__: JSON.stringify(pkg.version),
    },
  },
  // Conectores (M20): Open-Meteo, Renfe, CRTM, AEMET y Home Assistant: un único .mjs autocontenido (zod incluido) que corre
  // en un contenedor sin node_modules. Nunca importa el runtime de Stratum
  // (lo vigila src/connector-servers/architecture.test.ts).
  {
    entry: {
      'open-meteo/server': 'src/connector-servers/open-meteo/server.ts',
      'renfe/server': 'src/connector-servers/renfe/server.ts',
      'crtm/server': 'src/connector-servers/crtm/server.ts',
      'aemet/server': 'src/connector-servers/aemet/server.ts',
      'home-assistant/server': 'src/connector-servers/home-assistant/server.ts',
      'drive/server': 'src/connector-servers/drive/server.ts',
      'google/server': 'src/connector-servers/google/server.ts',
      'grocy/server': 'src/connector-servers/grocy/server.ts',
    },
    outDir: 'box-image/connectors',
    format: ['esm'],
    outExtension: () => ({ js: '.mjs' }),
    target: 'node22',
    platform: 'node',
    bundle: true,
    noExternal: [/.*/],
    splitting: false,
    clean: true,
    sourcemap: false,
    dts: false,
  },
]);
