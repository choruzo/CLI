import React, { useRef, useState } from 'react';
import { Text, useInput } from 'ink';
import { theme } from '../theme.js';
import { applyKey, type InputEdit } from './text-input-edit.js';

interface Props {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (value: string) => void;
  placeholder?: string;
  focus?: boolean;
  mask?: string;
  showCursor?: boolean;
  fileReferences?: boolean;
}

/**
 * Campo de texto de una línea. Sustituye a `ink-text-input`, que perdía texto al
 * pegar: `useInput` cambia de manejador en un efecto pasivo, después de pintar, y
 * un pegado largo llega en varias lecturas seguidas. La segunda la atendía el
 * manejador anterior, con el valor de antes de la primera, y la pisaba.
 *
 * Aquí el valor y el cursor vigentes van en `edit`, que se actualiza en el acto:
 * da igual qué manejador atienda cada lectura.
 */
export default function TextInput(props: Props) {
  const { value, placeholder = '', focus = true, mask, showCursor = true } = props;
  const [, repaint] = useState(0);
  const edit = useRef<InputEdit>({ value, cursor: value.length });
  // Manda quien lo usa: puede haber reescrito el valor (historial, completar un
  // comando) o rechazado el cambio. Con el cursor al final, sigue al final.
  if (edit.current.value !== value) {
    const { value: old, cursor } = edit.current;
    edit.current = {
      value,
      cursor: cursor >= old.length ? value.length : Math.min(cursor, value.length),
    };
  }
  const latest = useRef(props);
  latest.current = props;

  useInput(
    (input, key) => {
      const { onChange, onSubmit, showCursor: movable = true } = latest.current;
      if (key.return) {
        onSubmit?.(edit.current.value);
        return;
      }
      const before = edit.current;
      const next = applyKey(before, input, key, movable, latest.current.fileReferences);
      if (!next) return;
      edit.current = next;
      repaint((n) => n + 1);
      if (next.value !== before.value) onChange(next.value);
    },
    { isActive: focus },
  );

  const cursorOn = showCursor && focus;
  if (value.length === 0) {
    if (!cursorOn) return <Text color="gray">{placeholder}</Text>;
    return (
      <Text>
        <Text inverse>{placeholder[0] ?? ' '}</Text>
        <Text color="gray">{placeholder.slice(1)}</Text>
      </Text>
    );
  }
  const shown = mask ? mask.repeat(value.length) : value;
  if (!cursorOn) return <Text>{shown}</Text>;
  const { cursor } = edit.current;
  // Un emoji son dos unidades: se invierte entero, no media pareja.
  const under = shown.slice(cursor)[Symbol.iterator]().next().value ?? ' ';
  return (
    <Text color={theme.textPrimary}>
      {props.fileReferences && !mask && shown.includes('@')
        ? shown
            .slice(0, cursor)
            .split(/(?<!\S)(@(?:\.\/[^\s"]+|"[^"\n]+"))(?=\s)/g)
            .map((part, i) =>
              i % 2 ? (
                <Text key={i} color={theme.accentBright} bold>
                  {part}
                </Text>
              ) : (
                part
              ),
            )
        : shown.slice(0, cursor)}
      <Text inverse>{under}</Text>
      {shown.slice(cursor + under.length)}
    </Text>
  );
}
