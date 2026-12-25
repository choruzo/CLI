/**
 * El conector Open-Meteo contra un tiempo inventado, **solo para los evals**
 * (M24): el código es el de `server.ts`, con `fetch` hacia
 * `STRATUM_OPEN_METEO_WORLD` (`src/eval/worlds/weather.ts`, en loopback). Nunca va
 * en la imagen de la caja.
 */
import { createMcpServer, serveStdio } from '../lib/mcp-stdio.js';
import { worldFetch } from '../lib/test-helpers.js';
import { createOpenMeteoTools } from './tools.js';

serveStdio(
  createMcpServer(
    { name: 'open-meteo', version: '1.0.0-fixture' },
    createOpenMeteoTools({ fetch: worldFetch('STRATUM_OPEN_METEO_WORLD') }),
  ),
);
