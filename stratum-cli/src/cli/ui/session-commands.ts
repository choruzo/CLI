/**
 * Registro central de /comandos de sesión (UI §5.2).
 * Solo se listan comandos implementados. La tabla de §5.2 quedó cubierta por
 * completo en el Hito 10 (/clear, /compact, /context, /debug, /mcp reload,
 * /sessions *, /config get|set).
 */

export interface SessionCommand {
  name: string;
  description: string;
  /**
   * true → al confirmar con Enter el comando se completa en el input con un
   * espacio final (espera argumentos) en lugar de ejecutarse directamente.
   */
  hasArgs: boolean;
  file?: boolean;
}

export const SESSION_COMMANDS: SessionCommand[] = [
  { name: '/help', description: 'Lista todos los comandos disponibles', hasArgs: false },
  {
    name: '/init',
    description: 'Escanea el proyecto y genera o actualiza STRATUM.md',
    hasArgs: false,
  },
  {
    name: '/plan',
    description: 'Planifica una tarea (read-only), pide aprobación y la ejecuta paso a paso',
    hasArgs: true,
  },
  {
    name: '/diagnose',
    description: 'Investiga un incidente en solo lectura y guarda el informe local',
    hasArgs: true,
  },
  {
    name: '/memory show',
    description: 'Muestra el contenido del STRATUM.md activo',
    hasArgs: false,
  },
  {
    name: '/memory list',
    description: 'Lista las decisiones almacenadas en memoria a largo plazo',
    hasArgs: false,
  },
  {
    name: '/memory search',
    description: 'Búsqueda semántica de decisiones (requiere consulta)',
    hasArgs: true,
  },
  {
    name: '/memory forget',
    description: 'Elimina una decisión por id (requiere id)',
    hasArgs: true,
  },
  {
    name: '/reasoning',
    description: 'Elegir el esfuerzo de razonamiento del modelo activo o restablecerlo con default',
    hasArgs: false,
  },
  {
    name: '/model',
    description: 'Selector de modelos del provider activo (solo esta sesión)',
    hasArgs: false,
  },
  {
    name: '/provider',
    description:
      'Cambia el provider activo en esta sesión (sin args: lista; remove <alias>: lo elimina)',
    hasArgs: true,
  },
  {
    name: '/config_provider',
    description: 'Edita el provider activo y guarda en .stratumrc.json',
    hasArgs: false,
  },
  {
    name: '/tools',
    description: 'Lista todas las tools disponibles (built-in + MCP)',
    hasArgs: false,
  },
  {
    name: '/plugins reload',
    description: 'Recarga todos los plugins o el indicado',
    hasArgs: true,
  },
  { name: '/plugins watch', description: 'Activa o detiene la recarga automática', hasArgs: false },
  {
    name: '/plugins info',
    description: 'Muestra origen, tiempo y registros de un plugin',
    hasArgs: true,
  },
  { name: '/plugins errors', description: 'Muestra errores de plugins', hasArgs: false },
  { name: '/panels', description: 'Explora y fija paneles', hasArgs: false },
  { name: '/panel pin', description: 'Fija un panel por id', hasArgs: true },
  { name: '/panel hide', description: 'Oculta un panel por id', hasArgs: true },
  { name: '/layout compact', description: 'Pliega los paneles en una línea', hasArgs: false },
  { name: '/layout split', description: 'Muestra la barra lateral si cabe', hasArgs: false },
  {
    name: '/layout reset',
    description: 'Quita los paneles y restaura la distribución',
    hasArgs: false,
  },
  {
    name: '/sessions live',
    description: 'Inspecciona y controla sesiones de stratumd',
    hasArgs: false,
  },
  {
    name: '/plugins enable',
    description: 'Reactiva un plugin de esta sesión',
    hasArgs: true,
  },
  {
    name: '/plugins disable',
    description: 'Desactiva un plugin de esta sesión',
    hasArgs: true,
  },
  {
    name: '/plugins',
    description: 'Plugins de la sesión: cargados, sus hooks y los omitidos con su motivo',
    hasArgs: false,
  },
  {
    name: '/subagents',
    description:
      'Ventana de un subagente, solo lectura (sin args: lista · /subagents explorer#2 la abre)',
    hasArgs: false,
  },
  {
    name: '/agents',
    description: 'Lista los perfiles de agente (global y proyecto) y los inválidos',
    hasArgs: false,
  },
  {
    name: '/agent',
    description: 'Usa un perfil como agente principal (sin args: lista · off: desactiva)',
    hasArgs: true,
  },
  {
    name: '/readonly',
    description: 'Alterna el modo read-only: solo observación, nada que cambie estado (on/off)',
    hasArgs: false,
  },
  {
    name: '/profile',
    description: 'Perfil de sesión: code, infra, full o auto (sin args: lista)',
    hasArgs: true,
  },
  {
    name: '/env',
    description: 'Entornos definidos, sus reglas y el contexto activo',
    hasArgs: false,
  },
  {
    name: '/clear',
    description: 'Purga la conversación y el contexto del LLM (la sesión sigue activa)',
    hasArgs: false,
  },
  {
    name: '/compact',
    description: 'Fuerza la compresión del contexto ahora, sin esperar al umbral',
    hasArgs: false,
  },
  {
    name: '/theme',
    description: 'Cambiar paleta de color: classic, ocean, orchid o light',
    hasArgs: true,
  },
  {
    name: '/context',
    description: 'Uso del contexto y desglose: sistema, tools, memoria, conversación',
    hasArgs: false,
  },
  {
    name: '/todo',
    description: 'Colapsa o despliega el panel de tareas del agente (Ctrl+T)',
    hasArgs: false,
  },
  {
    name: '/changes',
    description: 'Muestra los cambios del working tree (+N/-M por fichero)',
    hasArgs: false,
  },
  {
    name: '/undo',
    description:
      'Deshace los cambios de ficheros del último turno (pide confirmación con la lista)',
    hasArgs: false,
  },
  {
    name: '/rewind',
    description: 'Elige un turno y deshace los cambios de ficheros desde él hasta ahora',
    hasArgs: false,
  },
  {
    name: '/jobs',
    description:
      'Lista los jobs en segundo plano de la sesión (estado, exit code, duración). ' +
      'Ctrl+B pasa a segundo plano el comando en curso',
    hasArgs: false,
  },
  {
    name: '/jobs cancel',
    description: 'Cancela un job en segundo plano y su árbol de procesos: /jobs cancel <id>',
    hasArgs: true,
  },
  {
    name: '/auditor',
    description: 'Abre en el navegador la trayectoria de la sesión (timeline en vivo)',
    hasArgs: false,
  },
  {
    name: '/auditor stop',
    description: 'Cierra el visor de trayectoria',
    hasArgs: false,
  },
  {
    name: '/debug',
    description: 'Muestra el razonamiento completo (⊙ thinking) en vez de la línea plegada',
    hasArgs: false,
  },
  {
    name: '/btw',
    description:
      'Pregunta lateral sobre la conversación: responde sin tools y no entra en el historial',
    hasArgs: true,
  },
  {
    name: '/context live',
    description: 'Mostrar u ocultar el desglose de contexto en directo',
    hasArgs: false,
  },
  {
    name: '/verbosity',
    description:
      'Detalle de los turnos cerrados: compact (solo recuentos), standard (agrupa lecturas) o verbose (todo)',
    hasArgs: true,
  },
  {
    name: '/mcp reload',
    description: 'Reinicia todos los MCP servers sin salir del proceso',
    hasArgs: false,
  },
  {
    name: '/sessions list',
    description: 'Lista las sesiones guardadas',
    hasArgs: false,
  },
  {
    name: '/sessions resume',
    description: 'Carga una sesión anterior y la continúa aquí (requiere id)',
    hasArgs: true,
  },
  {
    name: '/sessions delete',
    description: 'Elimina una sesión guardada por id (requiere id)',
    hasArgs: true,
  },
  {
    name: '/config get',
    description: 'Muestra el valor de una clave de configuración (dot-path)',
    hasArgs: true,
  },
  {
    name: '/config set',
    description: 'Cambia una clave de configuración y la persiste en .stratumrc.json',
    hasArgs: true,
  },
  {
    name: '/desktop',
    description: 'Continúa en Desktop → Código con el mismo historial (sesión en reposo)',
    hasArgs: false,
  },
  {
    name: '/detach',
    description:
      'Pasa la sesión a stratumd (mismo id y contexto): sigue viva al cerrar la terminal',
    hasArgs: false,
  },
  { name: '/quit', description: 'Termina la sesión y guarda el historial', hasArgs: false },
  { name: '/exit', description: 'Termina la sesión y guarda el historial', hasArgs: false },
];

/**
 * Comandos que se pueden usar con el agente trabajando: solo consultan o
 * cambian la vista. Queda fuera todo lo que toca el historial, el modelo, el
 * toolset o la config de la sesión, o abre otro turno (`/clear`, `/compact`,
 * `/model`, `/agent`, `/init`, `/plan`…): el loop los está usando.
 */
const BUSY_COMMAND_NAMES = new Set([
  '/help',
  '/context',
  '/context live',
  '/theme',
  '/todo',
  '/changes',
  '/jobs',
  '/jobs cancel',
  '/auditor',
  '/auditor stop',
  '/debug',
  '/verbosity',
  '/btw',
  '/tools',
  '/subagents',
  '/agents',
  '/env',
  '/memory show',
  '/memory list',
  '/memory search',
  '/sessions list',

  '/plugins info',
  '/plugins errors',
  '/panels',
  '/panel pin',
  '/panel hide',
  '/layout compact',
  '/layout split',
  '/layout reset',
  '/sessions live',
  '/config get',
]);

export const BUSY_COMMANDS: SessionCommand[] = SESSION_COMMANDS.filter((c) =>
  BUSY_COMMAND_NAMES.has(c.name),
);

/**
 * El comando que invoca una línea: el de nombre más largo que la línea iguala
 * o prolonga con un espacio (`/jobs cancel 3` es `/jobs cancel`, no `/jobs`).
 */
export function matchCommand(
  input: string,
  commands: SessionCommand[] = SESSION_COMMANDS,
): SessionCommand | null {
  const line = input.trim();
  let best: SessionCommand | null = null;
  for (const c of commands) {
    if (line !== c.name && !line.startsWith(c.name + ' ')) continue;
    if (!best || c.name.length > best.name.length) best = c;
  }
  return best;
}

/** La línea invoca un comando disponible con el agente trabajando. */
export function isBusyCommand(input: string): boolean {
  const match = matchCommand(input);
  return match !== null && BUSY_COMMAND_NAMES.has(match.name);
}

/**
 * Filtrado del panel (§5.2): substring match sobre el nombre, no solo prefijo.
 * `/mem` → `/memory show` · `/show` → `/memory show` · sin match → lista vacía.
 */
export function filterCommands(
  input: string,
  commands: SessionCommand[] = SESSION_COMMANDS,
): SessionCommand[] {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) return [];
  const needle = trimmed.slice(1).toLowerCase();
  if (!needle) return commands;
  const found = commands.filter((c) => c.name.slice(1).toLowerCase().includes(needle));
  // Enter sobre un nombre completo ejecuta ese comando aunque tenga subcomandos.
  const exact = found.findIndex((c) => c.name.toLowerCase() === '/' + needle);
  if (exact > 0) found.unshift(...found.splice(exact, 1));
  return found;
}

/**
 * Paleta de perfiles para `@perfil` (Hito 15). `filterCommands` exige `/`, así
 * que los perfiles tienen su propio filtro: solo el primer token tras `@` y
 * solo mientras no se haya escrito la tarea (con un espacio ya no hay nada que
 * completar).
 */
export function filterProfiles(
  input: string,
  profiles: Array<{ name: string; description: string }>,
): SessionCommand[] {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('@') || /\s/.test(trimmed)) return [];
  const needle = trimmed.slice(1).toLowerCase();
  return profiles
    .filter((p) => p.name.includes(needle))
    .map((p) => ({ name: `@${p.name}`, description: p.description, hasArgs: true }));
}

/**
 * Nombre del /comando que encabeza `input` cuando tiene forma de comando:
 * `/palabra` sola o seguida de argumentos. Una ruta (`/etc/hosts`, `/tmp/a.log`)
 * no lo es, así que sigue llegando al modelo como texto normal.
 */
export function slashCommandName(input: string): string | null {
  return /^(\/[A-Za-z][\w-]*)(\s|$)/.exec(input.trimStart())?.[1] ?? null;
}

/**
 * Grupos de `/help`: los comandos por lo que hacen, no en el orden en que se
 * fueron añadiendo. Un comando que no esté en ninguno sale al final, en
 * «Otros» (y el test lo delata).
 */
export const COMMAND_GROUPS: ReadonlyArray<{ title: string; commands: readonly string[] }> = [
  {
    title: 'Conversación',
    commands: [
      '/help',
      '/clear',
      '/compact',
      '/context',
      '/context live',
      '/theme',
      '/btw',
      '/verbosity',
      '/debug',
      '/todo',
    ],
  },
  {
    title: 'Planificar y delegar',
    commands: ['/plan', '/diagnose', '/init', '/agents', '/agent', '/subagents'],
  },
  {
    title: 'Modelo y provider',
    commands: ['/model', '/reasoning', '/provider', '/config_provider'],
  },
  {
    title: 'Cambios y procesos',
    commands: ['/changes', '/undo', '/rewind', '/jobs', '/jobs cancel'],
  },
  { title: 'Permisos y entornos', commands: ['/readonly', '/profile', '/env'] },
  {
    title: 'Memoria',
    commands: ['/memory show', '/memory list', '/memory search', '/memory forget'],
  },
  {
    title: 'Herramientas',
    commands: [
      '/tools',
      '/plugins',
      '/plugins reload',
      '/plugins watch',
      '/plugins info',
      '/plugins errors',
      '/panels',
      '/panel pin',
      '/panel hide',
      '/layout compact',
      '/layout split',
      '/layout reset',
      '/sessions live',
      '/plugins enable',
      '/plugins disable',
      '/mcp reload',
      '/auditor',
      '/auditor stop',
    ],
  },
  {
    title: 'Sesión y configuración',
    commands: [
      '/sessions list',
      '/sessions resume',
      '/sessions delete',
      '/detach',
      '/desktop',
      '/config get',
      '/config set',
      '/quit',
      '/exit',
    ],
  },
];

/** Parte `text` en líneas de `width` columnas como mucho, sin cortar palabras. */
function wrapWords(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [''];
}

/**
 * Texto de `/help` para una pantalla de `columns` columnas: un bloque por grupo
 * (título en negrita, markdown) y cada comando con su descripción en una
 * columna propia; lo que no cabe sigue debajo, alineado con la descripción y no
 * con el margen. Puro.
 */
export function helpText(columns: number, commands: SessionCommand[] = SESSION_COMMANDS): string {
  const nameWidth = Math.max(...commands.map((c) => c.name.length)) + 2;
  const indent = ' '.repeat(2 + nameWidth);
  const room = Math.max(24, columns - indent.length);
  const row = (c: SessionCommand): string =>
    wrapWords(c.description, room)
      .map((part, i) => (i === 0 ? `  ${c.name.padEnd(nameWidth)}${part}` : `${indent}${part}`))
      .join('\n');
  const byName = new Map(commands.map((c) => [c.name, c]));
  const grouped = new Set(COMMAND_GROUPS.flatMap((g) => g.commands));
  const groups = [
    ...COMMAND_GROUPS,
    { title: 'Otros', commands: commands.filter((c) => !grouped.has(c.name)).map((c) => c.name) },
  ];
  return groups
    .map((g) => ({ title: g.title, rows: g.commands.flatMap((n) => byName.get(n) ?? []).map(row) }))
    .filter((g) => g.rows.length > 0)
    .map((g) => `**${g.title}**\n${g.rows.join('\n')}`)
    .join('\n\n');
}
