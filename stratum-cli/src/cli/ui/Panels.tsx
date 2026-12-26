import React, { useEffect, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import type { PanelContent } from '../../plugins/api.js';
import type { AppState } from './App.js';
import type { BackgroundJob } from '../../jobs/types.js';
import { formatJobRows } from './JobsView.js';
import { ContentView } from './PluginDialog.js';
import { theme } from './theme.js';

export interface Panel {
  id: string;
  title: string;
  plugin?: string;
  content?: PanelContent;
  refreshInterval?: number;
  render?: (s: AbortSignal) => Promise<PanelContent>;
}
export function nativePanels(
  state: AppState,
  jobs: BackgroundJob[],
  now: number,
  sessions: PanelContent,
): Panel[] {
  const { changes: g, contextUsed: used, contextMax: max } = state;
  const agents = Array.from(state.subagentTranscripts.values()).reverse();
  const lines = (lines: string[], empty: string): PanelContent => ({
    type: 'text',
    text: lines.join('\n') || empty,
  });
  return [
    {
      id: 'git',
      title: 'Git',
      content: lines(
        g.isRepo
          ? [
              `+${g.added} −${g.deleted} · ${g.files} archivos`,
              ...g.changes.map((c) => `+${c.added} −${c.deleted}  ${c.path}`),
            ]
          : [],
        'Sin repositorio Git',
      ),
    },
    {
      id: 'context',
      title: 'Contexto',
      content: {
        type: 'progress',
        value: max > 0 ? Math.max(0, Math.min(1, used / max)) : 0,
        label: used + ' / ' + max,
      },
    },
    {
      id: 'agents',
      title: 'Subagentes',
      content: lines(
        agents.map((a) => `${a.profile}#${a.n} · ${a.status}`),
        'Sin subagentes',
      ),
    },
    {
      id: 'jobs',
      title: 'Segundo plano',
      content: lines(formatJobRows(jobs, now, 14), 'Sin tareas'),
    },
    { id: 'sessions', title: 'Sesiones de stratumd', content: sessions },
  ];
}

function Body({
  panel,
  width,
  height,
  interactive = false,
}: {
  panel: Panel;
  width: number;
  height: number;
  interactive?: boolean;
}) {
  const [result, set] = useState<PanelContent>();
  const { render, refreshInterval } = panel;
  useEffect(() => {
    if (!render) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    set(undefined);
    const tick = async () => {
      const data = await render(ctrl.signal).catch(() => ({
        type: 'text' as const,
        text: 'No se pudo actualizar',
      }));
      if (ctrl.signal.aborted) return;
      set(data);
      timer = setTimeout(() => void tick(), refreshInterval ?? 5000);
    };
    void tick();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [render, refreshInterval]);
  return (
    <ContentView
      content={panel.content ?? result ?? { type: 'text', text: 'Cargando…' }}
      width={width}
      height={height}
      interactive={interactive}
    />
  );
}

export function PanelPicker({
  panels,
  pinned,
  toggle,
  close,
}: {
  panels: Panel[];
  pinned: string[];
  toggle: (id: string) => void;
  close: () => void;
}) {
  const [at, move] = useState(0);
  const [open, view] = useState(false);
  const { stdout } = useStdout();
  const height = Math.max(2, (stdout.rows ?? 24) - 10);
  const current = panels[at] ?? panels[0]!;
  useInput((input, key) => {
    if (key.escape || (key.return && open)) {
      if (open) view(false);
      else close();
      return;
    }
    if (input === ' ') toggle(current.id);
    if (open) return;
    if (key.return) view(true);
    if (key.upArrow) move(Math.max(0, at - 1));
    if (key.downArrow) move(Math.min(panels.length - 1, at + 1));
  });
  const first = Math.max(0, at - height + 1);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.borderAccent} paddingX={1}>
      <Text color={theme.accent} bold>
        {open ? current.title : 'Paneles disponibles'}
      </Text>
      {open ? (
        <Body
          panel={current}
          width={Math.max(8, (stdout.columns ?? 80) - 6)}
          height={height}
          interactive
        />
      ) : (
        panels.slice(first, first + height).map((p) => (
          <Text key={p.id} wrap="truncate-end" color={current === p ? theme.accent : undefined}>
            {current === p ? '❯ ' : '  '}
            {pinned.includes(p.id) ? '● ' : '○ '}
            {p.title} · {p.id}
            {p.plugin ? ' (' + p.plugin + ')' : ''}
          </Text>
        ))
      )}
      <Text dimColor wrap="truncate-end">
        {open ? '↑↓ ←→ · PgUp/PgDn' : '↑↓ seleccionar · Enter abrir'} · Espacio fijar/ocultar · Esc
        volver
      </Text>
    </Box>
  );
}

export function panelLayout(columns: number, rows: number, compact: boolean, count: number) {
  if (!count || compact || columns < 100 || rows < 18) return 0;
  return Math.min(42, Math.floor(columns * 0.32));
}
export function Sidebar({ panels, width, rows }: { panels: Panel[]; width: number; rows: number }) {
  if (!panels.length) return null;
  if (!width)
    return (
      <Text color={theme.accent} wrap="truncate-end">
        {' '}
        ◧ {panels.map((p) => p.title).join(' · ')} /panels
      </Text>
    );
  const max = Math.max(1, Math.floor((rows - 7) / 3));
  const shown = panels.slice(0, max);
  const height = Math.max(1, Math.floor((rows - 7) / shown.length) - 2);
  return (
    <Box
      flexDirection="column"
      width={width}
      flexShrink={0}
      borderStyle="single"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={theme.borderSubtle}
      paddingLeft={1}
    >
      {shown.map((p) => (
        <Box key={p.id} flexDirection="column" marginBottom={1}>
          <Text bold color={theme.accent} wrap="truncate-end">
            {p.title}
          </Text>
          <Body panel={p} width={width - 3} height={height} />
        </Box>
      ))}
      {panels.length > max && <Text dimColor>+{panels.length - max} en /panels</Text>}
    </Box>
  );
}
