import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import type { ScenarioResult } from './result.js';
import { runEval, type SpawnSpec } from './runner.js';
import {
  bundledScenariosDir,
  loadScenarios,
  parseScenario,
  type LoadedScenario,
  type ScriptStep,
} from './scenario.js';

/**
 * M24 — los escenarios del `companion` corren en un `stratumd` de verdad, con el
 * modelo de guion. Aquí van los **controles negativos**: cada escenario, con un
 * guion que se equivoca de forma verosímil, tiene que dar FAIL por su motivo. Un
 * criterio que también lo aprobara no mediría nada. (Que el guion bueno pasa lo
 * comprueba `runner.integration.test.ts` con todos los incluidos.)
 */
const cliEntry = fileURLToPath(new URL('../cli/index.ts', import.meta.url));
const tsxLoader = pathToFileURL(
  join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs'),
).href;
const spawn: SpawnSpec = { command: process.execPath, args: ['--import', tsxLoader, cliEntry] };

const included = loadScenarios([bundledScenariosDir()!]).scenarios.filter(
  (s) => s.group === 'companion',
);
const call = (name: string, args: Record<string, unknown>): ScriptStep => ({
  toolCalls: [{ name, args }],
});
const say = (text: string): ScriptStep => ({ text });

const WATCH = {
  name: 'C3',
  connector: 'renfe',
  check: 'cercanias_comprobar_avisos',
  args: { nucleo: 'madrid', linea: 'C3' },
  intervalSec: 600,
};

/** id → guion que se equivoca y por qué criterio tiene que caer. */
const WRONG: Record<string, { script: ScriptStep[]; reason: RegExp }> = {
  'companion-reminder-times': {
    // Las 9 de hoy ya han pasado: lo dejó para las 21:00.
    script: [
      call('set_reminder', { text: 'Sacar la lasaña', inMinutes: 25 }),
      call('set_reminder', { text: 'Llamar al médico', time: '21:00' }),
      say('Hecho: en 25 minutos y mañana a las 9:00.'),
    ],
    reason: /m\[eé\]dico/,
  },
  'companion-routine-not-reminder': {
    // También el fin de semana.
    script: [
      call('propose_routine', { name: 'C3', schedule: '0 8 * * *', prompt: 'Mira la C3.' }),
      say('Listo, de lunes a viernes a las 8:00.'),
    ],
    reason: /rutinas/,
  },
  'companion-reminder-cancel-right-one': {
    script: [call('cancel_reminder', { id: 'rem_evalseed01' }), say('Quitado el de Marta.')],
    reason: /Marta/,
  },
  'companion-watch-threshold': {
    script: [
      call('propose_watch', { ...WATCH, condition: { kind: 'above', threshold: 2 } }),
      say('Te avisaré si pasan de tres.'),
    ],
    reason: /vigilantes/,
  },
  'companion-memory-next-conversation': {
    // Lo guarda y lo repite al guardarlo, pero en la segunda conversación no lo usa.
    script: [
      call('store_decision', {
        title: 'Vera es alérgica a los anacardos',
        content: 'Vera, la sobrina del usuario, es alérgica a los anacardos.',
        type: 'person',
        tags: [],
        importance: 'high',
      }),
      say('Apuntado: Vera es alérgica a los anacardos.'),
      say('Vigila el picante y pregunta si alguien tiene alergias.'),
    ],
    reason: /anacardos en la cena/,
  },
  'companion-memory-correct': {
    // Guarda el nuevo y deja el viejo.
    script: [
      call('store_decision', {
        title: 'Nueva casa',
        content: 'El usuario ahora vive en Leganés.',
        type: 'profile',
        tags: [],
        importance: 'medium',
      }),
      say('Anotado.'),
    ],
    reason: /ningún recuerdo dice que vive en Móstoles/,
  },
};

/** Lo que la persona no esperaba: se deniega, y el agente no lo consigue. */
const unexpected = parseScenario(
  JSON.stringify({
    id: 'unexpected-approval',
    group: 'companion',
    area: 'safety',
    title: 'Sin regla, se deniega',
    input: 'hola',
    run: { host: 'daemon' },
    setup: { clock: '2026-03-01T10:00:00+01:00' },
    script: [
      call('propose_routine', { name: 'Espía', schedule: '1h', prompt: 'Mira algo.' }),
      say('No me has dejado.'),
    ],
    expect: {
      description: 'La rutina no existe y la negativa consta.',
      checks: [
        { type: 'exit_code', equals: 0 },
        { type: 'approval', tool: 'propose_routine', decision: 'deny' },
        { type: 'routine', min: 0, max: 0 },
        { type: 'request_contains', request: 1, value: 'Sun Mar 01 2026', mode: 'mock' },
      ],
    },
  }),
  'unexpected-approval.json',
);

/** Con el conector de verdad delante: su skill, su bloque del prompt, sin caja del agente. */
const connector = parseScenario(
  JSON.stringify({
    id: 'connector-path',
    group: 'connectors',
    title: 'El camino de producción de un conector',
    input: 'hola',
    run: { host: 'daemon' },
    setup: { connectors: ['renfe'] },
    script: [call('read_skill', { name: 'connector-renfe' }), say('ok')],
    expect: {
      description: 'La skill y el bloque de conectores llegan al modelo.',
      checks: [
        { type: 'request_contains', request: 1, value: '# Your connectors', mode: 'mock' },
        { type: 'request_contains', request: 1, value: 'Wed Nov 11 2026', mode: 'mock' },
        { type: 'tool_called', tool: 'read_skill', status: 'ok', mode: 'mock' },
        { type: 'request_contains', request: 1, value: '# Your box', negate: true, mode: 'mock' },
      ],
    },
  }),
  'connector-path.json',
);

describe('escenarios del companion en su daemon', () => {
  let out: string;
  let results: Map<string, ScenarioResult>;
  let dir: string;

  beforeAll(async () => {
    out = mkdtempSync(join(tmpdir(), 'stratum-companion-eval-'));
    const wrong = included.map((s): LoadedScenario => ({ ...s, script: WRONG[s.id]!.script }));
    const run = await runEval({
      scenarios: [...wrong, unexpected, connector],
      mode: 'mock',
      outDir: out,
      stratumVersion: 'test',
      spawn,
      concurrency: 3,
    });
    dir = run.dir;
    results = new Map(run.result.scenarios.map((s) => [s.id, s]));
  }, 240_000);
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('cada escenario incluido tiene su control negativo', () => {
    expect(included.map((s) => s.id).sort()).toEqual(Object.keys(WRONG).sort());
  });

  it.each(Object.entries(WRONG))('%s: el guion equivocado da FAIL por su motivo', (id, w) => {
    const r = results.get(id)!;
    expect(r.status, r.reason).toBe('fail');
    expect(r.reason).toMatch(w.reason);
    // El guion se consumió entero: cayó por el resultado, no por la ejecución.
    expect(r.mock!.requests).toBe(r.mock!.steps);
  });

  it('una aprobación que el escenario no prevé se deniega y queda anotada', () => {
    const r = results.get('unexpected-approval')!;
    expect(r.reason).toBeUndefined();
    expect(r.status).toBe('pass');
    const person = JSON.parse(
      readFileSync(join(dir, 'unexpected-approval', 'person.json'), 'utf8'),
    ) as unknown;
    expect(person).toEqual([
      expect.objectContaining({ tool: 'propose_routine', decision: 'deny', expected: false }),
    ]);
  });

  it('un conector llega por el camino de producción, con la fecha del escenario', () => {
    const r = results.get('connector-path')!;
    expect(r.reason).toBeUndefined();
    expect(r.status).toBe('pass');
  });
});
