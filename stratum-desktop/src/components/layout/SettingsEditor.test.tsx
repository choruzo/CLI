import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandError, NativeBridge } from '../../ipc/native';
import type {
  ProviderFieldMeta,
  SettingsChange,
  SettingsField,
  SettingsProvider,
  SettingsView,
} from '../../ipc/settings';
import { SettingsEditor } from './SettingsEditor';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

afterEach(cleanup);

const field = (overrides: Partial<SettingsField>): SettingsField => ({
  path: 'logging.stderr',
  label: 'Log por la salida de errores',
  hint: '',
  kind: 'bool',
  options: [],
  min: null,
  max: null,
  level: 'A',
  value: true,
  default: true,
  isDefault: true,
  restart: 'daemon',
  secret: null,
  collection: null,
  locked: null,
  resettable: false,
  ...overrides,
});

const providerFields: ProviderFieldMeta[] = [
  { name: 'baseUrl', label: 'Dirección (baseUrl)', hint: '', kind: 'url', min: null, max: null, level: 'B', resettable: false },
  { name: 'model', label: 'Modelo por defecto', hint: '', kind: 'text', min: null, max: null, level: 'A', resettable: true },
  { name: 'contextWindow', label: 'Ventana de contexto', hint: '', kind: 'int', min: 1, max: 100000000, level: 'A', resettable: true },
  { name: 'apiKey', label: 'Clave de API', hint: '', kind: 'secret', min: null, max: null, level: 'B', resettable: true },
  { name: 'timeouts.idleMs', label: 'Plazo sin recibir nada (ms)', hint: '', kind: 'int', min: 0, max: 86400000, level: 'B', resettable: true },
  { name: 'cache.cacheKey', label: 'Caché: enviar prompt_cache_key', hint: '', kind: 'optBool', min: null, max: null, level: 'B', resettable: true },
  { name: 'models', label: 'Ajustes por modelo', hint: '', kind: 'models', min: null, max: null, level: 'B', resettable: false },
];

const nube: SettingsProvider = {
  alias: 'nube',
  isDefault: true,
  baseUrl: 'https://api.example/v1',
  model: 'gran-modelo',
  contextWindow: 32768,
  apiKey: { set: true, envVar: null },
  advanced: { 'timeouts.idleMs': 5000 },
  models: { type: 'models', models: [{ id: 'org/qwen3.6', contextWindow: 8192, vision: null, reasoningEffort: 'low', priced: true }] },
  modelsLocked: null,
};

const local: SettingsProvider = {
  alias: 'local',
  isDefault: false,
  baseUrl: 'http://localhost:11434/v1',
  model: '',
  contextWindow: null,
  apiKey: { set: true, envVar: 'OLLAMA_KEY' },
  advanced: {},
  models: { type: 'models', models: [] },
  modelsLocked: null,
};

function sampleView(overrides: Partial<SettingsView> = {}): SettingsView {
  return {
    configPath: '/home/ana/.stratum/.stratumrc.json',
    state: 'ready',
    reason: null,
    cli: 'ok',
    defaultProvider: 'nube',
    providers: [nube, local],
    providerFields,
    sections: [
      {
        id: 'logging',
        title: 'Registro y trazas',
        intro: '',
        fields: [
          field({}),
          field({ path: 'logging.redact', label: 'Ocultar secretos en el log', level: 'B' }),
          field({
            path: 'daemon.maxSessions',
            label: 'Sesiones vivas a la vez',
            kind: 'int',
            min: 1,
            max: 256,
            value: 16,
            default: 16,
            restart: 'daemon',
          }),
        ],
      },
      {
        id: 'tools',
        title: 'Herramientas',
        intro: '',
        fields: [
          field({
            path: 'tools.webSearch.apiKey',
            label: 'Buscador web: clave',
            kind: 'secret',
            level: 'B',
            value: null,
            default: null,
            isDefault: false,
            secret: { set: true, envVar: null },
          }),
        ],
      },
    ],
    cliOnly: [
      { title: 'Servidores MCP (lanzan procesos)', present: true },
      { title: 'Plugins (ejecutan código)', present: false },
    ],
    ...overrides,
  };
}

const change = (view: SettingsView, restart: SettingsChange['restart'] = 'session', changed = true): SettingsChange => ({
  view,
  changed,
  restart,
});

function bridge(overrides: Partial<NativeBridge> = {}): NativeBridge {
  return {
    settingsGet: vi.fn(async () => sampleView()),
    settingsSet: vi.fn(async () => change(sampleView())),
    settingsAddProvider: vi.fn(async () => change(sampleView())),
    settingsReset: vi.fn(async () => change(sampleView())),
    settingsRemoveProvider: vi.fn(async () => change(sampleView())),
    ...overrides,
  } as unknown as NativeBridge;
}

const mount = async (native: NativeBridge) => {
  const utils = render(<SettingsEditor native={native} />);
  await waitFor(() => expect(screen.getByText('Registro y trazas')).toBeTruthy());
  return utils;
};

const row = (path: string) => document.querySelector(`[data-path="${path}"]`) as HTMLElement;

describe('SettingsEditor: la configuración global de Stratum', () => {
  it('agrupa por secciones, enseña el nivel de cada campo y lo que es solo de la CLI', async () => {
    await mount(bridge());
    expect(screen.getByText('Herramientas')).toBeTruthy();
    // Nivel B: candado; nivel A: nada.
    expect(within(row('logging.redact')).getByText('Pide confirmar')).toBeTruthy();
    expect(within(row('logging.stderr')).queryByText('Pide confirmar')).toBeNull();
    // Nivel C: aparte, sin editar, diciendo solo si hay algo.
    const cliOnly = screen.getByText('Solo desde la CLI').closest('section') as HTMLElement;
    expect(within(cliOnly).getByText('Servidores MCP (lanzan procesos)')).toBeTruthy();
    expect(within(cliOnly).getByText('definido')).toBeTruthy();
    expect(within(cliOnly).getByText('sin definir')).toBeTruthy();
    expect(within(cliOnly).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(cliOnly).queryAllByRole('checkbox')).toHaveLength(0);
    // Por defecto frente a fijado.
    expect(within(row('logging.stderr')).getByText('por defecto')).toBeTruthy();
  });

  it('un cambio de nivel A se guarda al momento y se enseña lo que el lado nativo ha releído', async () => {
    const after = sampleView();
    after.sections[0]!.fields[0] = field({ value: false, isDefault: false });
    const native = bridge({ settingsSet: vi.fn(async () => change(after, 'daemon')) });
    await mount(native);
    fireEvent.click(within(row('logging.stderr')).getByRole('checkbox'));
    await waitFor(() => expect(native.settingsSet).toHaveBeenCalledWith('logging.stderr', false));
    await waitFor(() => expect(within(row('logging.stderr')).getByText('Guardado')).toBeTruthy());
    expect((within(row('logging.stderr')).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    // Y avisa de qué hay que reiniciar para esa clave.
    expect(screen.getByText(/reinicia el daemon/)).toBeTruthy();
  });

  it('un cambio de nivel B espera la confirmación nativa y solo entonces dice «guardado»', async () => {
    let finish: (c: SettingsChange) => void = () => undefined;
    const native = bridge({
      settingsSet: vi.fn(
        () =>
          new Promise<SettingsChange>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    await mount(native);
    fireEvent.click(within(row('logging.redact')).getByRole('checkbox'));
    await waitFor(() =>
      expect(within(row('logging.redact')).getByText(/Confirma el cambio en la ventana/)).toBeTruthy(),
    );
    expect(native.settingsSet).toHaveBeenCalledWith('logging.redact', false);
    // Mientras tanto no se puede tocar otra vez.
    expect((within(row('logging.redact')).getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
    finish(change(sampleView()));
    await waitFor(() => expect(within(row('logging.redact')).getByText('Guardado')).toBeTruthy());
  });

  it('si la confirmación no llega (ventana cerrada, caducada) enseña el motivo y no marca nada como guardado', async () => {
    const error: CommandError = {
      kind: 'not-confirmed',
      code: null,
      reason: 'cancelled',
      message: 'Sin confirmar. No se ha escrito nada.',
    };
    const native = bridge({ settingsSet: vi.fn(async () => Promise.reject(error)) });
    await mount(native);
    fireEvent.click(within(row('logging.redact')).getByRole('checkbox'));
    await waitFor(() =>
      expect(within(row('logging.redact')).getByText('Sin confirmar. No se ha escrito nada.')).toBeTruthy(),
    );
    expect(within(row('logging.redact')).queryByText('Guardado')).toBeNull();
    // El valor que se enseña sigue siendo el del fichero.
    expect((within(row('logging.redact')).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  });

  it('el fallo de la CLI se enseña tal cual', async () => {
    const error: CommandError = {
      kind: 'rejected',
      code: null,
      reason: null,
      message: 'La CLI de Stratum no ha aceptado el cambio y el fichero sigue como estaba: logging.level: Invalid enum value',
    };
    const native = bridge({ settingsSet: vi.fn(async () => Promise.reject(error)) });
    await mount(native);
    fireEvent.click(within(row('logging.stderr')).getByRole('checkbox'));
    await waitFor(() => expect(screen.getByText(/Invalid enum value/)).toBeTruthy());
  });

  it('un número se valida en el formulario antes de pedirlo, y sale tipado', async () => {
    const native = bridge();
    await mount(native);
    const input = within(row('daemon.maxSessions')).getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.click(within(row('daemon.maxSessions')).getByRole('button', { name: /Guardar/ }));
    expect(screen.getByText('Mínimo 1.')).toBeTruthy();
    fireEvent.change(input, { target: { value: 'muchas' } });
    fireEvent.click(within(row('daemon.maxSessions')).getByRole('button', { name: /Guardar/ }));
    expect(screen.getByText('Escribe un número.')).toBeTruthy();
    expect(native.settingsSet).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '8' } });
    fireEvent.click(within(row('daemon.maxSessions')).getByRole('button', { name: /Guardar/ }));
    await waitFor(() => expect(native.settingsSet).toHaveBeenCalledWith('daemon.maxSessions', 8));
  });

  it('una clave de API guardada no se enseña; la nueva viaja una vez y no queda en la pantalla', async () => {
    const native = bridge();
    await mount(native);
    const card = screen.getByLabelText('Provider nube');
    expect(within(card).getByText('Guardada (no se muestra)')).toBeTruthy();
    // La de `local` viene de una variable: se enseña su nombre, que no es secreto.
    expect(within(screen.getByLabelText('Provider local')).getByText(/variable de entorno OLLAMA_KEY/)).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Cambiar' }));
    const input = within(card).getByLabelText('Clave de API: clave nueva') as HTMLInputElement;
    // No es un campo de contraseña del sistema: es texto pintado con puntos.
    expect(input.type).toBe('text');
    fireEvent.change(input, { target: { value: 'sk-NUEVA-MUY-SECRETA' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Guardar' }));
    await waitFor(() =>
      expect(native.settingsSet).toHaveBeenCalledWith('provider.providers.nube.apiKey', 'sk-NUEVA-MUY-SECRETA'),
    );
    await waitFor(() => expect(within(card).queryByLabelText('Clave de API: clave nueva')).toBeNull());
    expect(document.body.innerHTML).not.toContain('NUEVA-MUY-SECRETA');
    expect(document.body.textContent).not.toContain('NUEVA-MUY-SECRETA');
  });

  it('la respuesta que recibe el webview no lleva ningún valor de secreto', () => {
    const view = sampleView();
    const text = JSON.stringify(view);
    expect(text).not.toMatch(/sk-|apiKey":"|secret":\{"set":true,"envVar":null,"value/);
    for (const p of view.providers) expect(Object.keys(p.apiKey).sort()).toEqual(['envVar', 'set']);
  });

  it('editar un provider usa su ruta, y la dirección tapada no se edita a ciegas', async () => {
    const masked = sampleView({ providers: [{ ...nube, baseUrl: 'https://••••@api.example/v1?••••' }] });
    const native = bridge({ settingsGet: vi.fn(async () => masked) });
    await mount(native);
    const url = row('provider.providers.nube.baseUrl');
    expect((within(url).getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
    expect(within(url).getByText(/edítala con `stratum config`/)).toBeTruthy();
    const model = row('provider.providers.nube.model');
    fireEvent.change(within(model).getByRole('textbox'), { target: { value: 'otro' } });
    fireEvent.click(within(model).getByRole('button', { name: /Guardar/ }));
    await waitFor(() => expect(native.settingsSet).toHaveBeenCalledWith('provider.providers.nube.model', 'otro'));
  });

  it('«Usar por defecto» cambia provider.default', async () => {
    const native = bridge();
    await mount(native);
    fireEvent.click(within(screen.getByLabelText('Provider local')).getByRole('button', { name: 'Usar por defecto' }));
    await waitFor(() => expect(native.settingsSet).toHaveBeenCalledWith('provider.default', 'local'));
  });

  it('añadir un provider pide todo de una vez, con confirmación, y vacía la clave', async () => {
    const native = bridge();
    await mount(native);
    fireEvent.click(screen.getByRole('button', { name: 'Añadir un provider' }));
    const form = screen.getByRole('form', { name: 'Añadir un provider' });
    fireEvent.change(within(form).getByLabelText('Alias'), { target: { value: ' otro ' } });
    fireEvent.change(within(form).getByLabelText('Dirección (baseUrl)'), { target: { value: 'https://x.example/v1' } });
    fireEvent.change(within(form).getByLabelText('Clave de API'), { target: { value: 'sk-DEL-FORMULARIO' } });
    fireEvent.change(within(form).getByLabelText('Modelo por defecto'), { target: { value: 'm1' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Añadir' }));
    await waitFor(() =>
      expect(native.settingsAddProvider).toHaveBeenCalledWith({
        alias: 'otro',
        baseUrl: 'https://x.example/v1',
        apiKey: 'sk-DEL-FORMULARIO',
        model: 'm1',
        makeDefault: true,
      }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Añadir un provider' })).toBeTruthy());
    expect(document.body.innerHTML).not.toContain('sk-DEL-FORMULARIO');
  });

  it('con una CLI vieja o ausente el editor es de solo lectura y no deja guardar nada', async () => {
    const view = sampleView({
      state: 'readOnly',
      cli: 'outdated',
      reason: 'Tu CLI de Stratum es anterior a los ajustes editables: actualiza la CLI.',
    });
    const native = bridge({ settingsGet: vi.fn(async () => view) });
    await mount(native);
    expect(screen.getByRole('alert').textContent).toMatch(/actualiza la CLI/);
    for (const box of screen.getAllByRole('checkbox')) expect((box as HTMLInputElement).disabled).toBe(true);
    for (const input of screen.getAllByRole('textbox')) expect((input as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Añadir un provider' }) as HTMLButtonElement).disabled).toBe(true);
    for (const cambiar of screen.getAllByRole('button', { name: 'Cambiar' })) {
      expect((cambiar as HTMLButtonElement).disabled).toBe(true);
    }
    expect(native.settingsSet).not.toHaveBeenCalled();
  });

  it('un valor bloqueado (usa una variable de entorno) se enseña sin controles que lo pisen', async () => {
    const view = sampleView();
    view.sections[0]!.fields[2] = field({
      path: 'daemon.maxSessions',
      label: 'Sesiones vivas a la vez',
      kind: 'int',
      value: '${N}',
      locked: 'Usa una variable de entorno: edítalo con `stratum config`.',
    });
    await mount(bridge({ settingsGet: vi.fn(async () => view) }));
    const r = row('daemon.maxSessions');
    expect((within(r).getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
    expect(within(r).getByText(/edítalo con `stratum config`/)).toBeTruthy();
  });

  it('restablecer solo se ofrece en lo que fija el fichero, y vuelve al valor por defecto', async () => {
    const view = sampleView();
    view.sections[0]!.fields[2] = { ...view.sections[0]!.fields[2]!, value: 8, isDefault: false, resettable: true };
    const native = bridge({ settingsGet: vi.fn(async () => view) });
    await mount(native);
    expect(within(row('logging.stderr')).queryByRole('button', { name: /Restablecer/ })).toBeNull();
    const r = row('daemon.maxSessions');
    fireEvent.click(within(r).getByRole('button', { name: 'Restablecer Sesiones vivas a la vez' }));
    await waitFor(() => expect(native.settingsReset).toHaveBeenCalledWith('daemon.maxSessions'));
    expect(native.settingsSet).not.toHaveBeenCalled();
    // Lo que se enseña es lo que ha vuelto a leer el lado nativo.
    await waitFor(() => expect((within(row('daemon.maxSessions')).getByRole('textbox') as HTMLInputElement).value).toBe('16'));
  });

  it('una clave de API guardada se puede quitar; la dirección, no', async () => {
    const native = bridge();
    await mount(native);
    expect(within(row('provider.providers.nube.baseUrl')).queryByRole('button', { name: /Quitar/ })).toBeNull();
    fireEvent.click(within(row('provider.providers.nube.apiKey')).getByRole('button', { name: 'Quitar Clave de API' }));
    await waitFor(() => expect(native.settingsReset).toHaveBeenCalledWith('provider.providers.nube.apiKey'));
  });

  it('quitar un provider: el de por defecto no, si hay otros; cancelarlo se cuenta y no cambia nada', async () => {
    const error: CommandError = { kind: 'not-confirmed', code: null, reason: 'cancelled', message: 'No se ha confirmado.' };
    const native = bridge({ settingsRemoveProvider: vi.fn(async () => Promise.reject(error)) });
    await mount(native);
    const remove = (alias: string) => screen.getByRole('button', { name: `Quitar el provider ${alias}` }) as HTMLButtonElement;
    expect(remove('nube').disabled).toBe(true);
    fireEvent.click(remove('local'));
    await waitFor(() => expect(native.settingsRemoveProvider).toHaveBeenCalledWith('local'));
    await waitFor(() => expect(screen.getByText('No se ha confirmado.')).toBeTruthy());
    expect(screen.getByLabelText('Provider local')).toBeTruthy();
  });

  describe('listas y mapas', () => {
    const lists = (overrides: Partial<SettingsField> = {}): SettingsView =>
      sampleView({
        sections: [
          {
            id: 'logging',
            title: 'Registro y trazas',
            intro: '',
            fields: [
              field({
                path: 'tools.webFetch.allowHosts',
                label: 'Hosts',
                kind: 'list',
                level: 'B',
                value: null,
                default: null,
                isDefault: false,
                resettable: true,
                collection: { type: 'list', items: ['a.example', 'b.example'] },
                ...overrides,
              }),
              field({
                path: 'tools.destructivePatterns',
                label: 'Palabras',
                kind: 'addList',
                level: 'B',
                value: null,
                default: null,
                collection: { type: 'list', items: ['rm'] },
              }),
              field({
                path: 'tools.guardedCommands',
                label: 'Comandos vigilados',
                kind: 'guards',
                level: 'B',
                value: null,
                default: null,
                collection: {
                  type: 'guards',
                  rules: [
                    { key: 'gitPush', label: 'git push', action: 'confirm', stricter: ['confirm-always', 'block'] },
                    { key: 'npmPublish', label: 'npm publish', action: 'block', stricter: [] },
                  ],
                },
              }),
              field({
                path: 'tools.redaction.extraPatterns',
                label: 'Textos ocultos',
                kind: 'redaction',
                level: 'B',
                value: null,
                default: null,
                collection: { type: 'redaction', reasons: ['cliente'] },
              }),
            ],
          },
        ],
      });
    const setup = async (view = lists()) => {
      const native = bridge({
        settingsGet: vi.fn(async () => view),
        settingsSet: vi.fn(async () => change(view)),
      });
      await mount(native);
      return native;
    };

    it('cada cambio es una operación sobre un elemento, no la lista entera', async () => {
      const native = await setup();
      const hosts = row('tools.webFetch.allowHosts');
      fireEvent.click(within(hosts).getByRole('button', { name: 'Quitar b.example' }));
      await waitFor(() =>
        expect(native.settingsSet).toHaveBeenCalledWith('tools.webFetch.allowHosts', { remove: 'b.example' }),
      );
      await waitFor(() => expect(within(hosts).getByText('Guardado')).toBeTruthy());
      const input = within(hosts).getByRole('textbox') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'localhost:3000' } });
      fireEvent.click(within(hosts).getByRole('button', { name: /^Añadir/ }));
      await waitFor(() =>
        expect(native.settingsSet).toHaveBeenLastCalledWith('tools.webFetch.allowHosts', { add: 'localhost:3000' }),
      );
      await waitFor(() => expect(input.value).toBe(''));
    });

    it('lo que solo se refuerza no ofrece quitar ni aflojar', async () => {
      const native = await setup();
      expect(within(row('tools.destructivePatterns')).queryByRole('button', { name: /Quitar/ })).toBeNull();
      const push = within(row('tools.guardedCommands')).getByRole('combobox', { name: 'git push' });
      expect(within(push).queryByText('Permitir')).toBeNull();
      const publish = within(row('tools.guardedCommands')).getByRole('combobox', { name: 'npm publish' });
      expect((publish as HTMLSelectElement).disabled).toBe(true);
      fireEvent.change(push, { target: { value: 'block' } });
      await waitFor(() =>
        expect(native.settingsSet).toHaveBeenCalledWith('tools.guardedCommands', { guard: 'gitPush', action: 'block' }),
      );
    });

    it('el texto que se oculta viaja una vez y no se queda en la pantalla', async () => {
      const native = await setup();
      const redaction = row('tools.redaction.extraPatterns');
      expect(within(redaction).getByText('[redacted: cliente]')).toBeTruthy();
      const [value, reason] = within(redaction).getAllByRole('textbox') as [HTMLInputElement, HTMLInputElement];
      expect(value.className).toContain('settings-input--secret');
      fireEvent.change(value, { target: { value: 'MUY-SECRETO' } });
      fireEvent.change(reason, { target: { value: 'proyecto' } });
      fireEvent.click(within(redaction).getByRole('button', { name: /^Añadir/ }));
      await waitFor(() =>
        expect(native.settingsSet).toHaveBeenCalledWith('tools.redaction.extraPatterns', {
          value: 'MUY-SECRETO',
          reason: 'proyecto',
        }),
      );
      await waitFor(() => expect(value.value).toBe(''));
    });

    it('si no se confirma, lo escrito sigue ahí para reintentar', async () => {
      const native = bridge({
        settingsGet: vi.fn(async () => lists()),
        settingsSet: vi.fn(async () =>
          Promise.reject({ kind: 'not-confirmed', code: null, reason: 'cancelled', message: 'Sin confirmar.' }),
        ),
      });
      await mount(native);
      const patterns = row('tools.destructivePatterns');
      const input = within(patterns).getByRole('textbox') as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'kubectl delete' } });
      fireEvent.click(within(patterns).getByRole('button', { name: /^Añadir/ }));
      await waitFor(() => expect(within(patterns).getByText('Sin confirmar.')).toBeTruthy());
      expect(input.value).toBe('kubectl delete');
    });

    it('una lista bloqueada dice por qué y no se edita', async () => {
      await setup(lists({ collection: null, locked: 'Tiene un valor que este editor no entiende.' }));
      const hosts = row('tools.webFetch.allowHosts');
      expect(within(hosts).getByText(/no entiende/)).toBeTruthy();
      expect((within(hosts).getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
    });

    it('los ajustes de un modelo se editan sobre su fila, con su id entero', async () => {
      const native = await setup();
      const models = row('provider.providers.nube.models');
      expect(within(models).getByText(/8192 tokens · con precio/)).toBeTruthy();
      fireEvent.click(within(models).getByRole('button', { name: 'Editar org/qwen3.6' }));
      fireEvent.change(within(models).getByRole('combobox', { name: /Ve imágenes/ }), { target: { value: 'pixels' } });
      const effort = within(models).getByRole('combobox', { name: 'Razonamiento' });
      expect((effort as HTMLSelectElement).value).toBe('low');
      fireEvent.change(effort, { target: { value: 'high' } });
      fireEvent.click(within(models).getByRole('button', { name: /^Guardar/ }));
      await waitFor(() =>
        expect(native.settingsSet).toHaveBeenCalledWith('provider.providers.nube.models', {
          set: { id: 'org/qwen3.6', contextWindow: 8192, vision: 'pixels', reasoningEffort: 'high' },
        }),
      );
    });

    it('la caché de un provider distingue «no» de «sin definir»', async () => {
      const native = await setup();
      const cache = within(row('provider.providers.nube.cache.cacheKey')).getByRole('combobox') as HTMLSelectElement;
      expect(cache.selectedOptions[0]!.textContent).toBe('Lo decide Stratum');
      fireEvent.change(cache, { target: { value: 'false' } });
      await waitFor(() =>
        expect(native.settingsSet).toHaveBeenCalledWith('provider.providers.nube.cache.cacheKey', false),
      );
    });
  });

  it('si no se pueden leer los ajustes lo dice', async () => {
    const native = bridge({ settingsGet: vi.fn(async () => Promise.reject(new Error('rota'))) });
    render(<SettingsEditor native={native} />);
    await waitFor(() => expect(screen.getByText(/Error inesperado|rota/)).toBeTruthy());
  });
});
