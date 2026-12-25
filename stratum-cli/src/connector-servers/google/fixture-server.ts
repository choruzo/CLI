/**
 * El conector de Google contra un mundo falso, **solo para los evals** (`stratum
 * eval`, M24): el código es el de `server.ts`; lo único distinto es que `fetch`
 * lleva las URL de Google a `STRATUM_GOOGLE_WORLD`, un servidor en loopback con
 * datos inventados (`src/eval/worlds/google.ts`).
 *
 * Nunca va en la imagen de la caja. Sin esa variable, o si no es loopback, no
 * arranca: jamás habla con Google.
 */
import { createMcpServer, serveStdio } from '../lib/mcp-stdio.js';
import { createGoogleTools } from './tools.js';

const world = process.env.STRATUM_GOOGLE_WORLD ?? '';
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(world)) {
  process.stderr.write('[google-fixture] STRATUM_GOOGLE_WORLD no es una URL de loopback\n');
  process.exit(2);
}

const toWorld: typeof fetch = (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  return fetch(`${world}${url.pathname}${url.search}`, init);
};

serveStdio(
  createMcpServer(
    { name: 'google', version: '1.3.0-fixture' },
    createGoogleTools({
      fetch: toWorld,
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      refreshToken: process.env.GOOGLE_REFRESH_TOKEN,
    }),
  ),
);
