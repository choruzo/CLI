import type { InputField, PanelContent, PluginUI } from './api.js';
import { cleanPluginText } from './extensions.js';

export type Dialog =
  | { kind: 'select' | 'multiSelect'; title: string; options: string[] }
  | { kind: 'form'; title: string; fields: InputField[] }
  | { kind: 'confirm'; title: string }
  | { kind: 'show'; title: string; content: PanelContent };
export type Answer = string | string[] | Record<string, string> | boolean | undefined;
export interface CommandDisplay {
  ask(plugin: string, dialog: Dialog, signal: AbortSignal): Promise<Answer>;
  progress(plugin: string, label: string, value: number): void;
}
export type Cleaner = (text: string, limit?: number) => string;

export function safeContent(
  data: PanelContent,
  clean: Cleaner = cleanPluginTextDefault,
): PanelContent {
  const line = (s: string) => clean(String(s), 500).replace(/\s+/g, ' ');
  switch (data.type) {
    case 'table': {
      const columns = data.columns.slice(0, 12).map(line);
      if (!columns.length) throw new Error('Tabla sin columnas');
      return {
        type: 'table',
        columns,
        rows: data.rows.slice(0, 500).map((row) => columns.map((_, i) => line(row[i] ?? ''))),
      };
    }
    case 'text':
      return { type: 'text', text: clean(data.text, 30000) };
    case 'progress':
      return { type: 'progress', value: fraction(data.value), label: line(data.label ?? '') };
    case 'log':
    case 'diff':
      return {
        type: data.type,
        lines: (data.type === 'log' ? data.lines.slice(-1000) : data.lines.slice(0, 1000)).map(
          (value) => clean(String(value), 2000).replace(/[\r\n]/g, ' '),
        ),
      };
    default:
      throw new Error('Tipo de panel desconocido');
  }
}
function cleanPluginTextDefault(text: string, limit?: number) {
  return cleanPluginText(text, undefined, limit);
}
function fraction(value: number) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** El tiempo de la persona no se descuenta del presupuesto del handler. Solo
 * se presenta una solicitud a la vez. No hay acceso al canal de aprobaciones. */
export function interactiveCommand<T>(
  invoke: (ui: PluginUI, signal: AbortSignal) => T | Promise<T>,
  display: CommandDisplay,
  plugin: string,
  clean: Cleaner,
  timeout: number,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const signal = controller.signal;
  return new Promise<T>((resolve, reject) => {
    let waiting = false,
      remaining = timeout,
      since = Date.now(),
      timer: ReturnType<typeof setTimeout>;
    const cancel = () => {
      clearTimeout(timer);
      controller.abort();
      reject(new Error('Comando cancelado'));
    };
    const arm = () => {
      since = Date.now();
      timer = setTimeout(() => {
        parent?.removeEventListener('abort', cancel);
        controller.abort();
        reject(new Error('Tiempo de espera agotado'));
      }, remaining);
    };
    const ask = async <A>(dialog: Dialog): Promise<A> => {
      signal.throwIfAborted();
      if (waiting) throw new Error('Ya hay una pregunta pendiente');
      waiting = true;
      remaining -= Date.now() - since;
      clearTimeout(timer);
      try {
        const answer = await display.ask(
          plugin,
          { ...dialog, title: clean(dialog.title, 150).replace(/\s+/g, ' ') },
          signal,
        );
        signal.throwIfAborted();
        return answer as A;
      } finally {
        waiting = false;
        if (!signal.aborted) arm();
      }
    };
    const labels = (items: string[]) => {
      if (!items.length || items.length > 1000) throw new Error('Selecciona de 1 a 1000 opciones');
      return items.map((x) => clean(x, 250).replace(/\s+/g, ' '));
    };
    const form = (title: string, fields: InputField[]) => {
      if (
        !fields.length ||
        fields.length > 20 ||
        new Set(fields.map((f) => f.name)).size !== fields.length
      )
        throw new Error('Formulario inválido');
      return ask<Record<string, string>>({
        kind: 'form',
        title,
        fields: fields.map((f) => ({
          name: f.name,
          label: clean(f.label, 100),
          required: f.required,
          defaultValue: clean(f.defaultValue ?? '', 1000),
          validate: f.validate
            ? (v) => {
                try {
                  const error = f.validate?.(v);
                  return error ? clean(error, 160) : undefined;
                } catch {
                  return 'Valor inválido';
                }
              }
            : undefined,
        })),
      });
    };
    const ui: PluginUI = {
      select: (opts) => ask({ kind: 'select', title: opts.title, options: labels(opts.options) }),
      multiSelect: (opts) =>
        ask({ kind: 'multiSelect', title: opts.title, options: labels(opts.options) }),
      form: (opts) => form(opts.title, opts.fields),
      input: async (opts) =>
        (await form(opts.title, [{ ...opts, name: 'value', label: 'Respuesta' }])).value!,
      confirm: (opts) => ask({ kind: 'confirm', title: opts.title }),
      show: (opts) =>
        ask({ kind: 'show', title: opts.title, content: safeContent(opts.content, clean) }),
      progress: (label, value) => {
        if (!signal.aborted) display.progress(plugin, clean(label, 120), fraction(value));
      },
    };
    if (parent?.aborted) return cancel();
    parent?.addEventListener('abort', cancel, { once: true });
    arm();
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return invoke(ui, signal);
      })
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer);
        parent?.removeEventListener('abort', cancel);
        controller.abort();
      });
  });
}
