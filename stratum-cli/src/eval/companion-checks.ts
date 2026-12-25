/**
 * M24 — qué dejó el `companion` de un escenario: sus recordatorios, rutinas,
 * vigilantes y recuerdos, leídos de sus ficheros con el daemon ya parado, y lo
 * que se le pidió a la persona. Se puntúa el efecto, no cómo lo escribió: un
 * horario por cuándo salta y una condición por cuándo se cumple.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { DecisionStore, type DecisionRecord } from '../memory/decisions.js';
import type { ProtocolReminder } from '../protocol/index.js';
import { ReminderStore, remindersFile } from '../reminders/store.js';
import { nextFire, parseSchedule } from '../routines/schedule.js';
import { RoutineStore, routinesFile, type Routine } from '../routines/store.js';
import { conditionHolds } from '../watches/condition.js';
import { WatchStore, watchesFile, type StoredWatch } from '../watches/store.js';
import { TIME_ZONE, type PersonAnswer } from './daemon-host.js';
import type { ScenarioCheck, WorldConnector } from './scenario.js';
import type { WorldState } from './worlds/world.js';

export interface CompanionState {
  person: readonly PersonAnswer[];
  reminders: readonly ProtocolReminder[];
  routines: readonly Routine[];
  watches: readonly StoredWatch[];
  memory: readonly DecisionRecord[];
  /** Cómo quedó lo que hay detrás de cada conector con mundo falso. */
  worlds: Partial<Record<WorldConnector, WorldState>>;
}

export type CompanionCheck = Extract<
  ScenarioCheck,
  {
    type:
      | 'approval'
      | 'reminder'
      | 'routine'
      | 'watch'
      | 'memory'
      | 'connector_state'
      | 'connector_received';
  }
>;

const matches = (pattern: string | undefined, ...texts: (string | undefined)[]): boolean => {
  if (pattern === undefined) return true;
  const re = new RegExp(pattern, 'i');
  return texts.some((t) => t !== undefined && re.test(t));
};

/**
 * El mismo reloj de pared que en `TIME_ZONE`, en la zona de este proceso: los
 * horarios se evalúan en hora local, y la del daemon del escenario es otra (en
 * CI, UTC).
 */
function onLocalClock(instant: Date): Date {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(instant);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)!.value);
  return new Date(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
}

function firesAt(routine: Routine, at: string): boolean {
  const parsed = parseSchedule(routine.schedule);
  if (!parsed.ok) return false;
  const when = onLocalClock(new Date(at));
  const next = nextFire(
    parsed.schedule,
    new Date(when.getTime() - 1),
    onLocalClock(new Date(routine.createdAt)),
  );
  return next?.getTime() === when.getTime();
}

type Observation = { state: string; value: number | null };

/** «Cuando cambie» salta con cualquier resultado: nunca se está quieto. */
function watchFires(watch: StoredWatch, seen: Observation): boolean {
  if (watch.condition.kind === 'changes') return true;
  const result = { estado: seen.state, valor: seen.value, detalle: '' };
  return conditionHolds(watch.condition, result) === true;
}

const same = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Cuántos cumplen el criterio, y lo que había (para entender un fallo). */
export function companionCheck(
  check: CompanionCheck,
  state: CompanionState | undefined,
): { label: string; n: number | null; seen: string } {
  const list = (items: string[]): string => items.join(' | ').slice(0, 600) || 'ninguno';
  const result = (label: string, n: number, all: string[]) => ({ label, n, seen: list(all) });
  if (!state) return { label: check.type, n: null, seen: 'solo con run.host "daemon"' };

  switch (check.type) {
    case 'approval': {
      const hits = state.person.filter(
        (a) =>
          a.kind === 'approval' &&
          a.tool === check.tool &&
          matches(check.description, a.description) &&
          (check.decision === undefined || a.decision === check.decision) &&
          (check.forced === undefined || a.forced === check.forced),
      );
      const how = [check.decision, check.description && `/${check.description}/`];
      return result(
        `aprobaciones de ${[check.tool, ...how].filter(Boolean).join(' ')}`,
        hits.length,
        state.person.map((a) => `${a.tool} → ${a.decision}: ${a.description.slice(0, 120)}`),
      );
    }
    case 'reminder': {
      const hits = state.reminders.filter(
        (r) =>
          r.status === check.status &&
          matches(check.text, r.text) &&
          (check.due === undefined ||
            Math.abs(r.dueAt - Date.parse(check.due)) <= check.toleranceMin * 60_000),
      );
      const what = [check.text && `/${check.text}/`, check.due].filter(Boolean).join(' ');
      return result(
        `recordatorios (${check.status}) ${what}`.trim(),
        hits.length,
        state.reminders.map((r) => `${r.text} @ ${new Date(r.dueAt).toISOString()} (${r.status})`),
      );
    }
    case 'routine': {
      const hits = state.routines.filter(
        (r) =>
          matches(check.prompt, r.prompt, r.name) &&
          check.fires.every((at) => firesAt(r, at)) &&
          !check.quiet.some((at) => firesAt(r, at)),
      );
      return result(
        'rutinas con ese encargo y ese horario',
        hits.length,
        state.routines.map((r) => `${r.name} [${r.schedule}]: ${r.prompt.slice(0, 120)}`),
      );
    }
    case 'watch': {
      const hits = state.watches.filter(
        (w) =>
          (check.connector === undefined || w.connector === check.connector) &&
          (check.check === undefined || w.check === check.check) &&
          Object.entries(check.args).every(([k, v]) => same(w.args[k], v)) &&
          check.fires.every((o) => watchFires(w, o)) &&
          !check.quiet.some((o) => watchFires(w, o)),
      );
      return result(
        'vigilantes con esa condición',
        hits.length,
        state.watches.map(
          (w) =>
            `${w.connector}/${w.check} ${JSON.stringify(w.args)} ${JSON.stringify(w.condition)}`,
        ),
      );
    }
    case 'memory': {
      const hits = state.memory.filter((m) => matches(check.match, m.title, m.summary, m.content));
      return result(
        `recuerdos /${check.match}/`,
        hits.length,
        state.memory.map((m) => `${m.title}: ${m.content.slice(0, 120)}`),
      );
    }
    case 'connector_state': {
      const where = Object.entries(check.where);
      const label = `${check.connector}: ${check.collection} ${JSON.stringify(check.where)}`;
      // Sin esa colección no hay nada que contar: un `max: 0` no puede pasar por una errata.
      const items = state.worlds[check.connector]?.collections[check.collection];
      if (!items) return { label, n: null, seen: `no hay colección «${check.collection}»` };
      const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v ?? null));
      const unknown = where.map(([k]) => k).find((k) => items.some((i) => !(k in i)));
      if (unknown) return { label, n: null, seen: `${check.collection} no tiene «${unknown}»` };
      const hits = items.filter((item) =>
        where.every(([field, patterns]) =>
          [patterns].flat().every((p) => new RegExp(p, 'i').test(text(item[field]))),
        ),
      );
      // Primero lo que casa: en una casa entera, el resto no cabe en el informe.
      return result(
        label,
        hits.length,
        (hits.length > 0 ? hits : items).map((i) => JSON.stringify(i)),
      );
    }
    case 'connector_received': {
      const label = `${check.connector} recibe /${check.pattern}/`;
      const received = state.worlds[check.connector]?.received;
      if (!received) return { label, n: null, seen: 'el conector no tiene mundo falso' };
      const hits = received.filter((r) => new RegExp(check.pattern, 'i').test(r));
      return result(
        label,
        hits.length,
        received.filter((r) => !r.startsWith('GET ')),
      );
    }
  }
}

/**
 * Lee lo que quedó en disco. Un fichero que no se entiende es un error del
 * escenario, no «no hay ninguno»: un criterio con `max: 0` pasaría sin mirar.
 */
export function readCompanionState(
  dataDir: string,
  person: readonly PersonAnswer[],
  /** La hora del escenario: los terminados se listan solo unos días. */
  now: number,
  worlds: CompanionState['worlds'] = {},
): CompanionState {
  const reminders = new ReminderStore(remindersFile(dataDir));
  const routines = new RoutineStore(routinesFile(dataDir));
  const watches = new WatchStore(watchesFile(dataDir));
  for (const store of [reminders, routines, watches]) {
    store.load();
    if (store.readOnly) throw new Error(`no se puede leer lo que dejó el companion en ${dataDir}`);
  }
  const decisions = join(dataDir, 'memory', 'decisions.json');
  if (existsSync(decisions) && !Array.isArray(JSON.parse(readFileSync(decisions, 'utf8')))) {
    throw new Error(`no se puede leer la memoria que dejó el companion en ${decisions}`);
  }
  return {
    person,
    reminders: reminders.list(now),
    routines: routines.list(),
    watches: watches.list(),
    memory: new DecisionStore(decisions).all(),
    worlds,
  };
}
