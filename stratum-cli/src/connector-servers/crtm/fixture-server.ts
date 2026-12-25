/**
 * Server de fixtures del conector CRTM, **solo para los evals** (`stratum eval`,
 * M24). Sirve las mismas tools que `server.ts` sobre los GTFS recortados de
 * `fixtures/`, con el reloj del proceso (el simulado del escenario) y sin red.
 *
 * Nunca va en la imagen de la caja. `STRATUM_CRTM_FIXTURES` es la carpeta
 * `fixtures/` (obligatoria: en un bundle, `import.meta.url` no apunta a ella).
 *
 * Un miércoles a las 18:36, el 651 (interurbano) sale de Moncloa hacia
 * Majadahonda a las 19:01 y a las 22:03.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpServer, serveStdio } from '../lib/mcp-stdio.js';
import { indexFile } from './index-build.js';
import { ModeIndex } from './queries.js';
import { buildAllFixtureIndexes } from './test-helpers.js';
import { createCrtmTools } from './tools.js';

async function main(): Promise<void> {
  const fixtures = process.env.STRATUM_CRTM_FIXTURES;
  if (!fixtures || !existsSync(join(fixtures, 'interurbano'))) {
    process.stderr.write('[crtm-fixture] STRATUM_CRTM_FIXTURES no apunta a fixtures/\n');
    process.exit(2);
  }
  // Los índices son pequeños: se construyen antes de contestar a `initialize`,
  // en una carpeta propia que se borra al salir.
  const dir = mkdtempSync(join(tmpdir(), 'stratum-crtm-fixture-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  await buildAllFixtureIndexes(dir, fixtures);
  serveStdio(
    createMcpServer(
      { name: 'crtm', version: '1.0.0-fixture' },
      createCrtmTools({
        open: async (mode) => ModeIndex.open(join(dir, indexFile(mode))),
        unavailable: (mode) => `No hay horarios de ${mode}.`,
      }),
    ),
  );
}

void main();
