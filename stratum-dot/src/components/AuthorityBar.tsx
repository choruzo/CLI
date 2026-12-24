import { useNative } from '../bridge/context';
import type { ApproverStatus } from '../bridge/native';
import { formatDuration } from '../protocol/view';

const LOCK_REASON: Record<string, string> = {
  initial: 'Approvals are locked.',
  manual: 'Approvals were locked.',
  expired: 'The unlock expired, so approvals locked again.',
  'connection-lost': 'The approval connection was lost, so approvals locked again.',
  'daemon-changed': 'The daemon restarted, so approvals locked again.',
};

/** De dónde sale la autoridad de aprobar, sin enseñar nada de ella. */
export function AuthorityBar({ status, now }: { status: ApproverStatus; now: number }) {
  const native = useNative();
  const unlock = () => void native.unlockApprovals().catch(() => undefined);
  const lock = () => void native.lockApprovals().catch(() => undefined);

  let text: string;
  let action = null;
  switch (status.kind) {
    case 'ready':
      text = `Unlocked: you can resolve requests from Dot. Locks again in ${formatDuration(Math.max(0, status.expiresAt - now))}.`;
      action = (
        <button type="button" className="btn" onClick={lock}>
          Lock approvals
        </button>
      );
      break;
    case 'unlocking':
      text = 'Checking the approver key with the daemon…';
      break;
    case 'locked':
      text = `${LOCK_REASON[status.reason] ?? 'Approvals are locked.'} Unlocking opens a separate window to type your approver key.`;
      action = (
        <button type="button" className="btn primary" onClick={unlock}>
          Unlock approvals
        </button>
      );
      break;
    case 'error':
      text = `${status.message} Unlocking opens a separate window to type your approver key.`;
      action = (
        <button type="button" className="btn primary" onClick={unlock}>
          Try again
        </button>
      );
      break;
    case 'unavailable':
      text =
        status.reason === 'no-approver-key'
          ? 'Remote approvals are off: the daemon has no approver key. Set one with `stratum approvals set-key` and restart the daemon. Dot never creates a key; until then, requests are resolved in the terminal of their session.'
          : 'Not connected to the Stratum daemon.';
      break;
  }
  return (
    <div className="authority" role="status" data-approver={status.kind}>
      <span className="authority-state">{status.kind === 'ready' ? 'Unlocked' : status.kind === 'unlocking' ? 'Unlocking…' : status.kind === 'unavailable' ? 'Unavailable' : 'Locked'}</span>
      <span className="authority-text">{text}</span>
      {action}
    </div>
  );
}
