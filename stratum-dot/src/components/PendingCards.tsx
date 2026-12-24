import type { ProtocolSessionSnapshot } from '../protocol';
import { collectPending } from '../protocol/interactions';
import { useApprover } from '../stores/approverStore';
import { useUi } from '../stores/uiStore';
import { AuthorityBar } from './AuthorityBar';
import { InteractionCard } from './InteractionCard';
import { PendingSummary } from './PendingSummary';

/**
 * Lo que la sesión espera de una persona, **resoluble** dentro de su
 * conversación. No es otra implementación: son las mismas tarjetas del centro
 * (`InteractionCard`), con sus reglas —Deny primero, nada de foco automático,
 * sin optimismo, y lo sensible confirmado en la ventana nativa—. Si los
 * aprobadores están bloqueados, aquí mismo se pide desbloquearlos.
 *
 * Sin clave de aprobador en el daemon no hay nada que ofrecer: solo se enseña.
 */
export function PendingCards({
  snapshot,
  now,
  connected,
}: {
  snapshot: ProtocolSessionSnapshot;
  now: number;
  connected: boolean;
}) {
  const open = useUi((s) => s.openHumanInput);
  const status = useApprover((s) => s.status);
  const id = snapshot.session.id;
  const items = collectPending([id], { [id]: snapshot });
  const first = items[0];
  if (!first) return null;
  if (status.kind === 'unavailable' && status.reason === 'no-approver-key') return <PendingSummary snapshot={snapshot} />;
  return (
    <section className="pending-cards" aria-label="Waiting for you">
      <div className="overview-head">
        <h3>Waiting for you</h3>
        <button
          type="button"
          className="btn ghost small"
          onClick={() => open(first.id)}
          aria-label={`Open in the Approval Center: ${first.kind}`}
        >
          All requests
        </button>
      </div>
      {status.kind === 'ready' ? null : <AuthorityBar status={status} now={now} />}
      {items.map((item, i) => (
        <InteractionCard
          key={item.id}
          item={item}
          snapshot={snapshot}
          now={now}
          connected={connected}
          ready={status.kind === 'ready'}
          inChat={{ position: items.length > 1 ? `${i + 1} of ${items.length}` : null }}
        />
      ))}
    </section>
  );
}
