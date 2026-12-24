import type { AssistantTab, MainView } from '../stores/uiStore';

/**
 * Las cinco secciones de Dot (dirección «Carril»). Siempre están todas a la
 * vista: abajo en una ventana estrecha y a la izquierda en una ancha. No son
 * estado aparte: salen de la vista y de la pestaña del asistente, así un aviso
 * del sistema que abre los recordatorios ilumina *Today* sin saber de secciones.
 */
export type Section = 'chat' | 'today' | 'memory' | 'sessions' | 'system';

export const SECTIONS: ReadonlyArray<{ id: Section; label: string }> = [
  { id: 'chat', label: 'Chat' },
  { id: 'today', label: 'Today' },
  { id: 'memory', label: 'Memory' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'system', label: 'System' },
];

/** Las pestañas de las dos secciones que agrupan varios paneles. Cuatro como mucho: caben en 360 px. */
export const SECTION_TABS: Record<'today' | 'system', ReadonlyArray<{ id: AssistantTab; label: string }>> = {
  today: [
    { id: 'agenda', label: 'Agenda' },
    { id: 'reminders', label: 'Reminders' },
    { id: 'routines', label: 'Routines' },
    { id: 'watches', label: 'Watches' },
  ],
  system: [
    { id: 'box', label: 'Box' },
    { id: 'connectors', label: 'Connectors' },
    { id: 'telegram', label: 'Telegram' },
    { id: 'health', label: 'Health' },
  ],
};

const SECTION_OF: Record<AssistantTab, Section> = {
  chat: 'chat',
  agenda: 'today',
  reminders: 'today',
  routines: 'today',
  watches: 'today',
  memory: 'memory',
  box: 'system',
  connectors: 'system',
  telegram: 'system',
  health: 'system',
};

/** La sección que se mira; `null` en el centro de aprobaciones, que no es ninguna. */
export function sectionOf(view: MainView, tab: AssistantTab): Section | null {
  if (view === 'human-input') return null;
  return view === 'sessions' ? 'sessions' : SECTION_OF[tab];
}

/** La pestaña con la que se entra en una sección del asistente. */
export const FIRST_TAB: Record<Exclude<Section, 'sessions'>, AssistantTab> = {
  chat: 'chat',
  today: 'agenda',
  memory: 'memory',
  system: 'box',
};
