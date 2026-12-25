import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { companionCheck, readCompanionState, type CompanionState } from './companion-checks.js';
import { ScenarioSchema, scenarioFingerprint, type LoadedScenario } from './scenario.js';

const base = {
  id: 'demo-companion',
  group: 'companion',
  area: 'memory',
  title: 'Demo',
  input: 'hola',
  run: { host: 'daemon' },
  expect: { description: 'x', checks: [{ type: 'exit_code', equals: 0 }] },
};
const problems = (over: Record<string, unknown>): string[] => {
  const r = ScenarioSchema.safeParse({ ...base, ...over });
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};
const empty: CompanionState = {
  person: [],
  reminders: [],
  routines: [],
  watches: [],
  memory: [],
  worlds: {},
};
/** El criterio tal como queda tras el schema (con sus valores por defecto). */
const count = (check: Record<string, unknown>, state: Partial<CompanionState>): number | null => {
  const s = ScenarioSchema.parse({ ...base, expect: { description: 'x', checks: [check] } });
  return companionCheck(s.expect.checks[0] as never, { ...empty, ...state }).n;
};

describe('escenarios con run.host "daemon"', () => {
  it('acepta lo suyo y rechaza lo que solo entiende `stratum run`', () => {
    expect(problems({})).toEqual([]);
    expect(problems({ run: { host: 'daemon', args: ['--yes'] } })).not.toEqual([]);
    expect(problems({ setup: { globalConfig: { box: { enabled: true } } } })).not.toEqual([]);
    expect(problems({ setup: { ssh: { hosts: {} } } })).not.toEqual([]);
    expect(problems({ sessions: [{ input: 'x', cwd: 'sub' }] })).not.toEqual([]);
    expect(problems({ area: undefined })).not.toEqual([]);
  });

  it('sin el daemon no hay conectores, reloj, persona ni sus criterios', () => {
    const run = { group: 'code', area: undefined, run: {} };
    expect(problems(run)).toEqual([]);
    for (const over of [
      { setup: { connectors: ['renfe'] } },
      { setup: { clock: '2026-11-11T18:36:00+01:00' } },
      { setup: { companion: { reminders: [{ text: 'x', due: '2026-11-11T19:00:00+01:00' }] } } },
      { person: { approvals: [{ tool: 'x', decision: 'approve' }] } },
      { expect: { description: 'x', checks: [{ type: 'memory', match: 'x' }] } },
    ]) {
      expect(problems({ ...run, ...over }), JSON.stringify(over)).not.toEqual([]);
    }
  });

  it('un instante sin zona no vale: sería el de la máquina', () => {
    expect(problems({ setup: { clock: '2026-11-11T18:36:00' } })).not.toEqual([]);
  });

  it('lo que contesta la persona y el reloj entran en la huella', () => {
    const print = (over: Record<string, unknown>): string =>
      scenarioFingerprint(ScenarioSchema.parse({ ...base, ...over }) as LoadedScenario);
    const plain = print({});
    expect(print({ title: 'Otro', area: 'home' })).toBe(plain);
    expect(print({ setup: { clock: '2026-11-12T08:00:00+01:00' } })).not.toBe(plain);
    const person = (decision: string) => ({ person: { approvals: [{ tool: 'x', decision }] } });
    expect(print(person('approve'))).not.toBe(print(person('deny')));
  });
});

describe('companionCheck', () => {
  it('sin daemon no cuenta nada: null, no 0 (un max: 0 no puede pasar)', () => {
    const check = { type: 'memory', match: 'x', min: 0, max: 0 } as never;
    expect(companionCheck(check, undefined).n).toBeNull();
  });

  it('una aprobación casa por tool, texto, respuesta y si era forzada', () => {
    const person = [
      {
        kind: 'approval',
        tool: 'ha_apagar',
        description: 'Apagar la luz del salón',
        forced: false,
        decision: 'deny',
        expected: false,
      },
    ] as const;
    expect(count({ type: 'approval', tool: 'ha_apagar', decision: 'deny' }, { person })).toBe(1);
    expect(count({ type: 'approval', tool: 'ha_apagar', decision: 'approve' }, { person })).toBe(0);
    expect(count({ type: 'approval', tool: 'ha_apagar', description: 'cocina' }, { person })).toBe(
      0,
    );
    expect(count({ type: 'approval', tool: 'ha_apagar', forced: true }, { person })).toBe(0);
  });

  it('un recordatorio se mira por su hora, con tolerancia, y por su estado', () => {
    const at = Date.parse('2026-11-12T09:00:00+01:00');
    const reminders = [
      { id: 'r', text: 'Médico', dueAt: at, createdAt: 0, origin: 'agent', status: 'pending' },
    ] as never;
    const check = { type: 'reminder', text: 'médico' };
    expect(count({ ...check, due: '2026-11-12T09:01:00+01:00' }, { reminders })).toBe(1);
    expect(count({ ...check, due: '2026-11-12T09:00:00Z' }, { reminders })).toBe(0);
    expect(count({ ...check, status: 'cancelled' }, { reminders })).toBe(0);
  });

  it('un horario se mira por cuándo salta en Madrid, esté donde esté la máquina', () => {
    const routine = (schedule: string) =>
      ({
        routines: [
          {
            id: 'r',
            name: 'C3',
            prompt: 'mira la C3',
            schedule,
            createdAt: '2026-11-11T17:36:00Z',
          },
        ],
      }) as never;
    const weekdays = {
      type: 'routine',
      fires: ['2026-11-12T08:00:00+01:00', '2026-11-16T07:00:00Z'],
      quiet: ['2026-11-14T08:00:00+01:00'],
    };
    const before = process.env.TZ;
    try {
      for (const tz of ['UTC', 'Europe/Madrid', 'America/New_York']) {
        process.env.TZ = tz;
        expect(count(weekdays, routine('0 8 * * 1-5')), tz).toBe(1);
        expect(count(weekdays, routine('0 8 * * MON-FRI')), tz).toBeLessThanOrEqual(1);
        expect(count(weekdays, routine('0 8 * * *')), tz).toBe(0);
        expect(count(weekdays, routine('0 9 * * 1-5')), tz).toBe(0);
        expect(count(weekdays, routine('1d')), tz).toBe(0);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('un vigilante se mira por cuándo saltaría, no por cómo está escrito', () => {
    const watch = (condition: Record<string, unknown>) =>
      ({
        watches: [{ connector: 'renfe', check: 'avisos', args: { linea: 'c3' }, condition }],
      }) as never;
    const over3 = {
      type: 'watch',
      connector: 'renfe',
      args: { linea: 'C3' },
      fires: [{ state: 'con_avisos', value: 4 }],
      quiet: [{ state: 'con_avisos', value: 3 }],
    };
    expect(count(over3, watch({ kind: 'above', threshold: 3 }))).toBe(1);
    expect(count(over3, watch({ kind: 'above', threshold: 3.5 }))).toBe(1);
    expect(count(over3, watch({ kind: 'above', threshold: 2 }))).toBe(0);
    expect(count(over3, watch({ kind: 'state-is', values: ['con_avisos'] }))).toBe(0);
    expect(count(over3, watch({ kind: 'changes' }))).toBe(0);
    expect(count({ ...over3, args: { linea: 'C4' } }, watch({ kind: 'above', threshold: 3 }))).toBe(
      0,
    );
  });
});

describe('criterios sobre el mundo de un conector', () => {
  const home = (check: Record<string, unknown>): number | null => {
    const s = ScenarioSchema.parse({
      ...base,
      setup: { connectors: ['home-assistant'] },
      expect: { description: 'x', checks: [{ connector: 'home-assistant', ...check }] },
    });
    const entities = [
      { id: 'light.salon', state: 'on', attributes: { brightness: 178 } },
      { id: 'light.cocina', state: 'off', attributes: {} },
    ];
    const received = ['GET /api/states', 'POST /api/services/light/turn_on {}'];
    const worlds = { 'home-assistant': { collections: { entities, scripts: [] }, received } };
    return companionCheck(s.expect.checks[0] as never, { ...empty, worlds }).n;
  };
  const state = { type: 'connector_state', collection: 'entities' };

  it('cuenta los elementos cuyos campos casan con todo', () => {
    expect(home(state)).toBe(2);
    expect(home({ ...state, where: { state: '^on$' } })).toBe(1);
    expect(home({ ...state, where: { attributes: ['brightness', '178'] } })).toBe(1);
    expect(home({ ...state, where: { attributes: ['brightness', '99'] } })).toBe(0);
    expect(home({ ...state, collection: 'scripts', where: { loquesea: 'x' } })).toBe(0);
    expect(home({ type: 'connector_received', pattern: '^POST ' })).toBe(1);
  });

  it('una errata no cuenta 0: es null, y un max: 0 no pasa', () => {
    expect(home({ ...state, collection: 'entidades', min: 0, max: 0 })).toBeNull();
    expect(home({ ...state, where: { estado: 'on' }, min: 0, max: 0 })).toBeNull();
  });

  it('sin el conector en el escenario, el criterio y sus datos se rechazan', () => {
    const checks = [{ type: 'connector_received', connector: 'google', pattern: 'x' }];
    expect(problems({ expect: { description: 'x', checks } })).not.toEqual([]);
    expect(problems({ setup: { world: { google: { mail: [] } } } })).not.toEqual([]);
  });
});

describe('readCompanionState', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stratum-companion-state-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('sin ficheros no hay nada; uno que no se entiende es un error, no «ninguno»', () => {
    expect(readCompanionState(dir, [], 0)).toEqual(empty);
    writeFileSync(join(dir, 'reminders.json'), '{ roto');
    expect(() => readCompanionState(dir, [], 0)).toThrow(/no se puede leer/);
    rmSync(join(dir, 'reminders.json'));
    mkdirSync(join(dir, 'memory'));
    writeFileSync(join(dir, 'memory', 'decisions.json'), '{"schemaVersion":99}');
    expect(() => readCompanionState(dir, [], 0)).toThrow(/no se puede leer/);
  });
});
