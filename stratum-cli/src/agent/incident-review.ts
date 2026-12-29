import type { Evidence, Incident } from './incident.js';
import { workloadNames } from './diagnosis-scope.js';
import { formatSignal, signalNames, timeline, type SignalKind } from './incident-signals.js';

export function linkedReads(incident: Incident) {
  return [
    ...new Map(
      incident.entries.flatMap((e) => (e.evidence ? [[e.evidence.id, e.evidence] as const] : [])),
    ).values(),
  ];
}

interface Pair {
  kind: SignalKind;
  sample: Evidence;
  event: Evidence;
  vocabulary: RegExp;
}

// Pedir contraste solo para señales de naturaleza distinta y cercanas en
// el tiempo. Una alarma aislada no obliga a convertirla en causa.
function correlations(reads: Evidence[]): Pair[] {
  const hints: Pair[] = [];
  const differential: [SignalKind, SignalKind, RegExp][] = [
    ['ram', 'oom', /\b(?:OOM\w*|RAM|memoria|memory)\b/i],
    ['inodes', 'enospc', /\binod\w*\b/i],
    ['disk', 'enospc', /\b(?:bytes?|disco|espacio|disk|volume|space)\b/i],
    ['vram', 'gpuMemory', /\b(?:GPU|VRAM|CUDA|HIP)\b/i],
  ];
  for (const [metric, event, vocabulary] of differential) {
    for (const sample of reads) {
      if (
        !sample.facts ||
        sample.tool !== 'sys_inspect' ||
        !sample.facts.signals.some((s) => s.kind === metric)
      )
        continue;
      const match = reads.find(
        (r) =>
          r.tool === 'log_query' &&
          r.target === sample.target &&
          r.facts?.host === sample.facts?.host &&
          r.facts?.signals.some(
            (s) =>
              s.kind === event &&
              Math.abs(Date.parse(s.last ?? s.at) - Date.parse(sample.at)) <= 300000,
          ),
      );
      if (!match) continue;
      // Una misma aparición de ENOSPC no separa por sí sola bytes e inodos.
      if (
        hints.some(
          (h) =>
            h.kind === event &&
            h.sample.target === sample.target &&
            h.sample.facts?.host === sample.facts?.host,
        )
      )
        continue;
      hints.push({ sample, kind: event, event: match, vocabulary });
    }
  }
  return hints;
}

function citesUnknownHypothesis(incident: Incident, text: string) {
  const known = new Set(
    incident.entries.filter((e) => e.action === 'hypothesis').map((e) => e.hypothesis),
  );
  return [...text.matchAll(/\bH[1-9]\d{0,8}\b/g)].map((m) => m[0]).find((id) => !known.has(id));
}

// Dos mecanismos observados pueden compartir un origen. Solo se rechazan
// afirmaciones explícitas, no una duda sobre la relación ni lecturas separadas.
function claimsRelationship(text: string) {
  const assertion =
    /\b(?:(?:fallos|causas|incidentes|eventos|problemas|mecanismos)(?: de \p{L}+| raíz)?(?: (?:son|fueron|confirmad[oa]s|probables|entre sí|totalmente|e|y)){0,4} independientes|independent (?:failures|causes|incidents|events|problems|mechanisms)|(?:el )?(?:uno|primero|primer fallo) (?:causó|provocó|desencadenó) (?:al? |el )?(?:otro|segundo)|one (?:failure )?(?:caused|triggered) the other)\b/iu;
  return text.split(/[.!?\n;]/).some((sentence) => {
    const match = assertion.exec(sentence.replace(/\s+/g, ' '));
    if (!match) return false;
    return !/\b(?:no|sin|si|ni|desconoc\w*|inciert\w*|podr[ií]an|not|whether|unknown|may|might|could|uncertain)\b/i.test(
      match.input.slice(0, match.index),
    );
  });
}

// Una alerta por agotamiento compara capacidad disponible a la baja y uso
// al alza. No imponer un umbral ni confundirla con un aviso de recuperación.
function invertedAlert(text: string) {
  const clauses = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[.;\n]/);
  const free =
    /\b(?:(?:ram|memoria|espacio|inodos?) (?:libres?|disponibles?)|(?:free|available) (?:ram|memory|disk space|inodes?))\b/;
  const high =
    /(?:\b(?:supera(?:r|n)?|por encima del?|mayor (?:que|a)|mas de|sube (?:a|de)|exceeds?|above|over|more than)\b|>=?)\s*(?:(?:el|del|un|the)\s+)?\d/;
  return clauses.some((part) => {
    if (!/\b(?:alert\w*|avis\w*|alarm\w*|notific\w*|warn\w*)\b/.test(part)) return false;
    if (/\b(?:recuper\w*|recover\w*|normaliz\w*|resuel\w*|resolved|clear|no|not)\b/.test(part))
      return false;
    return part.split(/,|\b(?:y|and|o|or)\b/).some((term) => free.test(term) && high.test(term));
  });
}

// Una lectura puede aportar varios valores y ser citada en varias hipótesis.
// Ninguna de las dos cosas constituye un segundo muestreo.
function excessMeasurements(reads: Evidence[], claim: string): string | undefined {
  const numerals = [
    'cero',
    'una',
    'dos',
    'tres',
    'cuatro',
    'cinco',
    'seis',
    'siete',
    'ocho',
    'nueve',
    'diez',
  ];
  const count =
    /\b(\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:lecturas|mediciones|muestras)(?:\s+distintas)?\s+de\s+(?:la\s+)?(inodos|ram|memoria(?:\s+ram)?|cpu|vram|espacio (?:libre|en disco))\b/gi;
  for (const match of claim.matchAll(count)) {
    const metric = match[2]!.toLowerCase();
    const n = Number(match[1]) || numerals.indexOf(match[1]!.toLowerCase());
    const key =
      metric === 'inodos'
        ? 'freeInodesPct'
        : metric === 'cpu'
          ? 'cpuPct'
          : metric === 'vram'
            ? 'vramPct'
            : metric.startsWith('espacio')
              ? 'freeDiskPct'
              : 'freeMemoryPct';
    const ids = new Set<string>();
    for (const e of reads) {
      if (e.sample?.values.some(([k]) => k === key)) ids.add(e.id);
      if (e.sample?.previous?.values.some(([k]) => k === key)) ids.add(e.sample.previous.incident);
    }
    if (ids.size && n > ids.size)
      return (
        (ids.size === 1
          ? 'Solo consta una medición de '
          : 'Solo constan ' + ids.size + ' mediciones distintas de ') +
        metric +
        '. Usa los valores y sus referencias, sin contar dos veces la misma lectura.'
      );
  }
}

/** La revisión es reproducible sin otra petición al proveedor. Las
 * comprobaciones de cobertura no califican la verdad del texto libre. */
export function reviewIncident(incident: Incident, available: readonly Evidence[] = []) {
  const entries = incident.entries;
  const last = entries.at(-1)!;
  const linked = linkedReads(incident);
  const reads = [...new Map([...available, ...linked].map((e) => [e.id, e])).values()];
  const proposals = new Map(
    entries.filter((e) => e.action === 'hypothesis').map((e) => [e.hypothesis, e]),
  );
  const verdicts = entries
    .filter((e) => e.action === 'confirm' || e.action === 'refute' || e.action === 'defer')
    .map((e) => ({
      id: e.hypothesis!,
      verdict: e.action,
      claim: proposals.get(e.hypothesis)!.text,
      reason: e.text,
      check: proposals.get(e.hypothesis)!.check,
      evidence: entries.flatMap((o) =>
        o.evidence && o.hypothesis === e.hypothesis ? [o.evidence] : [],
      ),
    }));
  const confirmed = verdicts.filter((v) => v.verdict === 'confirm');
  const alternatives = verdicts.filter((v) => v.verdict !== 'confirm');
  const pending = entries
    .filter((e) => e.action === 'hypothesis' && !verdicts.some((v) => v.id === e.hypothesis))
    .map((e) => e.hypothesis!);
  const gaps: string[] = [];
  const notes: string[] = [];
  if (incident.failedReads?.length)
    notes.push('Hay lecturas fallidas. Su ausencia no sirve para descartar una explicación.');
  if (reads.some((e) => e.facts?.invalidTime))
    notes.push('Se han omitido horas sin zona, inválidas o adelantadas respecto del muestreo.');
  if (reads.some((e) => e.facts?.omitted))
    notes.push('La cronología es parcial. Se alcanzó el límite de señales o de grupos de log.');
  const recoveries = reads
    .filter((r) => r.facts?.signals.some((s) => s.kind === 'recovery'))
    .map((r) => r.id);
  if (recoveries.length)
    notes.push(
      'Hay un aviso de recuperación en ' +
        recoveries.join(', ') +
        '. Contrasta su hora y procedencia antes de atribuirle un fallo persistente.',
    );
  const grouped = correlations(reads);
  const pairs = grouped.map((p) => ({
    signal: signalNames[p.kind],
    sample: p.sample.id,
    event: p.event.id,
  }));
  const multi = workloadNames(incident.limits?.workload);
  if (multi.length > 1) {
    for (const resource of multi) {
      const ids = reads.filter((r) => r.facts?.resource === resource).map((r) => r.id);
      const addressed = verdicts.some((v) =>
        v.evidence.some((r) => r.facts?.resource === resource),
      );
      if (!addressed)
        gaps.push(
          `Falta contrastar ${resource}${ids.length ? ' con ' + ids.join(', ') : ' con una lectura propia'}. Usa una hipótesis separada. Si no hay datos, termina como inconcluso.`,
        );
    }
  }
  // Las lecturas de sistema y logs se pueden reutilizar entre hipótesis.
  // Una misma hipótesis no cubre dos mecanismos distintos.
  if (grouped.length >= 2) {
    const used = new Set<string>();
    // Un segundo muestreo puede aportar otro par válido. Comprobar la
    // ventana de las referencias citadas, sin exigir siempre las primeras E.
    // Aplazar el estado de un servicio inaccesible deja por contrastar un
    // fallo que sí consta en los logs y en las mediciones de ese equipo.
    const cited = verdicts
      .filter((h) => h.evidence.some((r) => r.tool === h.check))
      .map((h) => ({ ...h, pairs: correlations(h.evidence) }));
    for (const pair of grouped) {
      const match = cited.find(
        (h) =>
          !used.has(h.id) &&
          h.pairs.some(
            (p) =>
              p.kind === pair.kind &&
              p.sample.target === pair.sample.target &&
              p.sample.facts?.host === pair.sample.facts?.host &&
              (p.vocabulary.test(h.claim) ||
                // La hipótesis puede nombrar el error y explicar en el
                // veredicto si se agotaron los bytes o los inodos.
                (p.kind === 'enospc' &&
                  /\b(?:ENOSPC|no space left on device)\b/i.test(h.claim) &&
                  p.vocabulary.test(h.reason))),
          ),
      );
      if (match) used.add(match.id);
      else
        gaps.push(
          `Contrasta por separado «${signalNames[pair.kind]}» con ${pair.sample.id} y ${pair.event.id}. Usa assess con check=log_query para el fallo observado, sin asignar un identificador H. Si faltan datos, vincula las lecturas y aplaza el veredicto.`,
        );
    }
  }
  if (pairs.length)
    notes.push(
      'La proximidad temporal con la medición orienta el contraste. No demuestra qué fallo desencadenó otro.',
    );
  const closing = last.action === 'close' || last.action === 'inconclusive';
  const invalid: string[] = [];
  if (closing) {
    if (last.prevention && invertedAlert(last.prevention))
      invalid.push(
        'Alerta por agotamiento cuando BAJE la capacidad libre o SUBA el uso. Una alerta de recuperación necesita indicarse como tal. Evita inventar un umbral.',
      );
    const overcount = excessMeasurements(linked, [last.text, last.impact].join('\n'));
    if (overcount) invalid.push(overcount);
    if (
      (grouped.length > 1 || multi.length > 1) &&
      claimsRelationship([last.text, last.impact].join('\n'))
    )
      invalid.push(
        'Describe los fallos por separado. Estas lecturas no prueban que sean independientes ni que uno haya causado el otro. Deja su relación sin verificar.',
      );
    const text = [last.text, last.impact, last.prevention, last.verification]
      .filter(Boolean)
      .join('\n');
    const unknown = citesUnknownHypothesis(incident, text);
    if (unknown)
      invalid.push(
        unknown + ' no existe en el registro. Cita solo identificadores de esta investigación.',
      );
    if (
      /\b(?:(?:he|hemos|we have|I have)\s+(?:reiniciado|corregido|reparado|modificado|solucionado|eliminado|aplicado|fixed|restarted|deleted|repaired|applied)|reinicié|corregí|reparé|modifiqué|apliqué|reiniciamos|corregimos|reparamos|aplicamos)(?!\p{L})/iu.test(
        text.replace(
          /\b(?:no|nunca)\s+(?:he|hemos|reinicié|corregí|reparé|modifiqué|apliqué|reiniciamos|corregimos|reparamos|aplicamos)(?!\p{L})/giu,
          '',
        ),
      )
    )
      invalid.push('Solo se hicieron lecturas. Elimina las afirmaciones de haber intervenido.');
    if (last.action === 'close' && incident.limits?.postMortem && confirmed.length > 1) {
      for (const h of confirmed) {
        const ids: string[] = last.text.match(/\b[HE][1-9]\d*\b/g) ?? [];
        if (!ids.includes(h.id) && !h.evidence.some((r) => ids.includes(r.id)))
          invalid.push('Falta ' + h.id + ' en la conclusión. Resume cada causa con su H o sus E.');
      }
    }
  }
  return {
    confirmed: confirmed.map((h) => h.id),
    alternatives: alternatives.map((h) => h.id),
    pending,
    linked: linked.length,
    recoveries,
    pairs,
    gaps,
    invalid,
    notes,
    events: timeline(reads).map(formatSignal),
  };
}

export function reviewLines(incident: Incident) {
  const report = reviewIncident(incident);
  const lines = [
    '## Revisión automática',
    '',
    'Causas probables · ' + (report.confirmed.join(', ') || 'ninguna'),
    '',
    'Alternativas descartadas o aplazadas · ' + (report.alternatives.join(', ') || 'ninguna'),
    '',
    'Hipótesis pendientes · ' + (report.pending.join(', ') || 'ninguna'),
    '',
    'La CLI comprueba referencias, cobertura y límites de las lecturas. La interpretación causal corresponde al agente.',
    '',
    ...[...report.invalid, ...report.gaps, ...report.notes].map((t) => '- ' + t),
    ...report.pairs.map(
      (p) =>
        '- Señales a contrastar · ' + p.signal + ' · muestra ' + p.sample + ' y evento ' + p.event,
    ),
    '',
    '## Cronología de señales',
    '',
  ];
  if (!report.events.length)
    lines.push('Sin señales fechadas vinculadas. No se conoce el inicio del incidente.');
  else
    lines.push(
      'Tiempos UTC. Los intervalos comparan primeras apariciones sucesivas del mismo destino y recurso. Una medición describe el momento de la consulta. Los relojes del destino y de la CLI pueden diferir.',
      '',
      ...report.events.map((line) => '- ' + line.replace(/([\\`*_[\]<>#!|])/g, '\\$1')),
    );
  return lines;
}
