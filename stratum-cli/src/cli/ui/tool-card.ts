/**
 * Resúmenes de una línea para las tarjetas de tool call. Puro (sin React, sin
 * Node): interpreta la salida real de cada familia —el diff de `edit_file`, el
 * sobre `<exec_result>` de `exec`— para pintar `+1 −1`, `N líneas` o «en
 * segundo plano».
 */
import { toolFamily, shortLabel } from './tool-groups.js';
import type { ToolCallState } from './ToolCallBlock.js';
import { formatInput, primaryArg } from './tool-arg-label.js';
import { DIAGNOSIS_TOOL, isObservation } from '../../tools/infra/names.js';

export type ToolIntent = 'terminal' | 'diff' | 'read' | 'search' | 'web' | 'other';

/** Qué clase de salida produce la tool: decide cómo se resume. */
export function toolIntent(name: string): ToolIntent {
  if (name === 'exec' || name === 'ssh_exec') return 'terminal';
  if (name === 'edit_file' || name === 'write_file') return 'diff';
  return toolFamily(name) ?? 'other';
}

/** El diff de `edit_file`: desde `--- ` hasta la primera línea vacía; `end` apunta al resto (informe LSP). */
function diffSegment(output: string): { seg: string[]; end: number } | null {
  const lines = output.split('\n');
  const start = lines.findIndex((l) => l.startsWith('--- '));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && lines[end] !== '') end++; // dentro del diff no hay líneas vacías (el contexto vacío es ' ')
  return { seg: lines.slice(start, end), end };
}

export type DiffLine = { kind: 'add' | 'del' | 'hunk' | 'ctx'; text: string };

/** Clasifica el segmento ya recortado; las cabeceras `---`/`+++` no se devuelven. */
function classify(seg: string[]): DiffLine[] {
  const out: DiffLine[] = [];
  let i = 1; // seg[0] es siempre la cabecera `--- `
  if (seg[1]?.startsWith('+++ ')) i = 2;
  for (; i < seg.length; i++) {
    const line = seg[i]!;
    if (line.startsWith('@@')) out.push({ kind: 'hunk', text: line });
    else if (line.startsWith('+')) out.push({ kind: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) out.push({ kind: 'del', text: line.slice(1) });
    else out.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line });
  }
  return out;
}

/** Líneas del diff (`@@…` → hunk, `+x` → add, `-x` → del, ` x` → ctx); `[]` si no hay diff. */
export function diffLines(output: string): DiffLine[] {
  const found = diffSegment(output);
  return found ? classify(found.seg) : [];
}

/** `+N −M` (`partial: true` si la salida vino truncada y la cifra se queda corta); null si no hay diff. */
export function diffStats(output: string): {
  added: number;
  removed: number;
  partial: boolean;
} | null {
  const found = diffSegment(output);
  if (!found) return null;
  const lines = classify(found.seg);
  return {
    added: lines.filter((l) => l.kind === 'add').length,
    removed: lines.filter((l) => l.kind === 'del').length,
    partial: output.includes('[... output truncated ('),
  };
}

/** Texto posterior al diff (informe LSP), sin las líneas vacías del borde; '' si no hay. */
export function diffTrailer(output: string): string {
  const found = diffSegment(output);
  if (!found) return '';
  return output
    .split('\n')
    .slice(found.end)
    .join('\n')
    .replace(/^(?:\r?\n)+/, '')
    .replace(/(?:\r?\n)+$/, '');
}

/** Desescapado XML en orden seguro: `&amp;` el último (así `&amp;amp;` → `&amp;`). */
function unescapeXml(s: string): string {
  return s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

/**
 * Abre el sobre `<exec_result …>` de `exec`/`ssh_exec`: status, exitCode (null
 * si `unknown` o ausente) y body = stdout + stderr desescapados. Si el sobre
 * vino cortado por el truncado de salida (sin `</stdout>`), raspa lo que haya
 * tras la apertura, sin etiquetas. Sin sobre, la salida se devuelve tal cual.
 */
export function execSummary(output: string): {
  exitCode: number | null;
  status: string | null;
  body: string;
} {
  const open = /<exec_result\b[^>]*>/.exec(output);
  if (!open) return { exitCode: null, status: null, body: output };
  const attrs = open[0];
  const status = /\bstatus="([^"]*)"/.exec(attrs)?.[1] ?? null;
  const code = /\bexitCode="([^"]*)"/.exec(attrs)?.[1] ?? null;
  const exitCode = code !== null && /^-?\d+$/.test(code) ? Number(code) : null;
  const stdout = /<stdout>([\s\S]*?)<\/stdout>/.exec(output)?.[1];
  const stderr = /<stderr>([\s\S]*?)<\/stderr>/.exec(output)?.[1];
  let raw: string;
  if (stdout !== undefined || stderr !== undefined) {
    const parts = [stdout, stderr].filter((s): s is string => s !== undefined && s.length > 0);
    raw = parts.length > 0 ? parts.join('\n') : '';
  } else {
    raw = truncatedEnvelopeBody(output, open);
  }
  // El salto final de stdout no es contenido: pintaría una fila vacía y contaría de más.
  raw = raw.replace(/(?:\r?\n)+$/, '');
  return { exitCode, status, body: unescapeXml(raw) };
}

/** Sobre sin cierre: el texto posterior a la línea de apertura, sin etiquetas ni sangría. */
function truncatedEnvelopeBody(output: string, open: RegExpExecArray): string {
  const nl = output.indexOf('\n', open.index);
  if (nl < 0) return '';
  return output
    .slice(nl + 1)
    .replace(/^ {2}<(stdout|stderr)>/gm, '')
    .replaceAll(/<\/(stdout|stderr|exec_result)>/g, '')
    .replace(/(?:\r?\n)+$/, '');
}

/** Etiqueta de la tarjeta: ruta recortada para diff/read/search, el resto via `formatInput`. */
export function cardLabel(state: ToolCallState): string {
  const intent = toolIntent(state.name);
  if (intent === 'diff' || intent === 'read' || intent === 'search') {
    return shortLabel(primaryArg(state.input));
  }
  return formatInput(state);
}

const incidentActions: Record<string, string> = {
  assess: 'evaluada',
  hypothesis: 'hipótesis',
  observe: 'observación',
  confirm: 'confirmada',
  refute: 'descartada',
  defer: 'sin verificar',
  remediation: 'propuesta',
};

/** Solo metadatos de la consulta. Nunca mostrar una línea de log como etiqueta. */
export function observationSummary(name: string, output: string, hostTag?: string): string | null {
  try {
    const data = JSON.parse(output.split('\n', 1)[0]!);
    if (name === DIAGNOSIS_TOOL) {
      if (!data.report) return 'sin incidente';
      const last = data.incident?.entries?.at(-1);
      if (data.action === 'history') return `histórico · ${data.samples?.length ?? 0} lecturas`;
      if (data.status === 'open' && data.action !== 'status' && last?.hypothesis) {
        return [
          incidentActions[last.action] ?? last.action,
          last.hypothesis,
          last.evidence?.id,
          last.check,
        ]
          .filter(Boolean)
          .join(' · ');
      }
      const status =
        data.status === 'closed'
          ? 'cerrado'
          : data.status === 'inconclusive'
            ? 'inconcluso'
            : 'abierto';
      return `${status} · ${data.report}`;
    }
    const summary =
      name === 'log_query'
        ? `${data.matched} ${data.matched === 1 ? 'evento' : 'eventos'} · ${data.distinct} ${data.distinct === 1 ? 'grupo' : 'grupos'}`
        : name === 'net_probe'
          ? [
              data.operation,
              data.status ??
                data.reason ??
                (data.ok === true ? 'ok' : data.ok === false ? 'fallo' : null),
              `${data.elapsedMs} ms`,
            ]
              .filter(Boolean)
              .join(' ')
          : name === 'container_inspect' || name === 'k8s_inspect'
            ? [data.engine, data.context, data.namespace, data.state ?? data.total ?? data.matched]
                .filter((v) => v != null)
                .join(' · ')
            : name === 'sys_inspect'
              ? [data.platform, Array.isArray(data.gpu) ? `${data.gpu.length} GPU` : null]
                  .filter(Boolean)
                  .join(' · ')
              : data.state;
    return (
      [data.evidenceId, data.target === hostTag ? null : data.target, summary]
        .filter(Boolean)
        .join(' · ') || null
    );
  } catch {
    return null;
  }
}

/** Resumen de una línea (`+1 −1`, `3 líneas`, «en segundo plano»); null si no aporta nada. */
export function cardSummary(state: ToolCallState): string | null {
  if (state.status !== 'completed' || !state.output) return null;
  if (state.name === DIAGNOSIS_TOOL || isObservation(state.name)) {
    const target = state.input?.target;
    const hostTag = typeof target === 'string' && target.startsWith('ssh:') ? target : undefined;
    return observationSummary(state.name, state.output, hostTag);
  }
  const intent = toolIntent(state.name);
  if (intent === 'diff') {
    const stats = diffStats(state.output);
    return stats ? `+${stats.added} −${stats.removed}${stats.partial ? '…' : ''}` : null;
  }
  if (intent === 'terminal') {
    // Un exec a segundo plano vuelve con el job vivo: su sobre es `<exec_job>`, no salida.
    if (state.output.trimStart().startsWith('<exec_job')) return 'en segundo plano';
    // Un exit ≠ 0, timeout o cancelado llega como `error` (lo pinta `errorHeadline`).
    const { body } = execSummary(state.output);
    const lines = body.split('\n').filter((l) => l.trim() !== '').length;
    if (lines === 0) return null;
    return lines === 1 ? '1 línea' : `${lines} líneas`;
  }
  if (state.name === 'grep' || state.name === 'glob' || state.name === 'web_search') {
    if (/^\(no (matches|results|files)/i.test(state.output)) return 'sin resultados';
    const rows = state.output
      .split('\n')
      .filter((line) =>
        state.name === 'web_search' ? /^\d+\. /.test(line) : line.trim() && !line.startsWith('('),
      );
    if (!rows.length) return null;
    const noun =
      state.name === 'glob' ? 'fichero' : state.name === 'grep' ? 'coincidencia' : 'resultado';
    return rows.length + ' ' + noun + (rows.length === 1 ? '' : 's');
  }
  if (state.name === 'read_file') {
    // Salida real: líneas `12: texto`; el pie `(File has more lines…)` no cuenta.
    const lines = state.output.split('\n').filter((l) => /^\d+: /.test(l));
    // El salto final genera una última numerada vacía (`4: `): no es contenido.
    const last = lines[lines.length - 1];
    if (
      last !== undefined &&
      /^\d+: $/.test(last) &&
      !state.output.includes('(File has more lines')
    ) {
      lines.pop();
    }
    if (lines.length === 0) return null;
    return lines.length === 1 ? '1 línea' : `${lines.length} líneas`;
  }
  return null;
}
