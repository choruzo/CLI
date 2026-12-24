import { useEffect } from 'react';
import { refreshReminders } from '../app/reminders';
import { refreshRoutines } from '../app/routines';
import { refreshWatches } from '../app/watches';
import { useNative } from '../bridge/context';
import { agendaWhen, doneToday, upcoming, type AgendaItem } from '../protocol/agenda';
import { preview } from '../protocol/view';
import { useReminders } from '../stores/reminderStore';
import { useRoutines } from '../stores/routineStore';
import { useUi } from '../stores/uiStore';
import { useWatches } from '../stores/watchStore';
import { Icon } from './icons';

/**
 * Pide las tres listas al entrar donde se enseñan juntas (y al recuperar la
 * conexión). Después, solo por sus eventos: nada de sondeo.
 */
export function useAgendaRefresh(wanted: boolean): void {
  const native = useNative();
  useEffect(() => {
    if (!wanted) return;
    void refreshReminders(native);
    void refreshRoutines(native);
    void refreshWatches(native);
  }, [native, wanted]);
}

/** Lo próximo, o `null` si no hay nada o aún no se sabe. */
export function useNextUp(now: number): AgendaItem | null {
  const routines = useRoutines((s) => s.routines);
  const reminders = useReminders((s) => s.reminders);
  return upcoming(routines, reminders, now)[0] ?? null;
}

const KIND_LABEL = { reminder: 'Reminder', routine: 'Routine' } as const;

function Rows({ items, now }: { items: AgendaItem[]; now: number }) {
  const open = useUi((s) => s.setAssistantTab);
  return (
    <ul className="agenda-rows">
      {items.map((item) => (
        <li key={`${item.kind}:${item.key}`}>
          <button
            type="button"
            className="agenda-row"
            data-agenda={item.kind}
            onClick={() => open(item.kind === 'reminder' ? 'reminders' : 'routines')}
          >
            <Icon name={item.kind} size={18} />
            <span className="agenda-text">
              <span className="agenda-title">{preview(item.title, 140)}</span>
              <span className={`small ${item.failed ? 'tone-bad' : 'muted'}`}>
                {KIND_LABEL[item.kind]}
                {item.failed ? ', did not finish' : ''}
              </span>
            </span>
            <span className="agenda-when muted small">{agendaWhen(item.at, now)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function WatchRows() {
  const watches = useWatches((s) => s.watches);
  const open = useUi((s) => s.setAssistantTab);
  if (!watches?.length) return null;
  return (
    <section className="agenda-block" aria-label="Watching">
      <h3>Watching</h3>
      <ul className="agenda-rows">
        {watches.map((watch) => {
          const trouble = watch.health !== 'ok';
          return (
            <li key={watch.id}>
              <button type="button" className="agenda-row" data-agenda="watch" onClick={() => open('watches')}>
                <Icon name="watch" size={18} />
                <span className="agenda-text">
                  <span className="agenda-title">{watch.name}</span>
                </span>
                <span
                  className={`agenda-when small ${watch.firing ? 'tone-waiting' : trouble ? 'tone-bad' : 'muted'}`}
                >
                  {watch.status === 'paused'
                    ? 'Paused'
                    : watch.health === 'suspended'
                      ? 'Suspended'
                      : trouble
                        ? 'Cannot check'
                        : watch.firing
                          ? 'Condition met'
                          : 'Watching'}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * *Today*: qué viene, qué se vigila y qué ha pasado hoy, de un vistazo. Cada
 * fila lleva a su panel, que es donde se cambia. Sale de lo que contestó el
 * daemon; si alguna lista falla, se dice y se enseña el resto.
 *
 * `compact` es la columna que acompaña al chat en una ventana ancha.
 */
export function Agenda({ connected, now, compact = false }: { connected: boolean; now: number; compact?: boolean }) {
  const routines = useRoutines((s) => s.routines);
  const reminders = useReminders((s) => s.reminders);
  const watches = useWatches((s) => s.watches);
  const errors = [useReminders((s) => s.error), useRoutines((s) => s.error), useWatches((s) => s.error)].filter(
    (e): e is string => e !== null,
  );
  const next = upcoming(routines, reminders, now);
  const done = doneToday(routines, reminders, now);
  const loaded = routines !== null && reminders !== null;
  const shown = compact ? next.slice(0, 4) : next;

  let headline: string;
  if (next[0]) headline = `Next at ${agendaWhen(next[0].at, now)}, ${preview(next[0].title, 80)}`;
  else if (loaded) headline = 'Nothing scheduled';
  else if (!connected) headline = 'Not connected to the Stratum daemon';
  else headline = errors.length > 0 ? 'The agenda is not available' : 'Loading the agenda…';

  return (
    <section className={`agenda ${compact ? 'compact' : ''}`} aria-label="Agenda">
      {compact ? <h2>Today</h2> : <p className="agenda-headline">{headline}</p>}
      {compact && next.length === 0 ? <p className="muted small">{headline}</p> : null}
      {errors.length > 0 ? (
        <p className="note small" role="note">
          {errors.join(' ')}
        </p>
      ) : null}
      {shown.length > 0 ? (
        <section className="agenda-block" aria-label="Coming up">
          {compact ? null : <h3>Coming up</h3>}
          <Rows items={shown} now={now} />
          {next.length > shown.length ? (
            <button type="button" className="btn ghost small" onClick={() => useUi.getState().setAssistantTab('agenda')}>
              {next.length - shown.length} more
            </button>
          ) : null}
        </section>
      ) : loaded && !compact ? (
        <p className="muted">
          Ask the assistant to remind you of something, or to do something every morning. It shows up here.
        </p>
      ) : null}
      {watches ? <WatchRows /> : null}
      {!compact && done.length > 0 ? (
        <section className="agenda-block" aria-label="Done today">
          <h3>Done today</h3>
          <Rows items={done} now={now} />
        </section>
      ) : null}
    </section>
  );
}
