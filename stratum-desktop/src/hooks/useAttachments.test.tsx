import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addAttachments, discardAttachment, pickAttachments, type Candidate } from '../ipc/files';
import { useAttachments } from './useAttachments';

vi.mock('../ipc/files', () => ({
  addAttachments: vi.fn(),
  discardAttachment: vi.fn(async () => undefined),
  pickAttachments: vi.fn(),
  onDragState: vi.fn(async () => () => undefined),
  onDropped: vi.fn(async () => () => undefined),
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
const savePastedImage = vi.hoisted(() => vi.fn());
vi.mock('../ipc/native', () => ({ tauriBridge: { savePastedImage } }));

const note = { id: 'c1', name: 'nota.txt', size: 19 } as Candidate;
const copied = [{ id: 'c1', path: 'inputs/nota.txt', size: 19 }] as Awaited<ReturnType<typeof addAttachments>>;

describe('useAttachments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(pickAttachments).mockResolvedValue([note]);
  });
  afterEach(cleanup);

  // Dentro de `act` nada se pinta hasta el final: la copia contesta antes de que
  // la ficha haya llegado a la pantalla, como pasa con un fichero pequeño.
  it('una copia que termina antes de pintarse la ficha la deja lista, no «Copiando…»', async () => {
    vi.mocked(addAttachments).mockResolvedValue(copied);
    const { result } = renderHook(() => useAttachments('/ws/a', true));
    await act(async () => {
      result.current.pick();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(discardAttachment).not.toHaveBeenCalled();
    expect(result.current.items[0]?.status).toBe('ready');
    expect(result.current.readyPaths).toEqual(['inputs/nota.txt']);
    expect(result.current.busy).toBe(false);
  });

  it('una imagen pegada que se guarda al instante, tampoco', async () => {
    savePastedImage.mockResolvedValue('/images/1.png');
    const { result } = renderHook(() => useAttachments('/ws/a', true));
    const file = { size: 1, arrayBuffer: async () => new ArrayBuffer(1) } as File;
    await act(async () => {
      result.current.paste(file);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(result.current.items[0]?.status).toBe('ready');
  });

  it.each(['remove', 'clear'] as const)('lo que se quita (%s) mientras se copia no se queda en la carpeta', async (how) => {
    let finish: (r: typeof copied) => void = () => undefined;
    vi.mocked(addAttachments).mockReturnValue(new Promise((r) => (finish = r)));
    const { result } = renderHook(() => useAttachments('/ws/a', true));
    await act(async () => result.current.pick());
    expect(result.current.items[0]?.status).toBe('copying');
    act(() => (how === 'remove' ? result.current.remove('c1') : result.current.clear()));
    await act(async () => finish(copied));
    expect(result.current.items).toEqual([]);
    expect(discardAttachment).toHaveBeenCalledWith('/ws/a', 'inputs/nota.txt');
  });

  it('sin carpeta de conversación lo dice, en vez de quedarse copiando', async () => {
    const { result } = renderHook(() => useAttachments(null, true));
    await act(async () => result.current.pick());
    expect(addAttachments).not.toHaveBeenCalled();
    expect(result.current.items[0]?.status).toBe('rejected');
    expect(result.current.busy).toBe(false);
  });
});
