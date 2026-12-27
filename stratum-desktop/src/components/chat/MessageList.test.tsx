import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentTurn } from '../../view/model';
import { MessageList } from './MessageList';

const rendered = vi.hoisted(() => vi.fn());
vi.mock('./AgentMessage', () => ({
  AgentMessage: ({ turn }: { turn: AgentTurn }) => {
    rendered(turn);
    return null;
  },
}));

afterEach(cleanup);

it('reutiliza texto cerrado al paginar y actualiza correcciones y turnos activos', () => {
  const turn = (text: string): AgentTurn => ({
    role: 'agent',
    status: 'done',
    turnId: 'actual',
    parts: [{ kind: 'text', text }],
    toolCalls: {},
  });
  const first = { ...turn('anterior'), turnId: 'previo' };
  const { rerender } = render(<MessageList messages={[turn('respuesta')]} />);
  rendered.mockClear();
  rerender(<MessageList messages={[first, turn('respuesta')]} />);
  expect(rendered.mock.calls.map(([t]) => t.turnId)).toEqual(['previo']);
  rerender(<MessageList messages={[first, turn('corrección')]} />);
  expect(rendered).toHaveBeenLastCalledWith(turn('corrección'));
  const live = { ...turn('corrección'), status: 'streaming' as const };
  rerender(<MessageList messages={[first, live]} />);
  expect(rendered).toHaveBeenLastCalledWith(live);
  const tool = { ...turn(''), parts: [{ kind: 'tool' as const, id: 'tool' }] };
  rerender(<MessageList messages={[first, tool]} />);
  rendered.mockClear();
  rerender(<MessageList messages={[first, { ...tool }]} />);
  expect(rendered).toHaveBeenCalledOnce();
});
