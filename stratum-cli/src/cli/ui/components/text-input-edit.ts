import type { Key } from 'ink';

/** Lo escrito en un campo de texto y dónde está el cursor. */
export interface InputEdit {
  value: string;
  cursor: number;
}

/**
 * Aplica una tecla (o un trozo pegado) y devuelve el estado nuevo, o `null` si esa
 * tecla no es del campo. Función pura: el estado vigente lo pone quien llama.
 */
export function applyKey(
  { value, cursor }: InputEdit,
  input: string,
  key: Partial<Key>,
  movable = true,
  fileReferences = false,
): InputEdit | null {
  if (key.upArrow || key.downArrow || key.tab || (key.ctrl && input === 'c')) return null;
  const at = Math.min(Math.max(cursor, 0), value.length);
  if (key.leftArrow) return { value, cursor: movable ? Math.max(0, at - 1) : at };
  if (key.rightArrow) return { value, cursor: movable ? Math.min(value.length, at + 1) : at };
  if (key.backspace || key.delete) {
    if (at === 0) return { value, cursor: at };
    // Tab deja una referencia completa seguida de un espacio. Retroceso en
    // ese punto la retira de una vez. Dentro de la ruta se puede editar.
    if (fileReferences && value[at - 1] === ' ') {
      const token = /(?:^|\s)(@(?:\.\/[^\s"]+|"[^"\n]+") )$/.exec(value.slice(0, at));
      if (token) {
        const start = at - token[1]!.length;
        return { value: value.slice(0, start) + value.slice(at), cursor: start };
      }
    }
    return { value: value.slice(0, at - 1) + value.slice(at), cursor: at - 1 };
  }
  return { value: value.slice(0, at) + input + value.slice(at), cursor: at + input.length };
}
