/**
 * M20/M24 — los conectores de un escenario (`setup.connectors`), servidos por su
 * **server de fixtures** (`connector-servers/<id>/fixture-server.ts`: datos y
 * reloj fijos). Los lanza el `docker` falso del escenario (`sandbox-host.ts`) en
 * lugar del server de la caja: para el runtime son conectores activos como
 * cualquier otro, con su skill y sus declaraciones.
 *
 * Home Assistant y Google no tienen fixtures sino un **mundo con estado** en el
 * runner (`worlds/`): se lanza su server, y lo falso es el servicio al que llama.
 *
 * Las fixtures de Renfe viven en el código fuente, así que sus escenarios solo corren
 * desde un checkout de Stratum (con tsx o con `dist/` construido en él); desde
 * un paquete instalado se saltan.
 */
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import type { FixtureLaunch } from './sandbox-host.js';
import type { FixtureConnector } from './scenario.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Desde el código fuente (tsx, Vitest) o desde `dist/` (todo en un `index.js`). */
const FROM_SOURCE = import.meta.url.endsWith('.ts');

interface FixtureSpec {
  /** Entrada del server: el `.ts` con tsx, o su bundle. */
  entry: string;
  env: Record<string, string>;
}

/** Sube desde `dist/` (o `src/eval/`) hasta el checkout que tenga esa carpeta. */
function findInCheckout(rel: string): string | null {
  let dir = HERE;
  for (let i = 0; i < 4; i++) {
    const candidate = join(dir, rel);
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  return null;
}

function fixtureSpec(id: FixtureConnector, worldUrl?: string): FixtureSpec | null {
  const source = join(HERE, '..', 'connector-servers', id);
  if (id === 'home-assistant') {
    // El server de producción, tal cual: la casa falsa le llega por `HA_URL`.
    const entry = FROM_SOURCE
      ? join(source, 'server.ts')
      : findInCheckout(join('box-image', 'connectors', id, 'server.mjs'));
    return entry && existsSync(entry) ? { entry, env: {} } : null;
  }
  if (id === 'google') {
    const entry = FROM_SOURCE
      ? join(source, 'fixture-server.ts')
      : join(HERE, 'eval-connectors', `${id}.js`);
    if (!existsSync(entry)) return null;
    return { entry, env: { STRATUM_GOOGLE_WORLD: worldUrl ?? '' } };
  }
  const fixtures = findInCheckout(join('src', 'connector-servers', id, 'fixtures'));
  if (!fixtures) return null;
  const entry = FROM_SOURCE
    ? join(HERE, '..', 'connector-servers', id, 'fixture-server.ts')
    : join(HERE, 'eval-connectors', `${id}.js`);
  if (!existsSync(entry)) return null;
  return { entry, env: { [`STRATUM_${id.toUpperCase()}_FIXTURES`]: fixtures } };
}

/** Motivo por el que los conectores del escenario no pueden servirse aquí, o null. */
export function connectorFixturesProblem(ids: readonly FixtureConnector[]): string | null {
  const missing = ids.filter((id) => !fixtureSpec(id));
  if (missing.length === 0) return null;
  return `requiere un checkout de Stratum con las fixtures de ${missing.join(', ')} (y dist/ construido si no es con tsx)`;
}

/**
 * Cómo lanzar el server de fixtures de cada conector. `runtime` es cómo se lanza
 * Node en el escenario (el `SpawnSpec` de la CLI sin su entrada: con tsx, lleva
 * su loader); `env`, lo que comparten todos (el reloj).
 */
export function connectorFixtureLaunches(
  ids: readonly FixtureConnector[],
  runtime: { command: string; args: string[] },
  env: Record<string, string>,
  /** Dónde escucha el mundo falso de cada conector que lo tiene. */
  worldUrls: Partial<Record<FixtureConnector, string>> = {},
): Record<string, FixtureLaunch> {
  return Object.fromEntries(
    ids.map((id) => {
      const spec = fixtureSpec(id, worldUrls[id]);
      if (!spec) throw new Error(`conector ${id}: sin server de fixtures`);
      return [
        id,
        {
          command: runtime.command,
          args: [...runtime.args, spec.entry],
          env: { ...env, ...spec.env },
        },
      ];
    }),
  );
}
