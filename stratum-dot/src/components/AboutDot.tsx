import type { Updates } from '../app/useUpdates';
import { useNative } from '../bridge/context';
import { useConnection } from '../stores/connectionStore';
import { updateCheckLabel } from './UpdateBanner';

/** Las versiones, buscar actualizaciones y salir de Dot (el daemon sigue). */
export function AboutDot({ updates }: { updates: Updates }) {
  const native = useNative();
  const connection = useConnection((s) => s.state);
  const info = useConnection((s) => s.info);
  const lastServerVersion = useConnection((s) => s.lastServerVersion);
  const check = updateCheckLabel(updates.phase);
  return (
    <footer className="about">
      <span className="muted small">
        Dot {info?.dotVersion ?? '…'} · daemon{' '}
        {connection.kind === 'connected' ? connection.serverVersion : (lastServerVersion ?? '—')} · protocol{' '}
        {info?.protocol ?? '…'}
      </span>
      <span className="about-actions">
        <button
          type="button"
          className="btn ghost small"
          onClick={updates.check}
          disabled={
            updates.phase.kind === 'checking' ||
            updates.phase.kind === 'downloading' ||
            updates.phase.kind === 'installing'
          }
          title={check.title}
          data-update-check={updates.phase.kind}
        >
          {check.label}
        </button>
        <button
          type="button"
          className="btn ghost small"
          onClick={() => void native.quit().catch(() => undefined)}
          aria-label="Quit Stratum Dot (the daemon keeps running)"
          title="Quits Dot. The daemon and its sessions keep running."
        >
          Quit Dot
        </button>
      </span>
    </footer>
  );
}
