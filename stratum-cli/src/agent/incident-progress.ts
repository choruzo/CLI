import type { ToolCallReady } from './types.js';
import { createHash } from 'node:crypto';

// Un control por turno de diagnóstico. No comparte caché entre agentes, no
// reemplaza una lectura por datos viejos y no confunde stats con una constante.
function key(call: ToolCallReady) {
  const p = call.input;
  if (
    call.name !== 'container_inspect' ||
    (p.engine ?? 'docker') !== 'docker' ||
    !p.name ||
    (p.operation !== 'inspect' && p.operation !== 'logs')
  )
    return;
  return JSON.stringify([
    p.target ?? 'local',
    p.context,
    p.name,
    p.operation,
    ...(p.operation === 'logs' ? [p.minutes ?? 30, p.limit ?? 15] : []),
  ]);
}

export class IncidentProgress {
  private seen = new Map<string, { hash: string; repeats: number; id: string; at: number }>();
  private idle = 0;
  reset() {
    this.seen.clear();
    this.idle = 0;
  }
  redundant(call: ToolCallReady) {
    const k = key(call);
    const previous = k && this.seen.get(k);
    if (previous && previous.repeats >= 2 && Date.now() - previous.at < 30000)
      return (
        'This read was not run. Two recent observations were equivalent. Use ' +
        previous.id +
        ' to assess a hypothesis, or record what is missing with inconclusive.'
      );
  }
  // Solo cuentan respuestas originales de la herramienta con recibo. No
  // almacenar un segundo ejemplar de los registros ni texto de los plugins.
  observe(call: ToolCallReady, output: string, id: string) {
    const k = key(call);
    if (!k) return true;
    try {
      const data = JSON.parse(output);
      if (data.tool !== call.name || data.operation !== call.input.operation) return true;
      delete data.timestamp;
      if (Array.isArray(data.probes))
        data.probes = data.probes.map((p: { exitCode: number }) => p.exitCode);
      const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex');
      const prev = this.seen.get(k);
      const same = prev?.hash === hash && Date.now() - prev.at < 30000;
      this.seen.set(k, { hash, id, at: Date.now(), repeats: same ? prev.repeats + 1 : 1 });
      return !same;
    } catch {
      return true;
    }
  }
  // Los avisos status/review, argumentos inválidos y lecturas sin novedad
  // no son avances. Una transición aceptada o nueva medición reinicia la cuenta.
  finishRound(advanced: boolean) {
    this.idle = advanced ? 0 : this.idle + 1;
    return this.idle >= 3 ? 'stop' : this.idle === 2 ? 'warn' : 'continue';
  }
}
