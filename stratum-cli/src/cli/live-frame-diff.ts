/**
 * Ink 5 log-update termina cada frame con un salto. El cursor queda en la
 * columna 1 de la fila siguiente. Solo optimizamos su secuencia exacta de
 * borrado y repintado cuando se conserva la geometría del bloque.
 */
const repaint = /^(?:\x1b\[2K\x1b\[1A)*\x1b\[2K\x1b\[G/;

export class LiveFrameDiff {
  private previous?: string[];
  private columns?: number;
  private rows?: number;

  reset(): void {
    this.previous = undefined;
  }

  update(chunk: string, columns?: number, rows?: number): string {
    const prefix = repaint.exec(chunk)?.[0];
    const previous = this.previous;
    this.reset();
    // log.clear(), contenido de Static, controles y formatos desconocidos
    // invalidan la referencia. Ink se ocupa de posicionar el bloque nuevo.
    if (!prefix || !chunk.endsWith('\n')) return chunk;
    const lines = chunk.slice(prefix.length, -1).split('\n');
    const sameSize = columns === this.columns && rows === this.rows;
    this.columns = columns;
    this.rows = rows;
    this.previous = lines;
    if (
      !sameSize ||
      previous?.length !== lines.length ||
      prefix.split('\x1b[2K').length !== lines.length + 2
    )
      return chunk;

    let output = '';
    let cursor = lines.length;
    for (let i = 0; i < lines.length; i++) {
      if (previous[i] === lines[i]) continue;
      // CR cancela el ajuste pendiente si la línea llenaba la última columna.
      output += '\r' + (i < cursor ? '\x1b[' + (cursor - i) + 'A' : '\x1b[' + (i - cursor) + 'B');
      output += '\x1b[2K' + lines[i];
      cursor = i;
    }
    return output ? output + '\r\x1b[' + (lines.length - cursor) + 'B' : '';
  }
}
