import { fireEvent, screen, within } from '@testing-library/react';

/** Entra en una sección (y, si la tiene, en una de sus pestañas) como lo haría una persona. */
export function goTo(section: 'Chat' | 'Today' | 'Memory' | 'Sessions' | 'System', tab?: string): void {
  const nav = screen.getByRole('navigation', { name: 'Sections' });
  fireEvent.click(within(nav).getByRole('button', { name: new RegExp(`^${section}`) }));
  if (tab) fireEvent.click(within(screen.getByRole('tablist', { name: section })).getByRole('tab', { name: tab }));
}

/** En reposo la conversación está a un clic: la enseña si hace falta. */
export function showConversation(): void {
  const show = screen.queryByRole('button', { name: 'Show the conversation' });
  if (show) fireEvent.click(show);
}
