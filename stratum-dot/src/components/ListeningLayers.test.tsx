import { render, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { NativeProvider } from '../bridge/context';
import { fakeNative } from '../testing/fixtures';
import { approach, ListeningLayers, spreadOf } from './ListeningLayers';

describe('la marca mientras se graba', () => {
  it('juntas en silencio y separadas con la voz', () => {
    expect(spreadOf(null)).toBe(0);
    expect(spreadOf(-100)).toBe(0);
    expect(spreadOf(-32.5)).toBeCloseTo(0.5);
    expect(spreadOf(-3)).toBe(1);
  });

  it('sube más deprisa de lo que baja, sin pasarse', () => {
    const up = approach(0, 1, 50);
    const down = 1 - approach(1, 0, 50);
    expect(up).toBeGreaterThan(down);
    expect(approach(0, 1, 10_000)).toBeLessThanOrEqual(1);
  });

  it('sigue el nivel que mide el lado nativo y deja de preguntar al desmontarse', async () => {
    const native = fakeNative();
    let level = -10;
    native.calls.voiceLevel.mockImplementation(async () => level);
    const view = render(
      <NativeProvider value={native}>
        <ListeningLayers width={100} />
      </NativeProvider>,
    );
    const spread = () => Number(view.container.querySelector<HTMLElement>('.listening-layers')!.style.getPropertyValue('--spread'));
    await waitFor(() => expect(spread()).toBeGreaterThan(0.8));
    level = -100;
    await waitFor(() => expect(spread()).toBeLessThan(0.2), { timeout: 2000 });
    view.unmount();
    const asked = native.calls.voiceLevel.mock.calls.length;
    await new Promise((r) => setTimeout(r, 200));
    expect(native.calls.voiceLevel.mock.calls.length).toBe(asked);
  });
});
