import { useEffect, useRef } from 'react';
import { useNative } from '../bridge/context';
import { useMedia } from '../app/useMedia';
import { Layers } from './icons';

/** Entre estos dos niveles se mueven las capas: ruido de una habitación callada y voz alta. */
const QUIET_DBFS = -50;
const LOUD_DBFS = -15;
/** Cada cuánto se pregunta el nivel. El movimiento entre medias lo pone `requestAnimationFrame`. */
const POLL_MS = 60;

/**
 * De dBFS a cuánto se separan las capas (0 juntas, 1 del todo).
 *
 *   spreadOf(null) = 0    spreadOf(-50) = 0    spreadOf(-32.5) = 0.5    spreadOf(-3) = 1
 */
export function spreadOf(dbfs: number | null): number {
  if (dbfs === null || !Number.isFinite(dbfs)) return 0;
  return Math.max(0, Math.min(1, (dbfs - QUIET_DBFS) / (LOUD_DBFS - QUIET_DBFS)));
}

/** Un paso hacia `target`: sube deprisa (se nota cada sílaba) y baja más despacio (no tiembla). */
export function approach(current: number, target: number, elapsedMs: number): number {
  const time = target > current ? 60 : 180;
  return current + (target - current) * (1 - Math.exp(-elapsedMs / time));
}

/**
 * La marca mientras se graba: junta en silencio, se separa con la voz. El nivel
 * lo mide el lado nativo y aquí solo llega ese número. Se pinta con una variable
 * de CSS, sin pasar por React. Con «reducir movimiento», quieta y abierta.
 */
export function ListeningLayers({ width }: { width: number }) {
  const native = useNative();
  const still = useMedia('(prefers-reduced-motion: reduce)');
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const paint = (spread: number) => node.style.setProperty('--spread', spread.toFixed(3));
    if (still) {
      paint(1);
      return;
    }
    let alive = true;
    let target = 0;
    let shown = 0;
    let last = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // La siguiente pregunta sale cuando ha vuelto la anterior: nunca se acumulan.
    const poll = async () => {
      target = spreadOf(await native.voiceLevel().catch(() => null));
      if (alive) timer = setTimeout(() => void poll(), POLL_MS);
    };
    const step = (at: number) => {
      shown = approach(shown, target, Math.max(0, at - last));
      last = at;
      paint(shown);
      frame = requestAnimationFrame(step);
    };
    let frame = requestAnimationFrame(step);
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [native, still]);

  return (
    <div ref={box} className="listening-layers">
      <Layers width={width} open />
    </div>
  );
}
