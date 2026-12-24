/** Iconos de trazo de Dot y la marca de Stratum (las tres capas). Siempre decorativos: el nombre lo pone el texto. */
const PATHS = {
  chat: 'M4 5h16v11H9l-5 4z',
  today: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  memory: 'M12 4l8 4-8 4-8-4zM4 12l8 4 8-4M4 16l8 4 8-4',
  sessions: 'M4 5h16v14H4zM8 10l3 2-3 2M13 15h3',
  system:
    'M4 7h10M18 7h2M4 17h2M10 17h10M14 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M6 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  plus: 'M12 5v14M5 12h14',
  send: 'M12 19V5M6 11l6-6 6 6',
  routine: 'M5 11a7 7 0 0 1 12-4l2 2M19 5v4h-4M19 13a7 7 0 0 1-12 4l-2-2M5 19v-4h4',
  reminder: 'M6 16V11a6 6 0 0 1 12 0v5l1.500 2h-15zM10 21h4',
  watch: 'M3 12s3.500-6 9-6 9 6 9 6-3.500 6-9 6-9-6-9-6zM10 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Un rombo de la marca, con la punta de arriba en `y`. */
const layer = (y: number) => `M128 ${y}l76 32q6 4 0 8l-76 32-76-32q-6-4 0-8z`;

/** Lo que se aparta cada capa de fuera con la voz al máximo (también en `styles.css`). */
const OPEN_TRAVEL = 40;

/**
 * Las tres capas de Stratum. Con `open` queda sitio para que se separen lo que
 * diga `--spread` (0 juntas, 1 del todo): Dot está escuchando.
 */
export function Layers({ width, open = false }: { width: number; open?: boolean }) {
  const gap = 38;
  const travel = open ? OPEN_TRAVEL : 0;
  const height = 80 + (gap + travel) * 2;
  const top = 4 + travel;
  return (
    <svg
      className="layers"
      aria-hidden="true"
      focusable="false"
      width={width}
      height={Math.round((width * height) / 168)}
      viewBox={`44 0 168 ${height}`}
    >
      <path d={layer(top + gap * 2)} className="layer-bottom" fill="#92400e" />
      <path d={layer(top + gap)} fill="#f59e0b" />
      <path d={layer(top)} className="layer-top" fill="#fbbf24" />
    </svg>
  );
}
