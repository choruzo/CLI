import { useEffect, useRef } from 'react';
import { useNative } from '../bridge/context';
import { AuthorityBar } from '../components/AuthorityBar';
import { InteractionCard } from '../components/InteractionCard';
import {
  OUTCOME_LABEL,
  collectPending,
  resolverLabel,
  type HumanInputItem,
  type Outcome,
} from '../protocol/interactions';
import { preview } from '../protocol/view';
import { useApprover } from '../stores/approverStore';
import { useSessions } from '../stores/sessionStore';
import { useUi } from '../stores/uiStore';

const SECTIONS: ReadonlyArray<{ kind: HumanInputItem['kind']; title: string; empty: string }> = [
  { kind: 'approval', title: 'Approvals', empty: 'No approvals waiting.' },
  { kind: 'question', title: 'Questions', empty: 'No questions waiting.' },
  { kind: 'plan', title: 'Plans', empty: 'No plans waiting.' },
];

/**
 * Centro de aprobaciones: lo que **todas** las sesiones vivas esperan de una
 * persona, leído de sus fotos. Lo pendiente no se guarda aquí: aparece y
 * desaparece con la foto de cada sesión.
 */
export function HumanInput({
  now,
  connected,
  backTo,
  onBack,
}: {
  now: number;
  connected: boolean;
  /** De dónde se vino: ahí se vuelve. */
  backTo: 'chat' | 'sessions';
  onBack(): void;
}) {
  const status = useApprover((s) => s.status);
  const order = useSessions((s) => s.order);
  const sessions = useSessions((s) => s.sessions);
  const focusItem = useUi((s) => s.focusItem);
  const select = useUi((s) => s.select);
  const native = useNative();
  const heading = useRef<HTMLHeadingElement>(null);
  const cards = useRef<Record<string, HTMLElement | null>>({});

  const snapshots: Record<string, (typeof sessions)[string]['snapshot']> = {};
  for (const id of order) snapshots[id] = sessions[id]?.snapshot ?? null;
  const items = collectPending(order, snapshots);
  const ready = status.kind === 'ready';

  // Al abrir: la tarjeta pedida (desde el chat) o el título. Nunca un botón de aprobar.
  useEffect(() => {
    const target = focusItem ? cards.current[focusItem] : null;
    if (target) {
      target.focus();
      target.scrollIntoView?.({ block: 'nearest' });
    } else {
      heading.current?.focus();
    }
  }, [focusItem]);

  const outcomes: Outcome[] = order
    .flatMap((id) => sessions[id]?.outcomes ?? [])
    .sort((a, b) => b.at - a.at)
    .slice(0, 10);

  const openSession = (sessionId: string) => {
    select(sessionId);
    void native.focusSession(sessionId).catch(() => undefined);
  };

  return (
    <section className="human-input" aria-label="Approval Center">
      <div className="hi-head">
        <button type="button" className="btn ghost back" onClick={onBack} aria-label={`Back to ${backTo}`}>
          ← {backTo === 'chat' ? 'Chat' : 'Sessions'}
        </button>
        <h2 ref={heading} tabIndex={-1}>
          Approval Center
        </h2>
      </div>
      <AuthorityBar status={status} now={now} />

      <div className="hi-scroll">
        {SECTIONS.map((section) => {
          const list = items.filter((i) => i.kind === section.kind);
          return (
            <section key={section.kind} className="hi-section" aria-labelledby={`hi-${section.kind}s`}>
              <h3 id={`hi-${section.kind}s`}>
                {section.title} <span className="count">{list.length}</span>
              </h3>
              {list.length === 0 ? <p className="muted small">{section.empty}</p> : null}
              {list.map((item) => (
                <InteractionCard
                  key={`${item.sessionId}:${item.id}`}
                  ref={(el) => {
                    cards.current[item.id] = el;
                  }}
                  item={item}
                  snapshot={snapshots[item.sessionId] ?? null}
                  now={now}
                  connected={connected}
                  ready={ready}
                />
              ))}
            </section>
          );
        })}

        {outcomes.length > 0 ? (
          <section className="hi-section" aria-labelledby="hi-resolved">
            <h3 id="hi-resolved">Recently resolved</h3>
            <ul className="outcomes">
              {outcomes.map((o) => {
                const snapshot = snapshots[o.sessionId];
                // Solo si es **ese** run el que sigue en pausa: aprobar no lo reanudó.
                const stillPaused =
                  o.status === 'approved' &&
                  o.runId !== null &&
                  snapshot?.run?.id === o.runId &&
                  snapshot.run.status === 'paused';
                return (
                  <li key={`${o.sessionId}:${o.id}`} data-outcome={o.status}>
                    <strong>{OUTCOME_LABEL[o.status] ?? o.status}</strong>{' '}
                    <span className="muted">{resolverLabel(o.resolvedBy, o.status)}</span>
                    {o.label ? <span className="muted"> — {preview(o.label, 120)}</span> : null}
                    {stillPaused ? (
                      <p className="note" role="note">
                        Approved. The run remains paused: resume it to continue.{' '}
                        <button type="button" className="btn small" onClick={() => openSession(o.sessionId)}>
                          Open session
                        </button>
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
      </div>
    </section>
  );
}
