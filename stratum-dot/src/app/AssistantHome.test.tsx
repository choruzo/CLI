import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeProvider } from '../bridge/context';
import type { ProtocolSessionSnapshot } from '../protocol';
import { HOME_VIEW, useUi } from '../stores/uiStore';
import { CONTEXT_QUERY } from './useMedia';
import { App } from './App';
import {
  CONNECTED,
  NEW_SID,
  fakeNative,
  hostedIdle,
  resetStores,
  SID,
  sampleApproval,
  sampleReminder,
  sampleRoutine,
  sampleSession,
  snapshotOf,
  type FakeNative,
} from '../testing/fixtures';
import { goTo } from '../testing/navigate';

/**
 * Cierre de M14 (PRD de Dot §23.8): el asistente es la vista de inicio, se
 * empieza una conversación nueva de forma explícita y todo lo demás está en
 * cinco secciones siempre a la vista. Con el rediseño «Carril», además, la
 * agenda de *Today* y el reposo.
 */

const FRESH_SID = 'ses_20261104_fresh01';

beforeEach(resetStores);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(native: FakeNative) {
  return render(
    <NativeProvider value={native}>
      <App />
    </NativeProvider>,
  );
}

/** Conectado, en la vista *Asistente*, con su sesión publicada (en reposo o trabajando). */
async function withAssistant(native = fakeNative(), running = false): Promise<FakeNative> {
  act(() => useUi.setState({ view: 'assistant' }));
  mount(native);
  act(() => {
    native.push({ type: 'connection', state: CONNECTED });
    native.push({ type: 'sessions', sessionIds: [] });
  });
  await waitFor(() => expect(useUi.getState().companionId).toBe(NEW_SID));
  act(() => {
    native.push({ type: 'sessions', sessionIds: [NEW_SID] });
    native.push({
      type: 'snapshot',
      sessionId: NEW_SID,
      snapshot: running
        ? snapshotOf(
            {},
            {
              id: NEW_SID,
              agent: 'companion',
              state: 'running',
              host: { kind: 'daemon', client: 'daemon', connected: true },
            },
            { id: 'run_1', sessionId: NEW_SID, status: 'running' },
          )
        : hostedIdle({}, { agent: 'companion' }),
    });
  });
  return native;
}

/** Simula una ventana con sitio (o sin él) para el contexto junto al chat. */
function stubContext(fits: boolean) {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: query === CONTEXT_QUERY ? fits : false,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
}

describe('el asistente es la vista de inicio', () => {
  it('Dot arranca en el asistente; Esc fuera de él vuelve a él', () => {
    expect(HOME_VIEW).toBe('assistant');
    const native = fakeNative();
    mount(native);
    act(() => native.push({ type: 'connection', state: CONNECTED }));
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
    expect(useUi.getState().view).toBe('sessions');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useUi.getState().view).toBe('assistant');
    // En el inicio, Esc oculta la ventana.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(native.calls.hideWindow).toHaveBeenCalled();
  });
  it('Ctrl+N desde el asistente abre un chat nuevo en la cabina', () => {
    const native = fakeNative();
    act(() => useUi.setState({ view: 'assistant' }));
    mount(native);
    act(() => native.push({ type: 'connection', state: CONNECTED }));
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true });
    expect(useUi.getState()).toMatchObject({ view: 'sessions', composingNew: true });
  });
});

describe('conversación nueva', () => {
  it('se confirma en la página y pasa a la sesión que devuelve el daemon', async () => {
    const native = await withAssistant();
    native.calls.newCompanionConversation.mockResolvedValue({
      session: sampleSession({ id: FRESH_SID, agent: 'companion' }),
      archived: { sessionId: NEW_SID, memoryCarried: true },
    });
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    // Nada sale sin confirmar.
    expect(native.calls.newCompanionConversation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Start new conversation' }));
    await waitFor(() => expect(useUi.getState().companionId).toBe(FRESH_SID));
    expect(native.calls.newCompanionConversation).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/what it remembered was carried over/)).toBeTruthy();
  });

  it('con el asistente trabajando no se ofrece; un rechazo se dice sin cambiar de sesión', async () => {
    const busy = await withAssistant(fakeNative(), true);
    expect(screen.queryByRole('button', { name: 'New conversation' })).toBeNull();
    cleanup();
    resetStores();

    const native = await withAssistant();
    native.calls.newCompanionConversation.mockRejectedValue({
      kind: 'rejected',
      code: 'UNAVAILABLE',
      reason: 'compaction',
      message: 'The current conversation could not be compacted, so it was kept: memory model down',
    });
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start new conversation' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('so it was kept'));
    expect(useUi.getState().companionId).toBe(NEW_SID);
    expect(busy.calls.newCompanionConversation).not.toHaveBeenCalled();
  });

  it('sin respuesta no se repite: se vuelve a pedir la del asistente, que es la que haya', async () => {
    const native = await withAssistant();
    native.calls.newCompanionConversation.mockRejectedValue({
      kind: 'unknown',
      code: null,
      reason: null,
      message: 'x',
    });
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start new conversation' }));
    await waitFor(() => expect(native.calls.openSession).toHaveBeenCalledTimes(2));
    expect(native.calls.newCompanionConversation).toHaveBeenCalledTimes(1);
    expect(native.calls.openSession).toHaveBeenLastCalledWith({
      agent: 'companion',
    });
  });
});

describe('las cinco secciones', () => {
  const nav = () => within(screen.getByRole('navigation', { name: 'Sections' }));
  const current = () => nav().getAllByRole('button').filter((b) => b.getAttribute('aria-current') === 'page');

  it('todos los paneles se alcanzan, uno a la vez, y ninguna fila pasa de cuatro pestañas', async () => {
    await withAssistant();
    expect(nav().getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Chat',
      'Today',
      'Memory',
      'Sessions',
      'System',
    ]);
    expect(current().map((b) => b.textContent)).toEqual(['Chat']);
    const panels = {
      Today: ['Agenda', 'Reminders', 'Routines', 'Watches'],
      System: ['Box', 'Connectors', 'Telegram', 'Health'],
    } as const;
    for (const section of ['Today', 'System'] as const) {
      goTo(section);
      const tabs = within(screen.getByRole('tablist', { name: section })).getAllByRole('tab');
      expect(tabs.map((t) => t.textContent)).toEqual(panels[section]);
      for (const name of panels[section]) {
        goTo(section, name);
        expect(document.querySelectorAll('.assistant-pane > :not(.about)')).toHaveLength(1);
        if (name === 'Box') expect(screen.getByRole('complementary', { name: "Assistant's box" })).toBeTruthy();
        else expect(screen.getByRole('region', { name })).toBeTruthy();
        // Volver a pulsar la sección no mueve de la pestaña; el chat no está montado.
        expect(current().map((b) => b.textContent)).toEqual([section]);
        expect(screen.queryByRole('textbox', { name: 'Ask Stratum' })).toBeNull();
      }
    }
    goTo('Memory');
    expect(screen.getByRole('region', { name: 'Memory' })).toBeTruthy();
  });

  it('Chat avisa de lo que espera el asistente cuando no se mira', async () => {
    const native = await withAssistant();
    goTo('System');
    act(() =>
      native.push({
        type: 'snapshot',
        sessionId: NEW_SID,
        snapshot: hostedIdle({ seq: 9, approvals: [sampleApproval({ sessionId: NEW_SID })] }, { agent: 'companion' }),
      }),
    );
    expect(nav().getByLabelText('1 waiting for you').textContent).toBe('1');
    goTo('Chat');
    expect(nav().queryByLabelText('1 waiting for you')).toBeNull();
  });

  it('con sitio, el chat lleva al lado la agenda y la caja; sin él, no se montan', async () => {
    stubContext(true);
    await withAssistant();
    const context = screen.getByRole('complementary', { name: 'At a glance' });
    expect(within(context).getByRole('region', { name: 'Agenda' })).toBeTruthy();
    expect(within(context).getByRole('region', { name: 'Box' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Ask Stratum' })).toBeTruthy();
    cleanup();
    resetStores();
    stubContext(false);
    const native = await withAssistant();
    expect(screen.queryByRole('complementary', { name: 'At a glance' })).toBeNull();
    expect(native.calls.boxStatus).not.toHaveBeenCalled();
  });

  it('Esc desde otra sección vuelve al chat antes de ocultar; Ctrl+K lleva al campo desde cualquiera', async () => {
    const native = await withAssistant();
    goTo('Today');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useUi.getState().assistantTab).toBe('chat');
    expect(native.calls.hideWindow).not.toHaveBeenCalled();
    goTo('System');
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask Stratum' })));
  });
});

describe('Today: la agenda', () => {
  it('junta recordatorios y rutinas por hora, y cada fila lleva a su panel', async () => {
    const soon = Date.now() + 60_000;
    const native = fakeNative();
    native.calls.remindersList.mockResolvedValue({
      readOnly: false,
      reminders: [sampleReminder({ text: 'Llamar al dentista', dueAt: soon + 60_000 })],
    });
    native.calls.routinesList.mockResolvedValue({
      readOnly: false,
      routines: [
        sampleRoutine({ name: 'Resumen', nextFireAt: soon }),
        sampleRoutine({ id: 'rt_off', name: 'Apagada', enabled: false, nextFireAt: soon }),
      ],
    });
    await withAssistant(native);
    goTo('Today');
    const next = await screen.findByRole('region', { name: 'Coming up' });
    await waitFor(() => expect(within(next).getAllByRole('button')).toHaveLength(2));
    expect(within(next).getAllByRole('button').map((b) => b.getAttribute('data-agenda'))).toEqual(['routine', 'reminder']);
    expect(screen.getByText(/^Next at .*, Resumen$/)).toBeTruthy();
    fireEvent.click(within(next).getByRole('button', { name: /Llamar al dentista/ }));
    expect(screen.getByRole('region', { name: 'Reminders' })).toBeTruthy();
  });
});

describe('en reposo', () => {
  const old = (text: string, at = Date.now() - 3_600_000) => ({
    kind: 'assistant' as const,
    id: 'm1',
    runId: 'run_0',
    at,
    text,
  });
  const publish = (native: FakeNative, snapshot: ProtocolSessionSnapshot) =>
    act(() => native.push({ type: 'snapshot', sessionId: snapshot.session.id, snapshot }));

  it('callada un rato: lo dice, enseña lo último y la conversación está a un clic', async () => {
    const native = await withAssistant();
    publish(native, hostedIdle({ seq: 9, messages: [old('El tren sale a las 8:42')] }, { agent: 'companion' }));
    expect(screen.getByText('Nothing needs you')).toBeTruthy();
    const show = screen.getByRole('button', { name: 'Show the conversation' });
    expect(show.textContent).toContain('El tren sale a las 8:42');
    // Se puede escribir sin abrirla.
    expect(screen.getByRole('textbox', { name: 'Ask Stratum' })).toBeTruthy();
    fireEvent.click(show);
    expect(screen.queryByText('Nothing needs you')).toBeNull();
    expect(screen.getByRole('list', { name: 'Conversation' }).textContent).toContain('El tren sale a las 8:42');
  });

  it('con algo reciente o pendiente se ve la conversación', async () => {
    const native = await withAssistant();
    publish(native, hostedIdle({ seq: 9, messages: [old('Recién dicho', Date.now())] }, { agent: 'companion' }));
    expect(screen.queryByText('Nothing needs you')).toBeNull();
    publish(
      native,
      hostedIdle(
        { seq: 10, messages: [old('Viejo')], approvals: [sampleApproval({ sessionId: NEW_SID })] },
        { agent: 'companion' },
      ),
    );
    expect(screen.queryByText('Nothing needs you')).toBeNull();
    expect(screen.getByRole('region', { name: 'Waiting for you' })).toBeTruthy();
  });

  it('no dice «Nothing needs you» si otra sesión espera, ni sin conexión', async () => {
    const native = await withAssistant();
    act(() => native.push({ type: 'sessions', sessionIds: [NEW_SID, SID] }));
    publish(native, snapshotOf({ approvals: [sampleApproval()] }));
    expect(screen.queryByText('Nothing needs you')).toBeNull();
    expect(screen.getByText('1 thing needs you')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'See what is waiting' }));
    expect(screen.getByRole('region', { name: 'Approval Center' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
    act(() => native.push({ type: 'connection', state: { kind: 'reconnecting', attempt: 1 } }));
    expect(document.querySelector('.rest')).toBeNull();
  });
});

describe('Dot compacto (PRD §8.2)', () => {
  it('lo escrito llega como un run del asistente, una vez, y lleva a su vista', async () => {
    const native = await withAssistant();
    act(() => useUi.getState().setView('sessions'));
    act(() => native.push({ type: 'ask', text: 'recuérdame comprar pan' }));
    expect(useUi.getState().view).toBe('assistant');
    await waitFor(() => expect(native.calls.startRun).toHaveBeenCalledWith(NEW_SID, 'recuérdame comprar pan'));
    expect(native.calls.startRun).toHaveBeenCalledTimes(1);
    expect(useUi.getState().pendingAsk).toBeNull();
  });

  it('con el asistente trabajando es steering; si no sale, se queda en su campo', async () => {
    const native = await withAssistant(fakeNative(), true);
    native.calls.steerRun.mockRejectedValue({ kind: 'not-sent', code: null, reason: null, message: 'x' });
    act(() => native.push({ type: 'ask', text: 'y leche' }));
    await waitFor(() => expect(native.calls.steerRun).toHaveBeenCalledWith(NEW_SID, 'y leche'));
    expect(native.calls.startRun).not.toHaveBeenCalled();
    await waitFor(() => expect(useUi.getState().drafts[NEW_SID]).toBe('y leche'));
  });

  it('sin la sesión del asistente aún, espera a tenerla', async () => {
    const native = fakeNative();
    mount(native);
    act(() => native.push({ type: 'ask', text: 'hola' }));
    expect(useUi.getState()).toMatchObject({ view: 'assistant', pendingAsk: 'hola' });
    expect(native.calls.startRun).not.toHaveBeenCalled();
  });
});
