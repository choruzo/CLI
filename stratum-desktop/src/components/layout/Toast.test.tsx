import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { uiActions } from '../../client/ui-store';
import { Toast } from './Toast';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('pausa el cierre con foco y mantiene los errores hasta cerrarlos', () => {
  vi.useFakeTimers();
  const dismiss = vi.spyOn(uiActions, 'dismiss').mockImplementation(() => {});
  const notice = { id: 8, sessionId: null, text: 'Guardado' };
  const { rerender } = render(<Toast notice={{ ...notice, tone: 'info' }} />);
  const button = screen.getByRole('button');
  fireEvent.focus(button);
  vi.advanceTimersByTime(6000);
  expect(dismiss).not.toHaveBeenCalled();
  fireEvent.blur(button);
  vi.advanceTimersByTime(5000);
  expect(dismiss).toHaveBeenCalledWith(8);
  rerender(<Toast notice={{ ...notice, id: 9, tone: 'error' }} />);
  vi.advanceTimersByTime(6000);
  expect(dismiss).toHaveBeenCalledTimes(1);
  fireEvent.click(button);
  expect(dismiss).toHaveBeenCalledWith(9);
});
