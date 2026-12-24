import type { ProtocolChatMessage } from '../protocol';
import { agendaWhen } from '../protocol/agenda';
import { preview } from '../protocol/view';
import { useUi } from '../stores/uiStore';
import { useNextUp } from './Agenda';
import { Layers } from './icons';

/** Sin nada nuevo en la conversación durante este rato, el asistente está en reposo. */
export const REST_AFTER_MS = 10 * 60_000;

/** ¿La conversación lleva un rato callada (o está vacía)? */
export function isQuiet(messages: readonly ProtocolChatMessage[], now: number): boolean {
  const last = messages[messages.length - 1];
  return !last || now - last.at > REST_AFTER_MS;
}

/**
 * El asistente en reposo: si algo espera a la persona, qué viene después y lo
 * último que se dijo, que sigue a un clic. «Nothing needs you» cuenta **todas**
 * las sesiones que Dot sigue, no solo la del asistente.
 */
export function Rest({
  now,
  waiting,
  messages,
  onShow,
}: {
  now: number;
  waiting: number;
  messages: readonly ProtocolChatMessage[];
  onShow(): void;
}) {
  const next = useNextUp(now);
  const openCenter = useUi((s) => s.openHumanInput);
  const last = messages[messages.length - 1];
  const said = [...messages].reverse().find((m) => m.kind === 'assistant' || m.kind === 'user');
  return (
    <div className="rest" data-e2e="rest">
      <Layers width={140} />
      <div>
        <p className="rest-title">
          {waiting === 0 ? 'Nothing needs you' : waiting === 1 ? '1 thing needs you' : `${waiting} things need you`}
        </p>
        {next ? (
          <p className="muted">
            Next, {preview(next.title, 80)} at {agendaWhen(next.at, now)}
          </p>
        ) : null}
      </div>
      {waiting > 0 ? (
        <button type="button" className="btn primary" onClick={() => openCenter()}>
          See what is waiting
        </button>
      ) : null}
      {last ? (
        <button type="button" className="rest-last" onClick={onShow} aria-label="Show the conversation">
          <span className="muted small">
            {said?.kind === 'user' ? 'You' : 'Last reply'}, {agendaWhen(last.at, now)}
          </span>
          {said && 'text' in said && said.text ? <span className="rest-said">{preview(said.text, 120)}</span> : null}
          <span className="rest-show small">Show the conversation</span>
        </button>
      ) : null}
      <p className="muted small">Ctrl+Alt+D asks from anywhere</p>
    </div>
  );
}
