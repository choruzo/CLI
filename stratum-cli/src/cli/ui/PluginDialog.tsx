import React, { useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import type { Answer, Dialog } from '../../plugins/presentation.js';
import type { PanelContent } from '../../plugins/api.js';
import TextInput from './components/TextInput.js';
import { theme } from './theme.js';

export function progressBar(f: number) {
  const n = Math.round(12 * f);
  return '█'.repeat(n) + '░'.repeat(12 - n) + ' ' + Math.round(100 * f) + '%';
}

/** Líneas desplazables sin perder el extremo derecho de comandos largos. */
export function wrapRows(text: string, width: number) {
  const rows: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\t/g, '  ');
    if (line.length <= width && /^[\u0020-\u024f]*$/.test(line)) {
      rows.push(line);
      continue;
    }
    let current = '',
      size = 0;
    for (const c of line) {
      const n = /[\p{Extended_Pictographic}\u2e80-\u9fff\uac00-\ud7ff\uff01-\uff60]/u.test(c)
        ? 2
        : 1;
      if (size + n > width && current) {
        rows.push(current);
        current = '';
        size = 0;
      }
      current += c;
      size += n;
    }
    rows.push(current);
  }
  return rows;
}

export function ContentView({
  content,
  width,
  height,
  interactive = false,
}: {
  content: PanelContent;
  width: number;
  height: number;
  interactive?: boolean;
}) {
  const [row, setRow] = useState(0);
  const [col, setCol] = useState(0);
  const table = content.type === 'table' ? content : undefined;
  const raw =
    content.type === 'text'
      ? content.text.split('\n')
      : content.type === 'progress'
        ? [progressBar(content.value) + ' ' + (content.label ?? '')]
        : table
          ? []
          : 'lines' in content
            ? content.lines
            : [];
  const lines = interactive ? raw.flatMap((line) => wrapRows(line, width)) : raw;
  const count = table?.rows.length ?? lines.length;
  const size = Math.max(1, height - (table ? 1 : 0));
  const max = Math.max(0, count - size);
  const start = Math.min(max, row);
  const cols = Math.max(1, Math.min(table?.columns.length ?? 1, Math.floor(width / 12)));
  const first = Math.min(col, (table?.columns.length ?? 1) - cols);
  useInput(
    (_, key) => {
      if (key.upArrow || key.pageUp) setRow(Math.max(0, start - (key.pageUp ? size : 1)));
      if (key.downArrow || key.pageDown) setRow(Math.min(max, start + (key.pageDown ? size : 1)));
      if (key.leftArrow) setCol(Math.max(0, first - 1));
      if (key.rightArrow && table) setCol(Math.min(first + 1, table.columns.length - cols));
    },
    { isActive: interactive },
  );
  const cells = (values: string[], header = false) =>
    values.slice(first, first + cols).map((text, index) => (
      <Box key={index} width={Math.max(1, Math.floor(width / cols))} paddingRight={1}>
        <Text bold={header} color={header ? theme.accent : undefined} wrap="truncate-end">
          {text || ' '}
        </Text>
      </Box>
    ));
  return (
    <Box flexDirection="column" width={width}>
      {table && height > 1 && <Box>{cells(table.columns, true)}</Box>}
      {table
        ? table.rows
            .slice(start, start + size)
            .map((values, i) => <Box key={i}>{cells(values)}</Box>)
        : lines.slice(start, start + size).map((line, i) => (
            <Text
              key={i}
              wrap="truncate-end"
              color={
                content.type === 'diff'
                  ? line.startsWith('+')
                    ? theme.success
                    : line.startsWith('-')
                      ? theme.error
                      : undefined
                  : undefined
              }
            >
              {line || ' '}
            </Text>
          ))}
      {!count && <Text dimColor>Sin datos</Text>}
    </Box>
  );
}

export interface Question {
  id: number;
  plugin?: string;
  dialog: Dialog;
  answer: (result: Answer) => void;
  cancel: () => void;
}
export function PluginDialog({ plugin, dialog, answer, cancel }: Question) {
  const { stdout } = useStdout();
  const height = Math.max(2, (stdout.rows ?? 24) - 11);
  const width = Math.max(8, (stdout.columns ?? 80) - 6);
  const [query, search] = useState('');
  const [cursor, move] = useState(0);
  const [selected, toggle] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [values, set] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      dialog.kind === 'form' ? dialog.fields.map((f) => [f.name, f.defaultValue ?? '']) : [],
    ),
  );
  const options =
    'options' in dialog
      ? dialog.options.filter((o) => o.toLowerCase().includes(query.toLowerCase()))
      : [];
  const field = dialog.kind === 'form' ? dialog.fields[cursor] : undefined;
  const start = Math.max(0, cursor - height + 1);
  const submit = (value: string) => {
    if (!field || dialog.kind !== 'form') return;
    const why = field.required && !value.trim() ? 'Campo obligatorio' : field.validate?.(value);
    if (why) {
      setError(why);
      return;
    }
    const next = { ...values, [field.name]: value };
    if (cursor === dialog.fields.length - 1) answer(next);
    else {
      set(next);
      setError('');
      move(cursor + 1);
    }
  };
  useInput((input, key) => {
    if (key.escape) return cancel();
    if (key.ctrl || key.meta) return;
    if (dialog.kind === 'show') {
      if (key.return) answer(undefined);
      return;
    }
    if (dialog.kind === 'confirm') {
      if (['s', 'y', 'n'].includes(input.toLowerCase()) || key.return)
        answer(!key.return && input.toLowerCase() !== 'n');
      return;
    }
    if (dialog.kind === 'form') {
      if (key.tab && key.shift) {
        move(Math.max(0, cursor - 1));
        setError('');
      } else if (key.tab && field) submit(values[field.name] ?? '');
      return;
    }
    const current = options[cursor];
    if (key.upArrow) move(Math.max(0, cursor - 1));
    else if (key.downArrow) move(Math.max(0, Math.min(cursor + 1, options.length - 1)));
    else if (key.return) {
      if (dialog.kind === 'multiSelect') answer(selected);
      else if (current !== undefined) answer(current);
    } else if (input === ' ' && dialog.kind === 'multiSelect') {
      if (current !== undefined)
        toggle(
          selected.includes(current)
            ? selected.filter((v) => v !== current)
            : [...selected, current],
        );
    } else if (key.backspace || key.delete) {
      search(query.slice(0, -1));
      move(0);
    } else if (input && !key.leftArrow && !key.rightArrow) {
      search((query + input).slice(0, 100));
      move(0);
    }
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.borderAccent} paddingX={1}>
      <Text color={theme.accent} bold wrap="truncate-end">
        {plugin ? 'Plugin · ' + plugin : 'Stratum · Confianza del proyecto'}
      </Text>
      <Text bold>{dialog.title}</Text>
      {dialog.kind === 'confirm' && (
        <Text>
          {plugin
            ? 'Confirmar en el plugin'
            : 'Autorizar esta huella y ejecutar el código local con tus permisos'}{' '}
          · S / N (predeterminado)
        </Text>
      )}
      {dialog.kind === 'show' && (
        <ContentView content={dialog.content} height={height} width={width} interactive />
      )}
      {'options' in dialog && (
        <>
          <Text color={theme.textMuted}>
            Buscar › {query || '…'}{' '}
            {dialog.kind === 'multiSelect' ? '  ·  Espacio marca (' + selected.length + ')' : ''}
          </Text>
          {options.slice(start, start + height).map((item, i) => (
            <Text
              key={i}
              color={start + i === cursor ? theme.accent : undefined}
              wrap="truncate-end"
            >
              {start + i === cursor ? '❯ ' : '  '}
              {dialog.kind === 'multiSelect' ? (selected.includes(item) ? '☑ ' : '☐ ') : ''}
              {item}
            </Text>
          ))}
          {!options.length && <Text dimColor>Sin coincidencias</Text>}
        </>
      )}
      {field && dialog.kind === 'form' && (
        <>
          <Text>
            {cursor + 1}/{dialog.fields.length} · {field.label}
          </Text>
          <Box>
            <Text color={theme.accent}>› </Text>
            <TextInput
              key={cursor}
              value={values[field.name] ?? ''}
              onChange={(v) => {
                set({ ...values, [field.name]: v });
                setError('');
              }}
              onSubmit={submit}
            />
          </Box>
          {!!error && <Text color={theme.error}>{error}</Text>}
        </>
      )}
      <Text dimColor wrap="truncate-end">
        {dialog.kind === 'show'
          ? '↑↓ ←→ · PgUp/PgDn · Enter cerrar'
          : field
            ? 'Enter continuar · Mayús+Tab volver'
            : dialog.kind === 'confirm'
              ? 'Enter rechazar'
              : '↑↓ seleccionar · Enter aceptar'}{' '}
        · Esc cancelar
      </Text>
    </Box>
  );
}
