import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useExtensions } from '../../client/extensions';
import type { ExtensionDialog } from '../../protocol';
import type { NativeBridge } from '../../ipc/native';
import { ExtensionDialogView, PluginContent } from './ExtensionsPanel';
import { matchCommands, parseCommand } from '../chat/commands';

const token = '9cececa8-ec6b-4ada-8b2d-9134664ef819';
const dialog = (d: ExtensionDialog, step = 1) => ({ kind: 'dialog' as const, token, plugin: 'demo', step, dialog: d });
const catalog = { kind: 'catalog', panels: [], commands: [{ name: '/demo', plugin: 'demo', description: 'Ver demo' }] };
afterEach(cleanup);

function View({ native, session }: { native: NativeBridge; session: string | null }) {
  const { state, start, commands, answer, cancel } = useExtensions(native, session);
  return (
    <>
      <button disabled={!commands.length} onClick={() => start('/demo', '')}>
        Abrir
      </button>
      {state && <ExtensionDialogView state={state} answer={answer} cancel={cancel} locked={null} send={vi.fn()} />}
    </>
  );
}
async function open() {
  const button = screen.getByRole('button', { name: 'Abrir' });
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  fireEvent.click(button);
}
describe('PL5.5 · extensiones de Código', () => {
  it('permite corregir el campo sin perder la entrada, enfoca el error y cancela con Esc', async () => {
    const form = (error?: string) =>
      dialog({
        kind: 'form',
        title: 'Ficha',
        fields: [
          { label: 'Nombre', required: true, value: 'Ana' },
          { label: 'Zona', required: true, value: 'sur', error },
        ],
      });
    const sessionExtensions = vi.fn<NativeBridge['sessionExtensions']>(async (_, action) => {
      if (action.kind === 'catalog') return catalog;
      if (action.kind === 'start') return form();
      if (action.kind === 'answer') return form('Zona incorrecta');
      return { kind: 'done' };
    });
    const native = { sessionExtensions } as unknown as NativeBridge;
    render(<View native={native} session="one" />);
    await open();
    const field = await screen.findByLabelText(/Zona/);
    fireEvent.change(field, { target: { value: 'norte' } });
    fireEvent.click(screen.getByText('Continuar'));
    expect(await screen.findByText('Zona incorrecta')).toBeTruthy();
    expect(screen.getByDisplayValue('norte')).toBe(document.activeElement);
    expect(sessionExtensions).toHaveBeenCalledWith('one', { kind: 'answer', token, step: 1, values: ['Ana', 'norte'] });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(sessionExtensions).toHaveBeenLastCalledWith('one', { kind: 'cancel', token });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('descarta y cancela el inicio de la sesión anterior aunque la respuesta llegue tarde', async () => {
    let finish!: (v: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const sessionExtensions = vi.fn<NativeBridge['sessionExtensions']>(async (_, action) =>
      action.kind === 'catalog' ? catalog : action.kind === 'start' ? pending : { kind: 'done' },
    );
    const native = { sessionExtensions } as unknown as NativeBridge;
    const ui = render(<View native={native} session="one" />);
    await open();
    ui.rerender(<View native={native} session="two" />);
    await act(async () => finish(dialog({ kind: 'confirm', title: 'Antiguo' })));
    await waitFor(() => expect(sessionExtensions).toHaveBeenCalledWith('one', { kind: 'cancel', token }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('conserva opciones al filtrar y enfoca No en las confirmaciones', () => {
    const answer = vi.fn();
    const display = (d: ExtensionDialog, step: number) => (
      <ExtensionDialogView
        state={{ name: '/demo', plugin: 'demo', status: dialog(d, step) }}
        answer={answer}
        cancel={vi.fn()}
        send={vi.fn()}
        locked={null}
      />
    );
    const ui = render(display({ kind: 'multiSelect', options: ['uno', 'dos'], title: 'Elegir' }, 1));
    fireEvent.click(screen.getByLabelText('dos'));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'uno' } });
    expect(screen.queryByLabelText('dos')).toBeNull();
    fireEvent.click(screen.getByText('Continuar · 1'));
    expect(answer).toHaveBeenCalledWith(['dos']);
    ui.rerender(display({ kind: 'confirm', title: 'Continuar' }, 2));
    expect(document.activeElement).toBe(screen.getByText('No'));
    fireEvent.click(screen.getByText('No'));
    expect(answer).toHaveBeenLastCalledWith(['no']);
  });
  it('muestra texto literal, registro, diff y progreso sin interpretar HTML', () => {
    const { container } = render(
      <>
        <PluginContent content={{ type: 'text', text: '<b>contenido</b>' }} />
        <PluginContent content={{ type: 'log', lines: ['primera', 'segunda'] }} />
        <PluginContent content={{ type: 'diff', lines: ['-antes', '+después'] }} />
        <PluginContent content={{ type: 'progress', value: 0.72, label: 'Exportando' }} />
      </>,
    );
    expect(screen.getByText('<b>contenido</b>')).toBeTruthy();
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByLabelText('Registro').textContent).toContain('primera\nsegunda');
    expect(screen.getByLabelText('Diferencias').textContent).toContain('+después');
    expect(screen.getByRole('progressbar', { name: 'Exportando' }).getAttribute('value')).toBe('0.72');
  });
  it('da prioridad a los comandos propios y evita enviar argumentos de un plugin desconocido', () => {
    const extra = [
      { name: 'plugin:demo2' as const, description: 'Demo' },
      { name: 'plugin:model' as const, description: 'Otro' },
    ];
    expect(matchCommands('/dem', 'chat', extra)).toEqual([]);
    expect(parseCommand('/demo2 dato', 'code')).toMatchObject({ ok: false });
    expect(parseCommand('/demo2 dato', 'code', extra)).toEqual({ ok: true, name: 'plugin:demo2', arg: 'dato' });
    expect(parseCommand('/model', 'code', extra)).toMatchObject({ ok: true, name: 'model' });
    expect(parseCommand('/etc/hosts', 'code', extra)).toBeNull();
  });
});
