import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { StratumConfig } from '../config/schema.js';
import type { Incident, IncidentEntry, Evidence } from '../agent/incident.js';
import { redactText } from '../security/redact-output.js';
import {
  memoryLines,
  describeOption,
  eligible,
  comparisonReadings,
  type IncidentMemory,
} from './incident-learning.js';
import { findings, highlights, historyFooter } from './incident-metrics.js';
import { caveats } from '../agent/incident-facts.js';
import { reviewLines } from '../agent/incident-review.js';
import { dependencies } from '../agent/incident-dependencies.js';
import { recoveryChecks } from '../agent/incident-remediation.js';
import { signalNames } from '../agent/incident-signals.js';
import { distinguishable, inquiryLines } from './incident-comparison.js';
import { conditionName } from '../agent/incident-context.js';
import { causeFooter } from './incident-knowledge.js';
import { healthFooter } from './incident-health.js';
import { workloadNames } from '../agent/diagnosis-scope.js';

const labels: Record<IncidentEntry['action'], string> = {
  symptom: 'Síntoma',
  hypothesis: 'Hipótesis',
  observe: 'Observación',
  confirm: 'Confirmada',
  refute: 'Descartada',
  defer: 'Sin verificar',
  remediation: 'Remediación propuesta',
  close: 'Conclusión',
  inconclusive: 'Sin conclusión',
};

export function incidentPath(id: string): string {
  if (!/^inc_\d{8}_[a-f0-9]{16}$/.test(id)) throw new Error('Invalid incident id.');
  return `.stratum/incidents/${id}.md`;
}

// El informe se puede abrir en un visor Markdown. Un mensaje de log no debe
// convertirse en una imagen externa, un enlace activo o un título del informe.
function prose(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/([\\`*_[\]<>#!|])/g, '\\$1');
}
function memoryDecision(memory: IncidentMemory, reads: ReadonlyMap<string, Evidence>) {
  const match = memory.options.find((o) => o.id === memory.id);
  const readings = comparisonReadings(memory.options, reads);
  // Hacer visible una coincidencia medida aunque el agente se abstenga.
  // Se calcula al presentar el resultado, sin alterar la decisión guardada.
  const possible = memory.options.filter(eligible);
  const shared = match
    ? []
    : possible.flatMap((o) => {
        const current = o.context?.current;
        if (!current || !reads.has(current.evidence) || !distinguishable(o, possible)) return [];
        return [
          '**Contraste de la CLI** · ' +
            current.evidence +
            ' y ' +
            o.id +
            ' comparten la condición «' +
            conditionName[current.value] +
            '». Se desconoce el efecto de esa intervención en el incidente actual.',
        ];
      });
  return [
    ...(readings.length ? ['**Lecturas actuales** · ' + readings.join(' · ')] : []),
    match
      ? '**Antecedente para revisar** · ' + describeOption(match)
      : '**Sin preferencia entre las intervenciones anteriores**',
    '**Valoración del agente** · ' + prose(memory.reason),
    ...shared,
  ].join('\n\n');
}
function literal(text: string): string {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => '    ' + l)
    .join('\n');
}

/** El cierre pedido por el usuario ya contiene la redacción del modelo.
 * Presentarlo directamente evita una segunda explicación sin validar. */
export function postMortemSummary(incident: Incident, config: StratumConfig): string {
  const last = incident.entries.at(-1)!;
  const closed = last.action === 'close';
  const w = incident.limits?.workload;
  const location = [...(incident.targets ?? []), w?.namespace, workloadNames(w).join(', ')]
    .filter(Boolean)
    .join(' / ');
  const reads = new Map(
    incident.entries.flatMap((e) => (e.evidence ? [[e.evidence.id, e.evidence] as const] : [])),
  );
  const measurements = [...reads.values()].flatMap((e) =>
    e.sample ? highlights(e.sample).map((f) => e.id + ' · ' + f.description) : [],
  );
  const limits = new Set([...reads.values()].flatMap(caveats));
  const lines = [
    '**' +
      (closed ? 'Post mortem' : 'Diagnóstico inconcluso') +
      (location ? ' · ' + prose(location) : '') +
      '**',
    prose(last.text),
    ...dependencies(incident, [...reads.values()]).map(
      (d) => '**Dependencia** · ' + prose(d.description) + ' Relojes sin verificar.',
    ),
    ...(incident.related?.length
      ? [
          '**Antecedentes** · ' +
            incident.related
              .map(
                (r) =>
                  r.id + (r.hasResolution ? ' (solución previa declarada por el operador)' : ''),
              )
              .join(', ') +
            '. Requieren verificación en el caso actual.',
        ]
      : []),
    ...(incident.memory ? [memoryDecision(incident.memory, reads)] : []),
    ...[...new Set(measurements)].slice(0, 4).map(prose),
    ...[...limits].map(prose),
    ...(last.impact ? ['**Impacto** · ' + prose(last.impact)] : []),
    ...incident.entries
      .filter((e) => closed && e.action === 'remediation')
      .flatMap((e) => [
        '**Propuesta pendiente** · ' + e.hypothesis + ' · ' + prose(e.text),
        ...(e.rollback && e.verification
          ? [
              '**Criterio de éxito** · ' + prose(e.verification),
              '**Reversión** · ' + prose(e.rollback),
              ...recoveryChecks(incident, e.hypothesis).map(
                (t) => '**Antes de declarar la recuperación** · ' + prose(t),
              ),
            ]
          : []),
      ]),
    ...(last.verification ? ['**Verificación** · ' + prose(last.verification)] : []),
    ...(last.prevention ? ['**Prevención** · ' + prose(last.prevention)] : []),
    'Sin cambios en el destino. Informe local · `' + incidentPath(incident.id) + '`',
  ];
  return redactText(lines.join('\n\n'), config);
}

export function renderIncident(incident: Incident, config: StratumConfig): string {
  const events = incident.entries;
  const last = events.at(-1)!;
  const closed = last.action === 'close';
  const inconclusive = last.action === 'inconclusive';
  const state = closed ? 'Cerrado con evidencia' : inconclusive ? 'Inconcluso' : 'En investigación';
  const postMortem = incident.reportFormat === 2;
  const reads = new Map(
    events.flatMap((e) => (e.evidence ? [[e.evidence.id, e.evidence] as const] : [])),
  );
  const targets = [...new Set([...reads.values()].map((e) => e.target))];
  const workloads = [
    ...new Set([...reads.values()].flatMap((e) => (e.workload ? [e.workload] : []))),
  ];
  const lines = [
    '# Incidente ' + incident.id,
    '',
    `**${state}** · ${events[0]!.at} — ${last.at}`,
    '',
    ...(postMortem
      ? [
          '## Post mortem',
          '',
          'Alcance observado · ' + (targets.map(prose).join(', ') || 'Sin lecturas vinculadas'),
          '',
          ...(workloads.length
            ? ['Contextos observados · ' + workloads.map(prose).join(', '), '']
            : []),
          'Impacto estimado · ' +
            (last.impact
              ? prose(last.impact)
              : 'Sin cuantificar. El síntoma comunicado no determina por sí solo cuántas personas o peticiones se vieron afectadas.'),
          '',
          `Investigación · ${reads.size === 1 ? '1 lectura vinculada' : reads.size + ' lecturas distintas vinculadas'}. Las horas de la cronología indican cuándo se investigó, no la duración del incidente.`,
          '',
        ]
      : []),
    '## Síntoma',
    '',
    prose(events[0]!.text),
    '',
    ...(incident.targets?.length
      ? ['Destinos indicados · ' + incident.targets.map(prose).join(', '), '']
      : []),
    '## Resultado',
    '',
    ...(postMortem && closed
      ? [
          '**Interpretación del agente** · La causa se considera probable. Las referencias acreditan las lecturas. El efecto sobre el conjunto del sistema necesita una verificación independiente.',
          '',
        ]
      : []),
    closed || inconclusive ? prose(last.text) : 'La investigación sigue abierta.',
    '',
  ];
  for (const entry of events.filter(
    (e) => e.action === 'confirm' || e.action === 'refute' || e.action === 'defer',
  )) {
    const hypothesis = events.find(
      (e) => e.action === 'hypothesis' && e.hypothesis === entry.hypothesis,
    );
    const references = events
      .filter((e) => e.hypothesis === entry.hypothesis && e.evidence)
      .map((e) => e.evidence!.id);
    lines.push(
      `- **${entry.action === 'confirm' ? 'Causa probable' : labels[entry.action]} · ${entry.hypothesis}** — ${prose(hypothesis?.text ?? '')}${references.length ? ' (' + references.join(', ') + ')' : ''}${entry.action === 'defer' ? ' — ' + prose(entry.text) : ''}`,
    );
    if (postMortem && entry.action !== 'defer' && entry.text !== hypothesis?.text)
      lines.push('  - Motivo · ' + prose(entry.text));
  }
  if (postMortem) {
    if (incident.analysisVersion) lines.push('', ...reviewLines(incident));
    if (incident.related?.length) {
      lines.push(
        '',
        '## Antecedentes locales',
        '',
        'Coincidencias del mismo ámbito. No prueban la causa del incidente actual.',
        '',
      );
      for (const r of incident.related)
        lines.push(
          '- ' +
            r.evidence +
            ' · ' +
            signalNames[r.kind] +
            ' · [' +
            r.id +
            '](./' +
            r.id +
            '.md) · ' +
            r.at +
            ' · ' +
            r.hypothesis +
            (r.hasResolution
              ? ' · [Solución anterior declarada por el operador](./' +
                r.id +
                '.' +
                r.hypothesis +
                '.resolution.json)'
              : ' · Sin solución registrada'),
        );
    }
    if (incident.inquiry)
      lines.push(
        '',
        '## Comprobaciones en casos comparables',
        '',
        'Los recuentos corresponden a informes anteriores. Las comprobaciones que ayudaron a descartar alternativas siguen disponibles si aparecen indicios nuevos.',
        '',
        ...inquiryLines(incident.inquiry),
      );
    if (incident.memory)
      lines.push(
        '',
        '## Memoria de intervenciones',
        '',
        memoryDecision(incident.memory, reads),
        '',
        'Las series pertenecen a casos anteriores. La categoría se estima a partir de la nota local. El resultado temporal no demuestra causalidad ni autoriza a repetir la intervención. Las referencias E corresponden al incidente actual.',
        '',
        ...memoryLines(incident.memory),
      );
    lines.push('', '## Mediciones y cambios', '');
    let hasSamples = false;
    for (const [id, read] of reads) {
      if (!read.sample) continue;
      hasSamples = true;
      const prior = read.sample.previous;
      lines.push(
        `### ${id} · ${prose(read.target)} · ${prose(read.tool)}`,
        '',
        prior
          ? `Referencia local [${prior.incident}](./${prior.incident}.md) · ${prior.at}`
          : 'Sin medición anterior comparable en el histórico local.',
        '',
      );
      for (const row of findings(read.sample))
        lines.push('- ' + (row.warning ? '**Revisar** · ' : '') + prose(row.description));
      lines.push('');
    }
    if (!hasSamples)
      lines.push('Sin series numéricas comparables. Consulta los extractos de la cronología.', '');
    lines.push(
      '## Actuaciones y seguimiento',
      '',
      '**Cambios ejecutados por el diagnóstico** · Ninguno.',
      '',
    );
    const proposals = events.filter((e) => e.action === 'remediation');
    for (const p of proposals) {
      lines.push(
        `- ${inconclusive ? 'Propuesta retirada al quedar la causa sin verificar' : 'Propuesta pendiente'} · ${p.hypothesis} · ${prose(p.text)}`,
      );
      if (p.verification && p.rollback)
        lines.push(
          '  - Criterio de éxito · ' + prose(p.verification),
          '  - Reversión · ' + prose(p.rollback),
          ...recoveryChecks(incident, p.hypothesis).map(
            (t) => '  - Comprobación adicional · ' + prose(t),
          ),
        );
    }
    if (!proposals.length) lines.push('Sin remediación registrada.');
    const readers = [...new Set([...reads.values()].map((e) => e.tool))].map(prose);
    lines.push(
      '',
      '### Verificación posterior',
      '',
      last.verification
        ? prose(last.verification)
        : readers.length
          ? `Repetir las lecturas de ${readers.join(', ')} en el mismo destino. Comprobar si el síntoma persiste antes de declarar la recuperación.`
          : 'Obtener una lectura verificable del destino afectado y confirmar el síntoma.',
      '',
      '### Prevención',
      '',
      last.prevention ? prose(last.prevention) : 'Pendiente de evaluación.',
      '',
      '## Limitaciones',
      '',
    );
    if (incident.failedReads?.length) {
      lines.push(
        'Consultas fallidas registradas por la CLI. No aportan evidencia sobre la causa.',
        '',
      );
      const labels = {
        permission: 'acceso denegado',
        timeout: 'tiempo agotado',
        unavailable: 'lectura no disponible',
      };
      for (const row of incident.failedReads)
        lines.push(
          `- ${row.at} · ${prose(row.tool)} · ${prose(row.target)} · ${labels[row.reason]}`,
        );
      lines.push('');
    }
    const pending = events.filter(
      (e) =>
        e.action === 'hypothesis' &&
        !events.some(
          (v) => v.hypothesis === e.hypothesis && (v.action === 'confirm' || v.action === 'refute'),
        ),
    );
    for (const h of pending) lines.push(`- ${h.hypothesis} sin comprobar · ${prose(h.text)}`);
    for (const note of new Set([...reads.values()].flatMap(caveats))) lines.push('- ' + note);
    lines.push(
      '',
      'Los umbrales orientan la revisión. Una diferencia entre dos muestras no establece por sí sola una causa ni una tendencia sostenida.',
      '',
    );
  }
  lines.push('', '## Cronología de la investigación', '');
  for (const [index, entry] of events.entries()) {
    if (!index) continue;
    const evidence = entry.evidence;
    if (incident.analysisVersion) {
      const ref = evidence ? ' · [' + evidence.id + '](#' + evidence.id.toLowerCase() + ')' : '';
      lines.push(
        '- ' +
          entry.at +
          ' · **' +
          labels[entry.action] +
          (entry.hypothesis ? ' · ' + entry.hypothesis : '') +
          '**' +
          ref +
          (entry.check ? ' · `' + entry.check + '`' : '') +
          ' — ' +
          prose(entry.text),
      );
      continue;
    }
    const ids = [entry.hypothesis, evidence?.id].filter(Boolean).join(' · ');
    lines.push(`### ${index}. ${labels[entry.action]}${ids ? ' · ' + ids : ''}`, '', entry.at, '');
    if (entry.check) lines.push('Comprobación prevista · `' + entry.check + '`', '');
    if (evidence) {
      lines.push(
        `**${prose(evidence.tool)}** en **${prose(evidence.target)}** · ${evidence.at}${evidence.agent ? ' · ' + prose(evidence.agent) : ''}`,
        '',
        'Consulta',
        '',
        literal(evidence.request),
        '',
        'Salida observada (extracto)',
        '',
        literal(evidence.excerpt),
        '',
        '**Interpretación**',
        '',
      );
    }
    lines.push(prose(entry.text), '');
  }
  // Varias hipótesis pueden citar la misma E. El anexo contiene un único
  // extracto por lectura, incluso cuando se contrastan mecanismos distintos.
  if (incident.analysisVersion) {
    lines.push('');
    if (reads.size) lines.push('## Evidencias originales', '');
    for (const [id, evidence] of reads) {
      lines.push(
        '### ' + id,
        '',
        '`' +
          evidence.tool +
          '` · ' +
          prose(evidence.target) +
          ' · ' +
          evidence.at +
          (evidence.agent ? ' · ' + prose(evidence.agent) : ''),
        '',
        'Consulta',
        '',
        literal(evidence.request),
        '',
        'Salida observada (extracto)',
        '',
        literal(evidence.excerpt),
        '',
      );
    }
  }
  lines.push(
    '## Alcance',
    '',
    'Las lecturas son instantáneas y sus salidas se muestran como extractos. Las propuestas de remediación no se han ejecutado.',
    '',
  );
  if (postMortem && (closed || inconclusive)) {
    const health = healthFooter(incident);
    if (health)
      lines.push(
        '## Comprobación tras la intervención',
        '',
        health.startsWith('<!-- stratum-health-v2 ')
          ? 'Se puede verificar el estado desde el mismo destino. Usa `stratum incidents verify ' +
              incident.id +
              ' --help` para elegir el recurso y `stratum incidents report ' +
              incident.id +
              '` para consultar las intervenciones y recaídas. La recuperación queda pendiente de medición.'
          : 'Docker registró una sonda fallida con el contenedor en ejecución. La recuperación queda pendiente de medición. Con el mismo contexto local, usa `stratum incidents verify ' +
              incident.id +
              ' --container <nombre> --context <contexto>`. Cada comprobación se guarda por separado.',
        '',
        health,
      );
    const index = causeFooter(incident);
    if (index) lines.push(index);
    const footer = historyFooter(incident);
    if (footer) lines.push(footer, '');
    else if (index) lines.push('');
  }
  return redactText(lines.join('\n'), config);
}

function checkDirectory(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('Unsafe incident directory. Links are not permitted.');
}

/** No se usa una ruta que proponga el modelo. El temporal exclusivo serializa los
 * escritores y evita seguir enlaces. Una sesión bifurcada no pisa ediciones posteriores. */
export function saveIncident(
  cwd: string,
  next: Incident,
  previous: Incident | undefined,
  config: StratumConfig,
): void {
  const root = realpathSync(cwd);
  const path = join(root, incidentPath(next.id));
  const tmp = path + '.tmp';
  checkDirectory(join(root, '.stratum'));
  checkDirectory(join(root, '.stratum', 'incidents'));
  const content = renderIncident(next, config);
  let exclusive = false;
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    exclusive = true;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (
      stat &&
      (!previous ||
        previous.id !== next.id ||
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size > 512 * 1024 ||
        readFileSync(path, 'utf8') !== renderIncident(previous, config))
    ) {
      throw new Error('The local incident report was changed or linked. Refusing to overwrite it.');
    }
    renameSync(tmp, path);
    exclusive = false;
  } finally {
    if (exclusive)
      try {
        unlinkSync(tmp);
      } catch {
        /* conservar el error original */
      }
  }
}
