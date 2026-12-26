import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginHost } from '../plugins/host.js';
import { PARAMS, RESULTS } from '../protocol/schemas.js';
import { SessionExtensions } from './session-extensions.js';

async function setup() {
  const plugins = PluginHost.empty();
  const aborted = vi.fn();
  const accepted = vi.fn();
  const ok = await plugins.add(
    {
      id: 'demo',
      apiVersion: 1,
      setup(api) {
        api.registerPanel({
          id: 'git',
          title: 'Estado',
          render: () => ({ type: 'progress', label: 'Estado', value: 7 }),
        });
        api.registerPanel({
          id: 'large',
          title: 'Grande',
          render: () => ({ type: 'log', lines: Array(1000).fill('a'.repeat(1500)) }),
        });
        api.registerCommand('form2', {
          description: 'Probar',
          async handler(args, { signal, ui }) {
            signal.addEventListener('abort', aborted);
            if (!ui) throw new Error('Falta la UI');
            const data = await ui.form({
              title: 'Ficha',
              fields: [
                {
                  name: 'clavePrivada',
                  label: 'Nombre',
                  required: true,
                  validate: (v) => (v === 'Ana' ? undefined : 'Nombre incorrecto'),
                },
              ],
            });
            const options = await ui.multiSelect({ title: 'Opciones', options: ['a', 'b'] });
            accepted(data, options);
            return { prompt: args };
          },
        });
      },
    },
    { source: 'flag', entry: 'demo', options: {} },
  );
  expect(ok).toBe(true);
  const ext = new SessionExtensions(plugins);
  const start = async () => {
    const result = await ext.request(1, { kind: 'start', name: '/form2', args: 'prueba' });
    if (!('token' in result)) throw new Error('Falta token');
    await new Promise<void>((resolve) => setImmediate(resolve));
    return result.token;
  };
  return { ext, aborted, accepted, start };
}
afterEach(() => {
  vi.useRealTimers();
});

describe('PL5.5 — extensiones en una sesión del daemon', () => {
  it('acota los paneles, resuelve nombres reservados y rechaza contenido ejecutable o excesivo', async () => {
    const { ext } = await setup();
    const catalog = await ext.request(1, { kind: 'catalog' });
    expect(catalog).toMatchObject({
      panels: [{ id: 'demo.git', plugin: 'demo' }, { id: 'large' }],
      commands: [{ name: '/form2', plugin: 'demo' }],
    });
    expect(await ext.request(1, { kind: 'panel', id: 'demo.git' })).toMatchObject({
      content: { type: 'progress', value: 1 },
    });
    await expect(ext.request(1, { kind: 'panel', id: 'large' })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    const request = { sessionId: 'ses_example', action: { kind: 'catalog' } };
    const schema = PARAMS['sessions.extensions'];
    expect(schema.safeParse(request).success).toBe(true);
    expect(
      schema.safeParse({ ...request, action: { ...request.action, entry: 'file.mjs' } }).success,
    ).toBe(false);
    expect(schema.safeParse({ ...request, operationId: 'op-1' }).success).toBe(false);
    expect(
      RESULTS['sessions.extensions'].safeParse({
        kind: 'panel',
        id: 'git',
        content: { type: 'html', text: '<b>X</b>' },
      }).success,
    ).toBe(false);
  });
  it('solo quien lo inició puede responder al paso vigente y validar en el host, sin reflejar entradas', async () => {
    const { ext, start, accepted } = await setup();
    const token = await start();
    const poll = () => ext.request(1, { kind: 'poll', token });
    const answer = (step: number, ...values: string[]) =>
      ext.request(1, { kind: 'answer', step, values, token });
    const first = await poll();
    expect(first).toMatchObject({
      kind: 'dialog',
      step: 1,
      dialog: { kind: 'form', fields: [{ label: 'Nombre', required: true }] },
    });
    expect(JSON.stringify(first)).not.toContain('clavePrivada');
    await expect(start()).rejects.toMatchObject({ code: 'BUSY' });
    await expect(ext.request(2, { kind: 'cancel', token })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      ext.request(2, { kind: 'answer', token, step: 1, values: ['Ana'] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await answer(1, ' ')).toMatchObject({
      step: 1,
      dialog: { fields: [{ error: 'Campo obligatorio' }] },
    });
    const again = await answer(1, 'carla');
    expect(again).toMatchObject({ step: 1, dialog: { fields: [{ error: 'Nombre incorrecto' }] } });
    expect(JSON.stringify(again)).not.toContain('carla');
    await answer(1, 'Ana');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await poll()).toMatchObject({ step: 2, dialog: { kind: 'multiSelect' } });
    await expect(answer(1, 'Ana')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(answer(2, 'z')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(answer(2, 'a', 'a')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await answer(2, 'b');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(accepted).toHaveBeenCalledOnce();
    expect(accepted).toHaveBeenCalledWith({ clavePrivada: 'Ana' }, ['b']);
    await expect(start()).rejects.toMatchObject({ code: 'BUSY' });
    expect(await poll()).toEqual({ kind: 'done', prompt: 'prueba' });
    await expect(poll()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it.each(['cancel', 'disconnect', 'close', 'timeout'])(
    'libera el comando y aborta su señal al recibir %s',
    async (reason) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { ext, start, aborted, accepted } = await setup();
      const token = await start();
      ext.disconnect(2);
      expect(ext.busy).toBe(true);
      if (reason === 'cancel') await ext.request(1, { kind: 'cancel', token });
      if (reason === 'disconnect') ext.disconnect(1);
      if (reason === 'close') ext.close();
      if (reason === 'timeout') vi.advanceTimersByTime(300001);
      expect(aborted).toHaveBeenCalledOnce();
      expect(accepted).not.toHaveBeenCalled();
      expect(ext.busy).toBe(false);
      await expect(ext.request(1, { kind: 'poll', token })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    },
  );
});
