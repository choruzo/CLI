import { useEffect, useState } from 'react';

/** Por debajo, la navegación va abajo y solo cabe una columna (como en `styles.css`). */
export const NARROW_QUERY = '(max-width: 719px)';
/** Desde aquí cabe, al lado del chat, lo que viene hoy y la pantalla de la caja. */
export const CONTEXT_QUERY = '(min-width: 1040px)';

function mediaQuery(query: string): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query) : null;
}

/** ¿Se cumple esa consulta de medios? Sin `matchMedia` (tests), no. */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => mediaQuery(query)?.matches ?? false);
  useEffect(() => {
    const media = mediaQuery(query);
    if (!media) return;
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}
