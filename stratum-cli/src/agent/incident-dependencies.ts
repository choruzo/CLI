import type { Evidence, Incident } from './incident.js';
import type { Topology } from './incident-topology.js';
import type { SignalKind } from './incident-signals.js';

type Node = Topology['nodes'][number];
export type DependencyState = 'compatible' | 'reversed' | 'unknown';
export interface Dependency {
  from: string;
  to: string;
  state: DependencyState;
  consumer?: string;
  provider?: string;
  seconds?: number;
  description: string;
}

const mechanisms: SignalKind[] = [
  'oom',
  'enospc',
  'gpuMemory',
  'missing',
  'readOnly',
  'permission',
  'dns',
];
function signals(reads: readonly Evidence[], node: Node) {
  return reads
    .flatMap((r) =>
      r.target === node.target && r.tool === 'log_query' && r.facts?.host
        ? r.facts.signals
            .filter((s) => !s.sample && node.unit && s.source === node.unit)
            .map((s) => ({ ...s, id: r.id, host: r.facts!.host }))
        : [],
    )
    .sort((a, b) => a.at.localeCompare(b.at));
}

function label(incident: Incident, reads: readonly Evidence[], node: Node) {
  const local = reads.filter((r) => r.target === node.target);
  const observations = local.map((r) => r.id);
  const hypotheses = [
    ...new Set(
      incident.entries.flatMap((e) =>
        e.evidence?.target === node.target && e.hypothesis ? [e.hypothesis] : [],
      ),
    ),
  ];
  const unavailable = incident.failedReads?.filter((r) => r.target === node.target) ?? [];
  const state = local
    .filter((r) => r.facts?.service?.unit && r.facts.service.unit === node.unit)
    .sort((a, b) => a.at.localeCompare(b.at))
    .at(-1);
  const refs = [
    ...hypotheses,
    ...observations,
    ...(state ? [state.facts!.service!.state + ' en ' + state.id] : []),
    ...(unavailable.length
      ? [
          unavailable.some((f) => f.reason === 'permission')
            ? 'acceso denegado'
            : 'lectura no disponible',
        ]
      : []),
  ];
  return (
    [node.unit, node.target].filter(Boolean).join(' en ') +
    ' (' +
    (refs.join(', ') || 'sin lectura') +
    ')'
  );
}

/** Se comparan primeras apariciones en UTC de ambos journals. Nunca usar
 * el orden de llegada de los hijos, la hora local de una muestra ni una
 * frase de la hipótesis para completar la cronología de un servidor. */
export function dependencies(incident: Incident, reads: readonly Evidence[]): Dependency[] {
  const topology = incident.limits?.topology;
  if (!topology) return [];
  return topology.links.map(({ from, to }) => {
    const a = topology.nodes.find((n) => n.target === from)!;
    const b = topology.nodes.find((n) => n.target === to)!;
    const client = signals(reads, a);
    const backend = signals(reads, b);
    const timeout = client.find((s) => s.kind === 'timeout' && b.unit && s.peer === b.unit);
    const prefix = label(incident, reads, a) + ' → ' + label(incident, reads, b) + '. ';
    const unknown = (reason: string): Dependency => ({
      from,
      to,
      state: 'unknown',
      consumer: timeout?.id,
      description: prefix + 'Relación causal no verificada. ' + reason,
    });
    if (!timeout) return unknown('Falta una espera agotada que identifique a la dependencia.');
    if (
      [a, b].some(
        (n) =>
          new Set(
            reads.filter((r) => r.target === n.target && r.facts?.host).map((r) => r.facts!.host),
          ).size > 1,
      )
    )
      return unknown('Cambió la identidad de un destino.');
    // En A → B → C, B puede registrar únicamente la espera de C.
    // Sirve para ordenar los saltos, nunca para confirmar B como origen.
    const peers = topology.links
      .filter((l) => l.from === to)
      .map((l) => topology.nodes.find((n) => n.target === l.to)?.unit);
    const event = backend.find(
      (s) =>
        (mechanisms.includes(s.kind) ||
          (s.kind === 'timeout' && s.peer && peers.includes(s.peer))) &&
        Math.abs(Date.parse(s.at) - Date.parse(timeout.at)) <= 300000 &&
        !backend.some(
          (other) =>
            other.recovered === s.kind && other.at > (s.last ?? s.at) && other.at <= timeout.at,
        ),
    );
    if (!event)
      return unknown('Falta un fallo fechado de esa unidad en la ventana de cinco minutos.');
    const ms = Date.parse(timeout.at) - Date.parse(event.at);
    const seconds = Math.abs(ms) / 1000;
    const order = ms >= 0 ? 'Secuencia compatible' : 'Orden inverso';
    const timing = ms > 0 ? 'es anterior a' : ms === 0 ? 'coincide con' : 'es posterior a';
    return {
      from,
      to,
      state: ms >= 0 ? 'compatible' : 'reversed',
      seconds,
      consumer: timeout.id,
      provider: event.id,
      description:
        prefix +
        order +
        (event.kind === 'timeout' ? '. La espera de ' : '. El fallo de ') +
        event.id +
        ' ' +
        timing +
        ' la primera espera agotada de ' +
        timeout.id +
        ' (' +
        seconds +
        ' s de diferencia). ' +
        (ms >= 0
          ? 'La proximidad temporal no demuestra causalidad.'
          : 'Ese orden no explica el inicio comunicado.'),
    };
  });
}

export function dependencyLines(incident: Incident, reads: readonly Evidence[]) {
  const links = dependencies(incident, reads);
  if (!links.length) return [];
  return [
    '## Dependencias declaradas',
    '',
    'La flecha va del consumidor al servicio del que depende. Se comparan horas UTC de los registros. No se ha verificado la sincronización de los relojes. El estado actual de una unidad no mide el éxito de las peticiones.',
    '',
    ...links.map((l) => '- ' + l.description.replace(/([\\`*_[\]<>#!|])/g, '\\$1')),
    '',
  ];
}

/** Una caída posterior o un timeout observado en el cliente no identifican
 * el origen del incidente. Aplazar conserva las lecturas sin inventar causa. */
export function unsupportedDependency(
  incident: Incident,
  all: readonly Evidence[],
  observed: readonly Evidence[],
) {
  const topology = incident.limits?.topology;
  const target = observed[0]?.target;
  if (!topology?.links.length || !target) return;
  const node = topology.nodes.find((n) => n.target === target);
  if (!node?.unit) return;
  const own = signals(observed, node);
  const issues = dependencies(incident, all);
  const timeout = issues.find((d) => d.from === target && d.consumer);
  const local = own.some(
    (s) =>
      mechanisms.includes(s.kind) &&
      !own.some((t) => t.recovered === s.kind && t.at > (s.last ?? s.at)),
  );
  if (
    timeout &&
    !local &&
    !observed.some(
      (e) => e.facts?.service?.state === 'failed' || e.facts?.signals.some((s) => s.sample),
    )
  )
    return (
      'La espera agotada es un síntoma del consumidor (' +
      timeout.consumer +
      '), no una causa probada. Usa assess con verdict=defer para ese host. Si falta la causa en el otro destino, termina con inconclusive, sin propuesta.'
    );
  const reversed = issues.find((d) => d.to === target && d.state === 'reversed');
  if (reversed && !issues.some((d) => d.to === target && d.state === 'compatible'))
    return (
      reversed.description +
      ' Registra el fallo posterior con verdict=defer respecto al inicio. Si no hay otra causa, usa inconclusive.'
    );
}
