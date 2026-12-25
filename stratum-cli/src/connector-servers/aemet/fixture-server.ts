/**
 * El conector AEMET contra un tiempo y unos avisos inventados, **solo para los
 * evals** (M24): el código es el de `server.ts`, con `fetch` hacia
 * `STRATUM_AEMET_WORLD` (`src/eval/worlds/weather.ts`, en loopback). Nunca va en la
 * imagen de la caja.
 */
import { createMcpServer, serveStdio } from '../lib/mcp-stdio.js';
import { worldFetch } from '../lib/test-helpers.js';
import { AemetForecast } from './forecast.js';
import { createAemetTools } from './tools.js';
import { AemetAvisos } from './warnings.js';

const fetchImpl = worldFetch('STRATUM_AEMET_WORLD');

serveStdio(
  createMcpServer(
    { name: 'aemet', version: '1.1.0-fixture' },
    createAemetTools({
      forecast: new AemetForecast({ fetchImpl }),
      avisos: new AemetAvisos({ fetchImpl }),
    }),
  ),
);
