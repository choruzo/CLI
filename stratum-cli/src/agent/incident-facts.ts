import type { Evidence } from './incident.js';

// Nunca se inserta texto de logs en el sistema. Las advertencias derivadas
// de las lecturas pertenecen a un vocabulario fijo y no otorgan permisos.
export function caveats(e: Evidence): string[] {
  const hints: string[] = [];
  if (
    e.tool === 'log_query' &&
    /\b(?:Out of memory|oom[-_ ]kill(?:er)?)\b.{0,160}\bkill(?:ed)? process\b/i.test(e.excerpt)
  )
    hints.push(
      'El proceso elegido por el OOM killer es una víctima. Esa línea y una lectura puntual de RSS no identifican al consumidor que agotó la memoria ni prueban una fuga.',
    );
  if (e.tool === 'k8s_inspect' && /"(?:lastReason|reason)":"OOMKilled"/.test(e.excerpt))
    hints.push(
      'El contador indica el total de reinicios. OOMKilled solo identifica la última terminación por falta de memoria. Queda por distinguir entre el límite del contenedor y la presión del nodo.',
    );
  if (e.tool === 'container_inspect' && /"oomKilled":true/.test(e.excerpt))
    hints.push(
      'El motor registró una terminación por falta de memoria. Para atribuirla a un límite o a un proceso concreto se necesitan datos de consumo y límites.',
    );
  if (e.tool === 'container_inspect' && /"oomKilled":false/.test(e.excerpt))
    hints.push(
      'El motor no registró una terminación por falta de memoria en ese intento. El estado del contenedor no mide la disponibilidad de RAM, disco o inodos del host.',
    );
  if (e.sample?.values.some(([key]) => key === 'vramPct'))
    hints.push(
      'La VRAM se mide por GPU. El RSS de un proceso mide RAM del sistema y no permite atribuirle ni descartar su uso de VRAM.',
    );
  if (e.sample?.previous)
    hints.push(
      'Los tiempos corresponden al muestreo. Dos lecturas no permiten fechar el inicio del problema ni determinar si el cambio fue gradual. Las diferencias entre porcentajes se expresan en puntos porcentuales (pp).',
    );
  return hints;
}

export function onlyContext(e: Evidence): boolean {
  if (e.tool === 'sys_inspect' && /"sections":\["platform"(?:,"platform")*\]/.test(e.request))
    return true;
  return (
    (e.tool === 'k8s_inspect' || e.tool === 'container_inspect') &&
    /"operation":"context"/.test(e.excerpt)
  );
}

export function failedReadReason(error: string) {
  if (
    /permission denied|access (?:is )?denied|forbidden|acceso denegado|insufficient privileges/i.test(
      error,
    )
  )
    return 'permission';
  return /timeout|timed out/i.test(error) ? 'timeout' : 'unavailable';
}

/** La comprobación posterior debe poder hacerse con las mismas lecturas.
 * Observar una escritura de la aplicación es distinto de hacerla como prueba. */
export function activeVerification(value: string) {
  const text = value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return (
    /(?:^|[.;:,\n]\s*|\b(?:y|and|despues de|tras|probar a|intentar|para ello)\s+)(?:reinici(?:ar|a)|relanz(?:ar|a)|det(?:ener|en)|elimin(?:ar|a)|borr(?:ar|a)|reboot|restart|delete|relaunch|touch|crea(?:r)?|escrib(?:ir|e)|modifica(?:r)?|create|write|trigger)\b/.test(
      text,
    ) ||
    /\b(?:prueba de escritura|write test|test write|(?:crear|escribir|create|write) (?:un |una |a )?(?:fichero|archivo|file|test file) (?:de prueba|temporal|para verificar|to test))\b/.test(
      text,
    )
  );
}

const hostCapacity =
  /\b(?:(?:falta|agotamiento|problemas?|escasez) de recursos|(?:recursos|memoria(?: RAM)?|RAM|CPU|disco|inodos?) (?:del|en el) (?:host|sistema|servidor)|(?:host|system|server) (?:resources?|memory|RAM|CPU|disk|inodes?)|resource (?:shortage|exhaustion))\b/i;
const missingHostData =
  'Container state and logs cannot rule out host resource pressure. Limit the alternative to an OOM kill of this container if inspect reports oomKilled=false. Leave host capacity unverified.';

function containerOnly(reads: Evidence[]): boolean {
  return reads.length > 0 && reads.every((e) => e.tool === 'container_inspect');
}

// Comparar solo un error inequívoco y la salida del mismo contenedor.
// Las fechas en la cronología se normalizan a milisegundos. Para datos
// agrupados, incompletos o de más de una ejecución no hay un intervalo único.
function exitTimingConflict(reads: Evidence[], text: string) {
  const stated =
    /\b(\d+(?:[.,]\d+)?)\s*(?:ms|milisegundos?|milliseconds?)\s+(?:antes (?:de la |del )?(?:terminaci[oó]n|salida|fin del proceso)|before (?:the )?(?:exit|termination))\b/gi;
  if (!containerOnly(reads) || !/milisegundo|millisecond|\d\s*ms\b/i.test(text)) return false;
  const origin = reads[0]?.facts?.origin;
  if (
    !origin ||
    reads.some((e) => e.facts?.origin !== origin || e.facts.omitted || e.facts.invalidTime)
  )
    return false;
  const signals = reads.flatMap((e) => e.facts!.signals);
  const ends = signals.filter((s) => s.kind === 'exit');
  const errors = signals.filter((s) =>
    ['failure', 'enospc', 'readOnly', 'missing', 'permission', 'gpuMemory'].includes(s.kind),
  );
  if (ends.length !== 1 || errors.length !== 1 || errors[0]!.last || errors[0]!.count) return false;
  const ms = Date.parse(ends[0]!.at) - Date.parse(errors[0]!.at);
  if (ms < 0) return false;
  return [...text.matchAll(stated)].some((m) => Math.abs(Number(m[1]!.replace(',', '.')) - ms) > 1);
}

function rulesOutHostCapacity(text: string): boolean {
  return text
    .split(/[.!?;,\n]+/)
    .some(
      (part) =>
        hostCapacity.test(part) &&
        /\b(?:descart\w*|refut\w*|exclu\w*|rule[ds]? out)\b/i.test(part) &&
        !/\b(?:no|sin|cannot|not|unverified|unknown)\b/i.test(part),
    );
}

/** Comparar solo nombres literales con un describe completo. Un contenedor
 * puede compartir legítimamente el nombre del pod. */
export function podNameConflict(reads: Evidence[], text: string) {
  for (const match of text.matchAll(
    /\b(?:contenedor|container)\s+(?:(?:llamado|named|con nombre)\s+)?[«“"'\x60]?([a-z0-9][a-z0-9.-]*)/gi,
  )) {
    const name = match[1]!.replace(/\.+$/, '');
    const exact = reads.filter(
      (r) => r.tool === 'k8s_inspect' && r.facts?.resource === name && r.health?.kind === 'pod',
    );
    if (exact.length && exact.every((e) => e.facts?.podNameDistinct))
      return (
        'El identificador citado pertenece al pod. Usa «pod» o indica el nombre del contenedor que aparece en ' +
        exact[0]!.id +
        '.'
      );
  }
}

/** Desconocer una medida deja abierta la posibilidad. No la contradice. */
export function unsupportedRefutation(
  reads: Evidence[],
  reason: string,
  hypothesis?: string,
): string | undefined {
  // «Descartada: X no fue la causa» invierte el sentido de la conclusión.
  // No cambiar el veredicto ni reformular una afirmación del modelo en silencio.
  if (
    hypothesis &&
    /\b(?:no (?:es|fue|ser[ií]a) (?:la causa|el origen|causad[oa] por|provocad[oa] por)|no (?:explica|caus[oó]|provoc[oó]) (?:el|la|los|las)|(?:is|was) not (?:the cause|caused by)|did not (?:cause|explain) the)\b/i.test(
      hypothesis,
    )
  )
    return 'Evita una doble negación. Formula la causa en afirmativo y usa refute con el dato que la contradice. Si no basta, usa defer. No inviertas el veredicto automáticamente.';
  if (
    reads.length &&
    reads.every((e) => e.tool === 'k8s_inspect') &&
    /\b(?:l[ií]mites? de (?:los )?(?:recursos|memoria|CPU)|presi[oó]n (?:de |sobre (?:la )?)?(?:memoria|recursos)|(?:memory|resource|CPU) (?:pressure|limits?))\b/i.test(
      hypothesis ?? '',
    ) &&
    !/\b(?:OOM\w*|reinici\w+|terminaci[oó]n|terminado|restart\w*|kill\w*)\b/i.test(hypothesis ?? '')
  )
    return 'Un pod sin terminaciones puede sufrir presión de recursos. La configuración de límites no mide el consumo. Usa defer si falta una medición independiente.';
  if (containerOnly(reads) && (hostCapacity.test(hypothesis ?? '') || rulesOutHostCapacity(reason)))
    return missingHostData;
  if (
    /\b(?:no (?:se puede|se pudo|es posible|permiten?|permite la evidencia) (?:descartar|refutar|atribuir|determinar|distinguir|establecer|confirmar)|(?:cannot|can['’]t|unable to) (?:rule out|exclude|refute|determine|confirm|attribute)|(?:datos|evidencia|mediciones) insuficientes? para (?:descartar|refutar|confirmar))\b/i.test(
      reason,
    )
  )
    return 'Inconclusive evidence cannot rule out a hypothesis. A refutation must identify a contradictory fact.';
  if (
    reads.some((e) => e.sample?.values.some(([key]) => key === 'vramPct')) &&
    /\bRSS\b/i.test(reason) &&
    /\b(?:VRAM|GPU)\b/i.test(reason)
  )
    return 'Process RSS is system RAM. Use a per-process GPU reading to rule out VRAM usage.';
}

/** Rechazar un cero explícito solo si todas las mediciones de ese recurso
 * tienen margen. Un dato ausente o varios volúmenes con cifras dispares no
 * permiten determinar a qué observación se refiere la afirmación. */
function contradictsCapacity(reads: Evidence[], text: string): string | undefined {
  const zero =
    /(?<![\d.,])\b(?:0|cero|zero)\s+(?:(bytes?|inodos?|inodes?)\s+(?:libres?|disponibles?|free|available)|(?:free|available)\s+(bytes?|inodes?))\b/gi;
  for (const match of text.matchAll(zero)) {
    if (
      /(?:[<>]|m[aá]s de|mayor que|more than|not|no|superior a)\s*$/i.test(
        text.slice(0, match.index),
      )
    )
      continue;
    const bytes = /^byte/i.test((match[1] ?? match[2])!);
    const key = bytes ? 'freeDiskPct' : 'freeInodesPct';
    const measurements = reads
      .flatMap((e) => [...(e.sample?.values ?? []), ...(e.sample?.previous?.values ?? [])])
      .filter(([k]) => k === key);
    if (measurements.length && measurements.every(([, , n]) => n > 0))
      return (
        'All linked readings show nonzero free ' +
        (bytes ? 'bytes' : 'inodes') +
        '. Keep free disk space and free inodes separate. Correct the summary and impact using the measured units.'
      );
  }
}

export function lastPodOom(e: Evidence): boolean {
  return e.tool === 'k8s_inspect' && /"lastReason":"OOMKilled"/.test(e.excerpt);
}

/** El estado de un pod y el motivo de su última terminación no miden el uso
 * del nodo ni de su cgroup. Tampoco permiten descartar uno de los dos. */
export function unverifiedMemorySource(reads: Evidence[], claim: string): string | undefined {
  if (!reads.some(lastPodOom) || reads.some((e) => e.tool !== 'k8s_inspect')) return;
  for (const part of claim.split(/[.!?;\n]+/)) {
    const text = part.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (
      !/\b(?:cgroups?|presion (?:de memoria )?(?:del|en el) nodo|node (?:memory )?pressure|limite (?:de memoria )?del (?:contenedor|pod)|(?:container|pod) memory limit)\b/.test(
        text,
      )
    )
      continue;
    if (
      /\b(?:no se|no (?:medido|verificado|demuestra|prueba|permite|establece|confirma)|sin (?:medir|verificar|datos|evidencia|distinguir|poder|confirmar)|desconocid\w*|inciert\w*|pendiente|falta (?:determinar|medir|distinguir)|unknown|unverified|cannot determine|not (?:known|measured|verified))\b/.test(
        text,
      )
    )
      continue;
    return 'Pod status shows the last OOM termination. Both the cgroup and node pressure remain unverified. Use defer for this attribution or assess only the observed memory failure.';
  }
}

/** Vetos de afirmaciones incompatibles con lo medido. No son un clasificador
 * de causas. Ante la duda, pedir una interpretación delimitada al dato. */
export function unsupportedInference(reads: Evidence[], text: string): string | undefined {
  const capacity = contradictsCapacity(reads, text);
  if (capacity) return capacity;
  const log = reads.some((e) => e.tool === 'log_query' && caveats(e).length > 0);
  const killed = reads.some(lastPodOom);
  const repeatedOomEvent = reads.some(
    (e) =>
      e.tool === 'k8s_inspect' &&
      /"operation":"events"/.test(e.excerpt) &&
      /"reason":"OOMKilled","count":(?:[2-9]|\d{2,})\b/.test(e.excerpt),
  );
  const singlePod =
    reads.some((e) => e.tool === 'k8s_inspect' && /"operation":"describe"/.test(e.excerpt)) &&
    reads.every(
      (e) => e.tool === 'k8s_inspect' && !/"operation":"(?:deployments|services)"/.test(e.excerpt),
    );
  if (containerOnly(reads) && rulesOutHostCapacity(text)) return missingHostData;
  if (exitTimingConflict(reads, text))
    return 'The stated interval between the log error and container exit disagrees with the timestamps. Omit the estimate. The CLI computes the timeline from the readings.';
  if (!log && !killed && !singlePod) return;
  for (const sentence of text.split(/[.!?\n]+/)) {
    const clause = sentence.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (
      /\b(?:no (?:se|hay|puede|permite|demuestra|prueba|implica|confirma|determina)|sin (?:medir|prueba|evidencia|verificar|determinar|confirmar)|desconocid\w*|inciert\w*|no evidence|unknown|not (?:established|confirmed|known|measured))\b/.test(
        clause,
      )
    )
      continue;
    if (
      singlePod &&
      /\b(?:depende de|tiene|cuenta con|es|hay|uses|is|has|depends on) (?:este |esta |el |la |un |una |the |a |this )?(?:unic[oa]|sol[oa]|only|single) (?:pod|replica)\b/.test(
        clause,
      )
    )
      return 'Observing a named pod cannot establish how many replicas serve traffic. Describe its condition and leave service-wide impact unverified.';
    if (
      log &&
      (/\b(?:causad\w*|provocad\w*|originad\w*|agotad\w*) por (?:el |la )?(?:proceso|pid)\b/.test(
        clause,
      ) ||
        /\b(?:pid|proceso|process)\b.{0,100}\b(?:agoto|agota|consume en exceso|provoco|activo|disparo|exhausted|triggered|caused)\b/.test(
          clause,
        ) ||
        /\b(?:memory leak|fuga de memoria)\b/.test(clause))
    )
      return 'OOM identifies a victim, not the cause of memory consumption. State the measured pressure and the killed process separately. Leave the responsible process or a leak unverified.';
    if (
      killed &&
      !repeatedOomEvent &&
      (/\b(?:oom(?:killed)? (?:al menos |at least )?(?:[2-9]|\d{2,}) (?:veces|times)|(?:[2-9]|\d{2,}|todos los|all) (?:reinicios|restarts|terminaciones) (?:por|debido a|due to|from) (?:oom(?:killed)?|falta de memoria|memory pressure)|(?:[2-9]|\d{2,}) oom(?:killed| kills?))\b/.test(
        clause,
      ) ||
        /\b(?:oom(?:killed)?|memoria|memory)\b.{0,130}\b(?:provoc\w*|caus\w*|explic\w*|origin\w*|gener\w*|trigger\w*|resulting in|led to)\s+(?:los |the )?(?:[2-9]|\d{2,}|todos los|all|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:reinicios|restarts|terminaciones)\b/.test(
          clause,
        ))
    )
      return 'The restart count is cumulative. Only the last termination is known to be OOMKilled. Report the total separately and leave earlier causes unknown.';
    if (
      killed &&
      /\b(?:agot\w*|super\w*|exced\w*|sobrepas\w*|exhaust\w*|exceed\w*)\b.{0,38}\b(?:limit\w*|cgroup)\b|\bcgroup oom\b/.test(
        clause,
      )
    )
      return 'OOMKilled verifies only the last memory-related termination. The source of pressure (workload limit vs node) requires independent evidence. Narrow the verdict to the observed failure.';
  }
}
