import React, { useLayoutEffect, useRef, useState } from 'react';
import { Box, useStdout, type DOMElement } from 'ink';

/**
 * Ink 5 borra la pantalla y repite todo <Static> si el alto llega a stdout.rows.
 * Box no expone maxHeight en esta versión. Aplicarlo en Yoga permite conservar
 * la altura natural en turnos cortos y reservar la última fila para el cursor.
 */
export function LiveViewport({ children }: { children: React.ReactNode }) {
  const { stdout } = useStdout();
  const box = useRef<DOMElement>(null);
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const node = box.current?.yogaNode;
    const resize = () => node?.setMaxHeight(Math.max(0, (stdout.rows || 24) - 1));
    resize();
    // Ink calcula el layout antes de ejecutar los efectos del primer commit.
    setReady(true);
    stdout.prependListener('resize', resize);
    return () => {
      stdout.off('resize', resize);
    };
  }, [stdout]);

  return (
    <Box ref={box} flexDirection="column" justifyContent="flex-end" overflowY="hidden">
      {ready && (
        <Box flexDirection="column" flexShrink={0}>
          {children}
        </Box>
      )}
    </Box>
  );
}
