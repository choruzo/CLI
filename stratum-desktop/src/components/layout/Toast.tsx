import { useEffect, useState } from 'react';
import { uiActions, type Notice } from '../../client/ui-store';

export function Toast({ notice }: { notice: Notice }) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const { id, tone, text } = notice;
  useEffect(() => {
    if (hover || focus || tone === 'error') return;
    const timer = window.setTimeout(() => uiActions.dismiss(id), 5000);
    return () => window.clearTimeout(timer);
  }, [id, tone, hover, focus]);

  return (
    <div className="notice toast" data-tone={tone} role={tone === 'info' ? 'status' : 'alert'}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}>
      <span>{text}</span>
      <button type="button" className="icon-button" aria-label="Cerrar aviso" onClick={() => uiActions.dismiss(id)}>
        ×
      </button>
    </div>
  );
}
