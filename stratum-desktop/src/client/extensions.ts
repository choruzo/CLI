import { useCallback, useEffect, useRef, useState } from 'react';
import { parseExtension } from '../protocol/results';
import type { ExtensionAction, ExtensionView } from '../protocol';
import type { NativeBridge } from '../ipc/native';
import { SLASH_COMMANDS, type SlashCommand } from '../components/chat/commands';

export type Catalog = Extract<ExtensionView, { kind: 'catalog' }>;
type Status = Extract<ExtensionView, { kind: 'running' | 'dialog' | 'done' }>;
export interface CommandState {
  name: string;
  plugin: string;
  status?: Status;
  error?: string;
  submitting?: boolean;
}
type Active = {
  session: string;
  name: string;
  plugin: string;
  token?: string;
  timer?: ReturnType<typeof setTimeout>;
  submitting: boolean;
};

export async function exchange(native: NativeBridge, id: string, action: ExtensionAction) {
  const result = parseExtension(await native.sessionExtensions(id, action));
  if (!result) throw new Error('Respuesta de plugin incompatible.');
  return result;
}

export function failure(error: unknown) {
  if (error && typeof error === 'object' && 'kind' in error && error.kind === 'unknown')
    return 'No se recibió la respuesta. Comprueba el resultado antes de repetir la operación.';
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message.slice(0, 400)
    : 'No se pudo consultar el plugin.';
}

function release(native: NativeBridge, session: string, token?: string) {
  if (token) void exchange(native, session, { kind: 'cancel', token }).catch(() => undefined);
}

/** Un solo comando por vista. Una respuesta de otra sesión nunca abre un diálogo ni envía texto. */
export function useExtensions(native: NativeBridge, session: string | null) {
  const [round, refresh] = useState(0);
  const [loaded, setLoaded] = useState<{ session: string; catalog?: Catalog; error?: string }>();
  const [state, setState] = useState<CommandState>();
  const active = useRef<Active>();
  const cancel = useCallback(() => {
    const job = active.current;
    active.current = undefined;
    if (job) {
      clearTimeout(job.timer);
      release(native, job.session, job.token);
    }
    setState(undefined);
  }, [native]);
  useEffect(() => () => cancel(), [session, cancel]);
  useEffect(() => {
    setLoaded(undefined);
    if (!session) return;
    let current = true;
    void exchange(native, session, { kind: 'catalog' })
      .then((view) => {
        if (view.kind !== 'catalog') throw new Error('Catálogo de plugins incompatible.');
        if (current) setLoaded({ session, catalog: view });
      })
      .catch((error) => {
        if (current) setLoaded({ session, error: failure(error) });
      });
    return () => {
      current = false;
    };
  }, [session, native, round]);
  const catalog = loaded?.session === session ? loaded?.catalog : undefined;
  const commands: SlashCommand[] = (catalog?.commands ?? [])
    .filter((c) => !SLASH_COMMANDS.some((b) => '/' + b.name === c.name.toLowerCase()))
    .map((c) => ({
      name: `plugin:${c.name.slice(1)}`,
      mode: 'code',
      args: '[argumentos]',
      description: c.description,
    }));
  const run = useCallback(
    async function next(job: Active, action: ExtensionAction) {
      try {
        const view = await exchange(native, job.session, action);
        if (active.current !== job) {
          if (action.kind === 'start' && 'token' in view) release(native, job.session, view.token);
          return;
        }
        if (
          view.kind === 'catalog' ||
          view.kind === 'panel' ||
          ('token' in view && (view.plugin !== job.plugin || (job.token && job.token !== view.token)))
        )
          throw new Error('Respuesta de otro comando.');
        job.submitting = false;
        job.token = 'token' in view ? view.token : undefined;
        if (view.kind === 'done' && !view.text && !view.prompt) {
          cancel();
          return;
        }
        setState({ name: job.name, plugin: job.plugin, status: view });
        if (view.kind === 'running') {
          const token = view.token;
          job.timer = setTimeout(() => void next(job, { kind: 'poll', token }), 180);
        }
      } catch (error) {
        if (active.current !== job) return;
        release(native, job.session, job.token);
        job.token = undefined;
        setState({ name: job.name, plugin: job.plugin, error: failure(error) });
      }
    },
    [native, cancel],
  );
  const start = useCallback(
    (name: string, args: string) => {
      if (!session || !catalog) return 'Abre una sesión de código alojada en stratumd.';
      if (active.current) return 'Termina el comando anterior.';
      const cmd = catalog.commands.find((c) => c.name === name);
      if (!cmd) return 'Ese comando ya no está disponible.';
      if (args.length > 8000) return 'Los argumentos superan los 8000 caracteres.';
      const job = { session, name, plugin: cmd.plugin, submitting: false };
      active.current = job;
      setState({ name, plugin: cmd.plugin });
      void run(job, { kind: 'start', name, args });
    },
    [run, catalog, session],
  );
  const answer = (values: string[]) => {
    const job = active.current;
    const dialog = state?.status;
    if (!state || !job || job.session !== session || job.submitting || dialog?.kind !== 'dialog') return;
    job.submitting = true;
    setState({ ...state, submitting: true });
    void run(job, { kind: 'answer', token: dialog.token, step: dialog.step, values });
  };
  return {
    catalog,
    commands,
    session,
    error: loaded?.session === session ? loaded?.error : undefined,
    refresh: () => refresh((n) => n + 1),
    start,
    cancel,
    answer,
    state: active.current?.session === session ? state : undefined,
  };
}
