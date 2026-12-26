import React, { useEffect, useMemo, useRef, useState } from 'react';
import { cleanPluginText } from '../../plugins/extensions.js';
import { prepareReload, watchPlugins } from '../../plugins/reload.js';
import { pluginDetails } from '../../plugins/report.js';
import type { LoadPluginsOptions, PluginHost } from '../../plugins/index.js';
import type { CommandDisplay } from '../../plugins/presentation.js';
import type { StratumAgent } from '../../agent/core.js';
import type { BackgroundJob } from '../../jobs/types.js';
import type { AppState } from './App.js';
import { PluginDialog, progressBar, type Question } from './PluginDialog.js';
import { PanelPicker, nativePanels } from './Panels.js';
import { LiveSessions, useLiveSessions } from './LiveSessions.js';

interface Props {
  state: AppState;
  agent: StratumAgent;
  plugins?: PluginHost;
  options?: LoadPluginsOptions;
  version: number;
  refresh: () => void;
  pending: React.MutableRefObject<AbortController | null>;
  busy: boolean;
  message: (text: string) => void;
  hint: (text: string | null) => void;
  jobs: BackgroundJob[];
  now: number;
}
export function useExtensions({
  state,
  agent,
  plugins,
  options,
  version,
  refresh,
  pending,
  busy,
  message,
  hint,
  jobs,
  now,
}: Props) {
  const [view, open] = useState<'panels' | 'live'>();
  const [question, show] = useState<Question>();
  const [watching, watch] = useState(false);
  const [pinned, pin] = useState<string[]>([]);
  const [compact, fold] = useState(false);
  const serial = useRef(0);
  const extra = useMemo(() => plugins?.panels() ?? [], [plugins, version]);
  const live = useLiveSessions(
    view === 'live' || pinned.includes('sessions') || view === 'panels',
    view === 'live',
  );
  // La paleta necesita los ids aunque no haya paneles visibles. No volver a
  // formatear el árbol de Git y los subagentes por cada delta de texto.
  const panels = useMemo(
    () => [...nativePanels(state, jobs, now, live.content), ...extra],
    [
      state.changes,
      state.subagentTranscripts,
      state.contextMax,
      state.contextUsed,
      jobs,
      now,
      live.content.text,
      extra,
    ],
  );
  const toggle = (id: string) =>
    pin((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]));
  const close = () => open(undefined);
  const gate = state.pendingApproval || !!state.pendingQuestions || !!state.pendingConfirm;
  useEffect(() => {
    if (gate) open(undefined);
  }, [gate]);

  const display: CommandDisplay = useMemo(
    () => ({
      ask: (plugin, dialog, signal) =>
        new Promise((resolve, reject) => {
          const id = ++serial.current;
          const clear = () => show((current) => (current?.id === id ? undefined : current));
          const aborted = () => {
            clear();
            reject(new Error('Cancelado'));
          };
          if (signal.aborted) return aborted();
          signal.addEventListener('abort', aborted, { once: true });
          show({
            id,
            plugin,
            dialog,
            cancel: () => pending.current?.abort(),
            answer: (result) => {
              signal.removeEventListener('abort', aborted);
              clear();
              resolve(result);
            },
          });
        }),
      progress: (plugin, label, value) =>
        hint('Plugin · ' + plugin + ' · ' + progressBar(value) + ' ' + label + ' · Ctrl+C cancela'),
    }),
    [pending, hint],
  );

  const reload = async (id?: string, automatic = false) => {
    if (!plugins || !options) return message('No hay cargador de plugins en esta sesión.');
    if (pending.current || busy || state.thinking || gate || view)
      return message('Espera al final del turno.');
    if (agent.getActiveProfile()?.source?.scope === 'plugin')
      return message('Cambia antes a un perfil sin plugin con /agent.');
    const ctrl = new AbortController();
    pending.current = ctrl;
    hint('Recargando plugins…');
    try {
      const { next, target } = await prepareReload(
        plugins,
        options,
        id,
        automatic
          ? undefined
          : async (project) => {
              const title = [
                cleanPluginText(project.root).replace(/\s+/g, ' '),
                project.fingerprint,
                ...Array.from(project.files.keys())
                  .slice(0, 4)
                  .map((name) => cleanPluginText(name, undefined, 90).replace(/\s+/g, ' ')),
                project.files.size + ' archivos. ¿Confiar en esta versión?',
              ].join('\n');
              return (await display.ask('', { kind: 'confirm', title }, ctrl.signal))
                ? 'trusted'
                : 'skip';
            },
      );
      if (ctrl.signal.aborted) {
        await next.dispose('discarded');
        return;
      }
      await agent.replacePlugins(next, target);
      refresh();
      const skipped = plugins.report().skipped;
      message(
        'Plugins recargados · ' +
          (target ?? plugins.size) +
          (skipped.length ? ' · ' + skipped.length + ' omitidos · /plugins errors' : '') +
          (skipped.some((s) => s.source === 'project' && s.reason.includes('autorización'))
            ? '\nRevisa la nueva huella con /plugins reload.'
            : ''),
      );
    } catch (error) {
      if (!ctrl.signal.aborted)
        message('Recarga · ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      pending.current = null;
      hint(null);
    }
  };
  const latest = useRef({ reload, blocked: false, message });
  latest.current = {
    reload,
    blocked: busy || state.thinking || gate || !!view || !!state.inputValue || !!question,
    message,
  };
  const dirty = useRef(false);
  useEffect(() => {
    if (!plugins || !options || !watching) {
      dirty.current = false;
      return;
    }
    const stop = watchPlugins(
      plugins,
      options,
      () => {
        dirty.current = true;
      },
      (msg) => latest.current.message('Vigilancia · ' + msg),
    );
    const timer = setInterval(() => {
      if (!dirty.current || pending.current || latest.current.blocked) return;
      dirty.current = false;
      void latest.current.reload(undefined, true);
    }, 300);
    return () => {
      stop();
      clearInterval(timer);
    };
  }, [watching, plugins, options, version, pending]);

  const command = (cmd: string) => {
    const [key, action, id, more] = cmd.split(/\s+/);
    if (cmd === '/sessions live') open('live');
    else if (cmd === '/panels') open('panels');
    else if (key === '/layout') {
      if (id || !['compact', 'split', 'reset'].includes(action ?? ''))
        message('Usa /layout compact, split o reset.');
      else {
        fold(action === 'compact');
        if (action === 'reset') pin([]);
        message(
          'Distribución · ' +
            action +
            (action === 'split' && !pinned.length ? ' · Fija paneles con /panels' : ''),
        );
      }
    } else if (key === '/panel') {
      if (
        !id ||
        more ||
        !['pin', 'hide'].includes(action ?? '') ||
        !panels.some((p) => p.id === id)
      )
        message('Usa /panel pin <id> o /panel hide <id> · ' + panels.map((p) => p.id).join(', '));
      else {
        if (pinned.includes(id) !== (action === 'pin')) toggle(id);
        message((action === 'pin' ? 'Panel fijado · ' : 'Panel oculto · ') + id);
      }
    } else if (key === '/plugins' && action === 'reload' && !more) void reload(id);
    else if (cmd === '/plugins watch') {
      if (options?.disabled) message('Plugins desactivados con --no-plugins.');
      else {
        watch(!watching);
        message('Recarga automática ' + (watching ? 'desactivada' : 'activada'));
      }
    } else if (plugins && (cmd === '/plugins errors' || (key === '/plugins' && action === 'info')))
      message(
        action === 'info' && !id ? 'Usa /plugins info <id>' : pluginDetails(plugins.report(), id),
      );
    else return false;
    return true;
  };
  const overlay = gate ? null : question ? (
    <PluginDialog key={question.id} {...question} />
  ) : view === 'panels' ? (
    <PanelPicker panels={panels} pinned={pinned} toggle={toggle} close={close} />
  ) : view === 'live' ? (
    <LiveSessions live={live} close={close} />
  ) : null;
  return {
    command,
    display,
    overlay,
    close,
    compact,
    panels: pinned.flatMap((id) => panels.filter((p) => p.id === id)),
  };
}
