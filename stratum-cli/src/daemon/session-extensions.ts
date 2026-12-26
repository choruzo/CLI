import { randomUUID } from 'node:crypto';
import { ProtocolError } from '../ipc/codec.js';
import type { PluginHost } from '../plugins/host.js';
import type { Answer, CommandDisplay, Dialog } from '../plugins/presentation.js';
import { RESULTS } from '../protocol/schemas.js';
import type { ExtensionAction, ExtensionDialog, ExtensionView } from '../protocol/extensions.js';
import { MAX_MESSAGE_BYTES } from '../protocol/version.js';

type Pending = { dialog: Dialog; resolve: (answer: Answer) => void };
interface Invocation {
  owner: number;
  token: string;
  plugin: string;
  step: number;
  ctrl: AbortController;
  pending?: Pending;
  expires?: ReturnType<typeof setTimeout>;
  view: ExtensionView;
}

function invalid(message: string): never {
  throw new ProtocolError('INVALID_PARAMS', message, { issues: [{ path: 'action', message }] });
}

/** Sin serializar los nombres internos ni las funciones validate. */
function present(d: Dialog): ExtensionDialog {
  if (d.kind === 'form')
    return {
      kind: 'form',
      title: d.title,
      fields: d.fields.map((f) => ({
        label: f.label,
        required: !!f.required,
        value: f.defaultValue ?? '',
      })),
    };
  if (d.kind === 'show') return { kind: 'show', title: d.title, content: d.content };
  return d;
}

function answerOf(d: Dialog, values: string[]): { answer: Answer } | { dialog: ExtensionDialog } {
  switch (d.kind) {
    case 'confirm':
      if (values.length === 1 && (values[0] === 'yes' || values[0] === 'no'))
        return { answer: values[0] === 'yes' };
      break;
    case 'select':
      if (values.length === 1 && d.options.includes(values[0]!)) return { answer: values[0] };
      break;
    case 'multiSelect':
      if (new Set(values).size === values.length && values.every((v) => d.options.includes(v)))
        return { answer: values };
      break;
    case 'show':
      if (!values.length) return { answer: undefined };
      break;
    case 'form': {
      if (values.length !== d.fields.length) break;
      const fields = d.fields.map((f, i) => {
        const value = values[i]!;
        const error = f.required && !value.trim() ? 'Campo obligatorio' : f.validate?.(value);
        // Las respuestas siguen en el formulario de origen. No se devuelven por IPC.
        return { label: f.label, required: !!f.required, value: f.defaultValue ?? '', error };
      });
      if (fields.some((f) => f.error)) return { dialog: { kind: 'form', title: d.title, fields } };
      return { answer: Object.fromEntries(d.fields.map((f, i) => [f.name, values[i]!])) };
    }
  }
  return invalid('La respuesta no corresponde al diálogo.');
}

/** Estado efímero fuera de la conversación, las trazas y el canal de aprobaciones. */
export class SessionExtensions {
  private current?: Invocation;
  private renders = new Map<AbortController, number>();
  constructor(private plugins: PluginHost) {}
  get busy() {
    return !!this.current && this.current.view.kind !== 'done';
  }
  disconnect(owner: number) {
    if (this.current?.owner === owner) this.cancel(this.current);
    for (const [ctrl, id] of this.renders) if (owner === id) ctrl.abort();
  }
  close() {
    if (this.current) this.cancel(this.current);
    for (const ctrl of this.renders.keys()) ctrl.abort();
  }
  private cancel(job: Invocation) {
    clearTimeout(job.expires);
    if (this.current === job) this.current = undefined;
    job.ctrl.abort();
  }
  private touch(job: Invocation) {
    clearTimeout(job.expires);
    job.expires = setTimeout(() => this.cancel(job), job.pending ? 300000 : 30000);
    job.expires.unref();
  }
  private start(owner: number, name: string, args: string) {
    const cmd = this.plugins.commands().find((c) => c.name === name);
    if (!cmd) return invalid('Comando de plugin no disponible.');
    // El resultado final también pertenece a quien inició el comando hasta que lo recoja.
    if (this.current) throw new ProtocolError('BUSY', 'Ya hay un comando de plugin en curso.');
    const token = randomUUID(),
      plugin = cmd.plugin;
    const job: Invocation = {
      owner,
      token,
      plugin,
      ctrl: new AbortController(),
      step: 0,
      view: { kind: 'running', token, plugin },
    };
    this.current = job;
    this.touch(job);
    const display: CommandDisplay = {
      progress: (_, label, value) => {
        if (this.current === job && !job.pending)
          job.view = { kind: 'running', token, plugin, progress: { label, value } };
      },
      ask: (_, dialog, signal) =>
        new Promise((resolve, reject) => {
          const abort = () => reject(new Error('Cancelado'));
          if (signal.aborted || job !== this.current) return abort();
          signal.addEventListener('abort', abort, { once: true });
          job.pending = {
            dialog,
            resolve: (answer) => {
              signal.removeEventListener('abort', abort);
              resolve(answer);
            },
          };
          job.view = { kind: 'dialog', plugin, token, step: ++job.step, dialog: present(dialog) };
          this.touch(job);
        }),
    };
    void this.plugins
      .runCommand(name, args, job.ctrl.signal, display)
      .catch(() => ({ text: 'El comando falló.' }))
      .then((result) => {
        if (this.current !== job) return;
        job.pending = undefined;
        job.view = { kind: 'done', ...result };
        this.touch(job);
      });
    return job.view;
  }
  private advance(
    owner: number,
    action: Extract<ExtensionAction, { token: string }>,
  ): ExtensionView {
    const job = this.current;
    if (!job || owner !== job.owner || action.token !== job.token)
      throw new ProtocolError('NOT_FOUND', 'El diálogo ya no está disponible en esta conexión.');
    if (action.kind === 'cancel') {
      this.cancel(job);
      return { kind: 'done' };
    }
    if (action.kind === 'answer') {
      if (!job.pending || job.step !== action.step) return invalid('El diálogo ha cambiado.');
      const result = answerOf(job.pending.dialog, action.values);
      if ('dialog' in result) {
        job.view = {
          kind: 'dialog',
          plugin: job.plugin,
          token: job.token,
          step: job.step,
          dialog: result.dialog,
        };
      } else {
        const pending = job.pending;
        job.pending = undefined;
        job.view = { kind: 'running', token: job.token, plugin: job.plugin };
        pending.resolve(result.answer);
      }
    }
    const view = job.view;
    if (view.kind === 'done') this.cancel(job);
    else this.touch(job);
    return view;
  }
  async request(owner: number, action: ExtensionAction): Promise<ExtensionView> {
    let view: ExtensionView;
    switch (action.kind) {
      case 'catalog':
        view = {
          kind: 'catalog',
          commands: this.plugins
            .commands()
            .slice(0, 256)
            .map(({ name, description, plugin }) => ({ name, description, plugin })),
          panels: this.plugins
            .panels()
            .slice(0, 128)
            .map(({ id, plugin, title, refreshInterval }) => ({
              id,
              plugin,
              title,
              refreshInterval: refreshInterval ?? 5000,
            })),
        };
        break;
      case 'panel': {
        const panel = this.plugins.panels().find((p) => p.id === action.id);
        if (!panel) return invalid('Panel no disponible.');
        if (this.renders.size >= 8)
          throw new ProtocolError('BUSY', 'Hay varios paneles actualizándose.');
        const ctrl = new AbortController();
        this.renders.set(ctrl, owner);
        try {
          view = { kind: 'panel', id: panel.id, content: await panel.render(ctrl.signal) };
        } finally {
          this.renders.delete(ctrl);
        }
        break;
      }
      case 'start':
        view = this.start(owner, action.name, action.args);
        break;
      default:
        view = this.advance(owner, action);
    }
    // Las tablas y logs ya están limitados por filas. Acotar también sus bytes JSON.
    if (
      !RESULTS['sessions.extensions'].safeParse(view).success ||
      Buffer.byteLength(JSON.stringify(view)) > MAX_MESSAGE_BYTES - 4096
    ) {
      if ('token' in view && this.current?.token === view.token) this.cancel(this.current);
      throw new ProtocolError('UNAVAILABLE', 'Contenido del plugin no válido o demasiado grande.');
    }
    return view;
  }
}
