import { useState } from 'react';
import { useNow } from '../../hooks/useNow';
import { toCommandError, type NativeBridge } from '../../ipc/native';
import type { ProtocolSessionSnapshot } from '../../protocol';
import { activeGrants, grantMinutesLeft } from '../../view/interactions';

/**
 * Las concesiones vigentes de la sesión que se mira («permitir 10, 30 o 60
 * minutos», abiertas aquí, en Dot o en la terminal): qué abarcan, cuánto les
 * queda y un botón para revocarlas. Revocar solo resta autoridad: va por la
 * conexión principal, sin desbloquear ni confirmar.
 *
 * **Sin optimismo**: revocar no quita la fila; la quita la foto (`grant.ended`).
 */
export function ActiveGrants({
  snapshot,
  canControl,
  native,
}: {
  snapshot: ProtocolSessionSnapshot | null;
  canControl: boolean;
  native: NativeBridge;
}) {
  const now = useNow((snapshot?.grants?.length ?? 0) > 0, 10_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ sessionId: string; message: string } | null>(null);
  if (!snapshot) return null;
  const sessionId = snapshot.session.id;
  const grants = activeGrants(snapshot, now);
  if (grants.length === 0) return null;

  const revoke = async (grantId: string) => {
    setError(null);
    setBusy(grantId);
    try {
      await native.revokeGrant(sessionId, grantId);
    } catch (err) {
      const failure = toCommandError(err);
      const gone = failure.code === 'NOT_FOUND';
      setError({
        sessionId,
        message:
          failure.kind === 'unknown'
            ? 'Resultado desconocido: la conexión se cortó antes de que el daemon contestara. No se ha vuelto a enviar; la lista dirá si sigue vigente.'
            : gone
              ? 'Ese permiso ya no existe.'
              : `No se pudo revocar: ${failure.message}`,
      });
      if (failure.kind === 'unknown' || gone) void native.resyncSession(sessionId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="active-grants" aria-label="Permisos temporales">
      <ul>
        {grants.map((grant) => {
          const scope = `${grant.tool}${grant.target ? ` en ${grant.target}` : ' (cualquier destino)'}`;
          return (
            <li key={grant.id} data-grant={grant.id}>
              <span>
                Sin preguntar: <span className="mono">{scope}</span>{' '}
                <span className="pending-card__muted">· quedan {grantMinutesLeft(grant, now)} min</span>
              </span>
              <button
                type="button"
                className="button button--small"
                disabled={!canControl || busy !== null}
                aria-label={`Revocar el permiso de ${scope}`}
                onClick={() => void revoke(grant.id)}
              >
                Revocar
              </button>
            </li>
          );
        })}
      </ul>
      {error?.sessionId === sessionId && (
        <p className="notice" data-tone="error" role="alert">
          {error.message}
        </p>
      )}
    </section>
  );
}
