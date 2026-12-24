import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Ink elige la ruta no interactiva al importar el módulo en CI.
vi.hoisted(() => vi.stubEnv('CI', 'false'));
import { render } from 'ink';
import TextInput from './TextInput.js';
import { applyKey } from './text-input-edit.js';
vi.unstubAllEnvs();

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

let unmount: () => void = () => undefined;
afterEach(() => unmount());

function mount(initial = '') {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  // Cada elemento de `reads` es una lectura: Ink las saca todas en el mismo `readable`.
  const reads: string[] = [];
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setEncoding() {},
    setRawMode() {},
    ref() {},
    unref() {},
    read: () => reads.shift() ?? null,
  });
  const receive = (...chunks: string[]) => {
    reads.push(...chunks);
    stdin.emit('readable');
  };
  stdout.resume();
  const state = { value: initial, submitted: '', set: (_: string) => undefined as void };
  function Host() {
    const [value, setValue] = useState(initial);
    state.value = value;
    state.set = setValue;
    return React.createElement(TextInput, {
      value,
      onChange: setValue,
      onSubmit: (v: string) => {
        state.submitted = v;
      },
    });
  }
  const app = render(React.createElement(Host), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stderr: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
  });
  unmount = () => app.unmount();
  return { state, receive };
}

describe('TextInput', () => {
  it('un pegado que llega en varias lecturas seguidas no pierde nada', async () => {
    const { state, receive } = mount();
    await settle();
    const pasted = Array.from({ length: 700 }, (_, i) => `w${i}`).join(' ');
    receive(...(pasted.match(/.{1,100}/g) ?? []), '\r');
    await settle(200);
    expect(state.value).toBe(pasted);
    expect(state.submitted).toBe(pasted);
  });

  it('si el valor se reescribe desde fuera, se sigue escribiendo al final', async () => {
    const { state, receive } = mount('/mod');
    await settle();
    state.set('/model ');
    await settle();
    receive('x');
    await settle();
    expect(state.value).toBe('/model x');
  });
});

describe('applyKey', () => {
  const at = (value: string, cursor: number) => ({ value, cursor });

  it('escribe y borra donde está el cursor', () => {
    expect(applyKey(at('hla', 1), 'o', {})).toEqual(at('hola', 2));
    expect(applyKey(at('hola', 2), '', { backspace: true })).toEqual(at('hla', 1));
    expect(applyKey(at('hola', 0), '', { backspace: true })).toEqual(at('hola', 0));
  });

  it('las flechas no se salen del texto', () => {
    expect(applyKey(at('ab', 0), '', { leftArrow: true })).toEqual(at('ab', 0));
    expect(applyKey(at('ab', 2), '', { rightArrow: true })).toEqual(at('ab', 2));
    expect(applyKey(at('ab', 2), '', { leftArrow: true })).toEqual(at('ab', 1));
  });

  it('↑, ↓, Tab y Ctrl+C no son del campo', () => {
    expect(applyKey(at('ab', 2), '', { upArrow: true })).toBeNull();
    expect(applyKey(at('ab', 2), '', { tab: true })).toBeNull();
    expect(applyKey(at('ab', 2), 'c', { ctrl: true })).toBeNull();
  });
});
