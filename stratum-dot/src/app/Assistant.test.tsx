import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeProvider } from '../bridge/context';
import { useUi } from '../stores/uiStore';
import { App } from './App';
import { clearSharedImageCache } from './sharedImages';
import {
  CONNECTED,
  NEW_SID,
  fakeNative,
  hostedIdle,
  resetStores,
  sampleBox,
  sampleImageChunk,
  sampleSharedImage,
  sampleToolCall,
  snapshotOf,
  type FakeNative,
} from '../testing/fixtures';
import { goTo, showConversation } from '../testing/navigate';

/**
 * M14 — la vista *Asistente* (PRD de Dot §23.8): la conversación con el
 * `companion` y su caja, todo por el protocolo y sin estado supuesto.
 */

beforeEach(resetStores);
afterEach(cleanup);

function mount(native: FakeNative) {
  return render(
    <NativeProvider value={native}>
      <App />
    </NativeProvider>,
  );
}

function connected(native = fakeNative()): FakeNative {
  mount(native);
  act(() => {
    native.push({ type: 'connection', state: CONNECTED });
    native.push({ type: 'sessions', sessionIds: [] });
  });
  return native;
}

const openAssistant = () => goTo('Chat');
const openBox = () => goTo('System');
const boxPanel = () => screen.getByRole('complementary', { name: "Assistant's box" });

describe('vista Asistente', () => {
  it('un documento necesita confirmación y queda en el borrador sin enviar', async () => {
    const native = connected();
    act(() => native.push({ type: 'document', names: ['private.pdf'], nonce: 'one' }));
    await waitFor(() => expect(useUi.getState().companionId).toBe(NEW_SID));
    act(() => {
      native.push({ type: 'sessions', sessionIds: [NEW_SID] });
      native.push({ type: 'snapshot', sessionId: NEW_SID, snapshot: hostedIdle({}, { agent: 'companion' }) });
      useUi.getState().setDraft(NEW_SID, 'Resume');
    });
    expect(native.calls.shareDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Share with box' }));
    await waitFor(() => expect(useUi.getState().drafts[NEW_SID]).toBe('Resume\n[Document: /exchange/document-123.pdf]\n'));
    expect(native.calls.shareDocument).toHaveBeenCalledWith('one', true);
    expect(native.calls.startRun).not.toHaveBeenCalled();
    act(() => native.push({ type: 'document', names: ['other.pdf'], nonce: 'two' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(useUi.getState().document).toBeNull());
    expect(native.calls.shareDocument).toHaveBeenCalledWith('two', false);
    expect(useUi.getState().drafts[NEW_SID]).toBe('Resume\n[Document: /exchange/document-123.pdf]\n');
  });

  it('comparte un lote en orden con un único consentimiento y sin enviar los nombres', async () => {
    const native = connected();
    act(() => native.push({ type: 'document', names: ['antes.pdf', 'despues.pdf'], nonce: 'batch' }));
    await waitFor(() => expect(useUi.getState().companionId).toBe(NEW_SID));
    act(() => {
      native.push({ type: 'sessions', sessionIds: [NEW_SID] });
      native.push({ type: 'snapshot', sessionId: NEW_SID, snapshot: hostedIdle({}, { agent: 'companion' }) });
    });
    expect(screen.getByText('antes.pdf')).toBeTruthy();
    expect(screen.getByText('despues.pdf')).toBeTruthy();
    native.calls.shareDocument.mockResolvedValueOnce(['/exchange/a.pdf','/exchange/b.pdf']);
    fireEvent.click(screen.getByRole('button', { name: 'Share with box' }));
    await waitFor(() => expect(useUi.getState().drafts[NEW_SID]).toBe('#1 [Document: /exchange/a.pdf]\n#2 [Document: /exchange/b.pdf]\n'));
    expect(native.calls.shareDocument).toHaveBeenCalledTimes(1);
    expect(native.calls.startRun).not.toHaveBeenCalled();
  });

  it('pide la sesión del companion (sin directorio) y la pinta cuando el daemon la publica', async () => {
    const native = connected();
    openAssistant();
    await waitFor(() => expect(native.calls.openSession).toHaveBeenCalledTimes(1));
    expect(native.calls.openSession).toHaveBeenCalledWith({ agent: 'companion' });
    // Hasta que el daemon la publica no se inventa nada.
    expect(screen.getByText(/Opening the assistant/)).toBeTruthy();
    await waitFor(() => expect(native.calls.focusSession).toHaveBeenCalledWith(NEW_SID));
    expect(useUi.getState().companionId).toBe(NEW_SID);

    act(() => {
      native.push({ type: 'sessions', sessionIds: [NEW_SID] });
      native.push({
        type: 'snapshot',
        sessionId: NEW_SID,
        snapshot: hostedIdle({}, { agent: 'companion' }),
      });
    });
    expect(screen.getByRole('textbox', { name: 'Ask Stratum' })).toBeTruthy();
    // Volver a la vista no abre otra: la sesión ya es esta.
    goTo('Sessions');
    openAssistant();
    expect(native.calls.openSession).toHaveBeenCalledTimes(1);
  });

  it('si el daemon no lo abre, lo dice y solo reintenta cuando se pide', async () => {
    const native = fakeNative();
    native.calls.openSession.mockRejectedValueOnce({ kind: 'rejected', code: 'UNAVAILABLE', reason: null, message: 'Too many live sessions.' });
    connected(native);
    openAssistant();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Too many live sessions.'));
    expect(native.calls.openSession).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(native.calls.openSession).toHaveBeenCalledTimes(2));
  });

  it('la caja: enseña lo que contesta el daemon, y arrancar o parar es una orden', async () => {
    const native = connected();
    openBox();
    await waitFor(() => expect(boxPanel().getAttribute('data-box-state')).toBe('stopped'));
    expect(native.calls.boxStatus).toHaveBeenCalled();
    expect(boxPanel().textContent).toContain('/home/ana/.stratum/companion/exchange');

    fireEvent.click(screen.getByRole('button', { name: 'Start box' }));
    await waitFor(() => expect(boxPanel().getAttribute('data-box-state')).toBe('running'));
    expect(native.calls.boxStart).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Stop box' }));
    await waitFor(() => expect(boxPanel().getAttribute('data-box-state')).toBe('stopped'));
    expect(native.calls.boxStop).toHaveBeenCalledTimes(1);
    // Borrarla no es de Dot.
    expect(screen.queryByRole('button', { name: /reset|delete/i })).toBeNull();
  });

  it('un arranque sin respuesta no se da por hecho ni se repite', async () => {
    const native = fakeNative();
    native.calls.boxStart.mockRejectedValueOnce({ kind: 'unknown', code: null, reason: null, message: 'no answer' });
    connected(native);
    openBox();
    await waitFor(() => expect(boxPanel().getAttribute('data-box-state')).toBe('stopped'));
    fireEvent.click(screen.getByRole('button', { name: 'Start box' }));
    await waitFor(() => expect(boxPanel().textContent).toContain('Result unknown'));
    expect(boxPanel().getAttribute('data-box-state')).toBe('stopped');
    expect(native.calls.boxStart).toHaveBeenCalledTimes(1);
  });

  it('sin la caja habilitada para exec, lo explica', async () => {
    const native = fakeNative();
    native.calls.boxStatus.mockResolvedValue({ box: sampleBox({ enabled: false }) });
    connected(native);
    openBox();
    await waitFor(() => expect(boxPanel().textContent).toContain('box.enabled'));
  });

  it('sin runtime, la caja no se puede arrancar y se dice por qué', async () => {
    const native = fakeNative();
    native.calls.boxStatus.mockResolvedValue({
      box: sampleBox({ state: 'unavailable', runtime: null, reason: 'Neither Podman nor Docker is available.' }),
    });
    connected(native);
    openBox();
    await waitFor(() => expect(boxPanel().textContent).toContain('Neither Podman nor Docker'));
    expect((screen.getByRole('button', { name: 'Start box' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('vista Asistente — la pantalla de la caja (M15)', () => {
  /** El asistente abierto, con la caja en marcha. */
  async function withRunningBox(native = fakeNative()): Promise<FakeNative> {
    native.calls.boxStatus.mockResolvedValue({ box: sampleBox({ state: 'running' }) });
    connected(native);
    openBox();
    await waitFor(() => expect(useUi.getState().companionId).toBe(NEW_SID));
    return native;
  }

  function publish(native: FakeNative, snapshot: ReturnType<typeof hostedIdle>) {
    act(() => {
      native.push({ type: 'sessions', sessionIds: [NEW_SID] });
      native.push({ type: 'snapshot', sessionId: NEW_SID, snapshot });
    });
  }

  /** El asistente trabajando, con su última llamada en la pantalla. */
  function busyOnScreen(last: string) {
    return snapshotOf(
      {
        toolCalls: [
          sampleToolCall({ id: 'c1', name: 'exec', runId: 'run_1', state: 'completed' }),
          sampleToolCall({ id: 'c2', name: last, runId: 'run_1', state: 'running', target: 'container:box' }),
        ],
      },
      { id: NEW_SID, agent: 'companion', state: 'running', host: { kind: 'daemon', client: 'daemon', connected: true } },
      { id: 'run_1', sessionId: NEW_SID, status: 'running' },
    );
  }

  it('enseña la pantalla en solo lectura, con lo que contesta box.screen', async () => {
    const native = await withRunningBox();
    await waitFor(() => expect(native.calls.boxScreen).toHaveBeenCalled());
    const img = await screen.findByRole('img', { name: /box screen \(view only\)/ });
    expect(img.getAttribute('src')).toBe('data:image/jpeg;base64,/9j/AAAA');
    // Solo verla: ni clics, ni teclado, ni un control que actúe en ella.
    expect(screen.queryByRole('button', { name: /take control|click|type/i })).toBeNull();
  });

  it('sin escritorio o con la caja parada, no se pide la pantalla', async () => {
    const native = fakeNative();
    native.calls.boxStatus.mockResolvedValue({ box: sampleBox({ state: 'running', desktop: false }) });
    connected(native);
    openBox();
    await waitFor(() => expect(boxPanel().getAttribute('data-box-state')).toBe('running'));
    expect(native.calls.boxScreen).not.toHaveBeenCalled();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('si box.screen falla, lo dice sin inventar una imagen', async () => {
    const native = fakeNative();
    native.calls.boxScreen.mockRejectedValue({
      kind: 'rejected',
      code: 'UNAVAILABLE',
      reason: 'box-stopped',
      message: 'The box is not running.',
    });
    await withRunningBox(native);
    await waitFor(() => expect(boxPanel().textContent).toContain('The box is not running.'));
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('con el asistente en la pantalla: indicador y «Stop», que cancela su run', async () => {
    const native = await withRunningBox();
    publish(native, busyOnScreen('screen_click'));
    expect(screen.getByText('The assistant is using the screen.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(native.calls.cancelRun).toHaveBeenCalledWith(NEW_SID, 'run_1'));
    // Sin estado optimista: hasta que el daemon publique el run, «Stopping…».
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stopping…' })).toBeTruthy());
  });

  it('si su última llamada no es de pantalla, no hay indicador', async () => {
    const native = await withRunningBox();
    publish(native, busyOnScreen('exec'));
    expect(screen.queryByText('The assistant is using the screen.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('avisa si el modelo del asistente no está declarado con visión, y no si lo está', async () => {
    const native = await withRunningBox();
    publish(native, hostedIdle({}, { agent: 'companion' }));
    await waitFor(() => expect(boxPanel().textContent).toContain('is not declared with vision'));
    expect(boxPanel().textContent).toContain('providers.local.models.test-model.vision');
    cleanup();
    resetStores();

    const seeing = fakeNative();
    seeing.calls.listModels.mockResolvedValue({
      models: [{ provider: 'local', id: 'test-model', contextWindow: null, default: true, vision: { coordinates: 'pixels' } }],
    });
    await withRunningBox(seeing);
    publish(seeing, hostedIdle({}, { agent: 'companion' }));
    await waitFor(() => expect(seeing.calls.listModels).toHaveBeenCalled());
    await screen.findByRole('img', { name: /box screen/ });
    expect(boxPanel().textContent).not.toContain('not declared with vision');
  });
});

describe('vista Asistente — imágenes que envía el asistente', () => {
  const image = sampleSharedImage({ caption: 'The <b>chart</b> you asked for' });
  const entry = (img = image) => ({ kind: 'image' as const, id: 'm_img', runId: 'run_1', at: 1_760_000_003_000, image: img });
  let created: Blob[];
  let revoked: string[];

  beforeEach(() => {
    clearSharedImageCache();
    created = [];
    revoked = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return `blob:test-${created.length}`;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
  });

  /** El asistente abierto, con una conversación que ya trae la imagen. */
  async function withImage(native: FakeNative, img = image) {
    connected(native);
    openAssistant();
    await waitFor(() => expect(useUi.getState().companionId).toBe(NEW_SID));
    act(() => {
      native.push({ type: 'sessions', sessionIds: [NEW_SID] });
      native.push({
        type: 'snapshot',
        sessionId: NEW_SID,
        snapshot: hostedIdle({ messages: [entry(img)] }, { agent: 'companion' }),
      });
    });
    showConversation();
  }

  it('pide la imagen por trozos, la junta y la enseña, con el pie como texto', async () => {
    const big = sampleSharedImage({ bytes: 6, caption: image.caption });
    const native = fakeNative();
    native.calls.imagesGet.mockImplementation(async (_id: string, offset?: number) =>
      offset === 0
        ? sampleImageChunk({ data: 'AQID', next: 3 })
        : sampleImageChunk({ offset: 3, data: 'BAUG', next: null }),
    );
    await withImage(native, big);
    const img = await screen.findByRole('img', { name: 'The <b>chart</b> you asked for' });
    expect(img.getAttribute('src')).toBe('blob:test-1');
    expect(native.calls.imagesGet.mock.calls).toEqual([
      [big.id, 0],
      [big.id, 3],
    ]);
    // Los bytes de los dos trozos, en orden, con su mime.
    expect(created).toHaveLength(1);
    expect(created[0]!.type).toBe('image/png');
    expect(created[0]!.size).toBe(6);
    // El pie es texto: no se interpreta como HTML.
    expect(screen.getByText('The <b>chart</b> you asked for', { selector: 'figcaption' })).toBeTruthy();
    expect(document.querySelector('figcaption b')).toBeNull();
  });

  it('sin pie, el texto alternativo es genérico; y al irse la vista libera la URL', async () => {
    const native = fakeNative();
    await withImage(native, sampleSharedImage());
    await screen.findByRole('img', { name: 'Image from the assistant' });
    expect(document.querySelector('figcaption')).toBeNull();
    cleanup();
    expect(revoked).toEqual(['blob:test-1']);
  });

  it('no repite la descarga al volver a pintar la misma imagen', async () => {
    const native = fakeNative();
    await withImage(native);
    await screen.findByRole('img');
    goTo('Sessions');
    openAssistant();
    showConversation();
    await screen.findByRole('img');
    expect(native.calls.imagesGet).toHaveBeenCalledTimes(1);
  });

  it('si caducó (NOT_FOUND), lo dice y no hay imagen', async () => {
    const native = fakeNative();
    native.calls.imagesGet.mockRejectedValue({
      kind: 'rejected',
      code: 'NOT_FOUND',
      reason: null,
      message: 'No such image.',
    });
    await withImage(native);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This image has expired.'));
    expect(screen.queryByRole('img')).toBeNull();
    // El pie, que es texto de la conversación, sigue ahí.
    expect(screen.getByText('The <b>chart</b> you asked for', { selector: 'figcaption' })).toBeTruthy();
  });

  it('cualquier otro fallo se dice corto, sin inventar una imagen', async () => {
    const native = fakeNative();
    native.calls.imagesGet.mockRejectedValue({ kind: 'rejected', code: 'INVALID_PARAMS', reason: null, message: 'x' });
    await withImage(native);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This image could not be loaded.'));
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('un trozo que no empieza donde se pidió es un error: no se enseña nada', async () => {
    const native = fakeNative();
    native.calls.imagesGet.mockResolvedValue(sampleImageChunk({ offset: 2 }));
    await withImage(native);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByRole('img')).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('si el total no coincide con lo anunciado, tampoco se enseña', async () => {
    const native = fakeNative();
    native.calls.imagesGet.mockResolvedValue(sampleImageChunk({ data: 'AQID' }));
    await withImage(native);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('un daemon que nunca termina de dar trozos se corta por el tope de llamadas', async () => {
    const native = fakeNative();
    const huge = sampleSharedImage({ bytes: 5 * 1024 * 1024 });
    let at = 0;
    native.calls.imagesGet.mockImplementation(async () => {
      const chunk = sampleImageChunk({
        image: { id: huge.id, mime: huge.mime, bytes: huge.bytes },
        offset: at,
        data: 'AQ==',
        next: at + 1,
      });
      at += 1;
      return chunk;
    });
    await withImage(native, huge);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(native.calls.imagesGet.mock.calls.length).toBeLessThanOrEqual(11);
    expect(screen.queryByRole('img')).toBeNull();
  });
});
