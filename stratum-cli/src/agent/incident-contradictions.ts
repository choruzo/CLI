import type { Evidence, Incident } from './incident.js';
import type { Dependency } from './incident-dependencies.js';
import type { MemoryOption } from '../session/incident-learning.js';

const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const uncertain =
  /(?:^|\s)(?:no|sin|si|ni|quizas?|posible|podria|hipotesis|descart\w*|not|if|whether|may|might|could|unknown)\b[^.!?;\n]{0,60}$/i;

// Solo afirmaciones que atribuyen explícitamente una condición a una M.
// «M1 no coincide con la lectura actual» no atribuye una lectura a M1.
const namedConditions: Record<string, string> = {
  read: 'read',
  lectura: 'read',
  write: 'write',
  escritura: 'write',
  execute: 'execute',
  ejecucion: 'execute',
  bytes: 'bytes',
  inodos: 'inodes',
  inodes: 'inodes',
};

function misattributedCondition(reason: string, options: readonly MemoryOption[]) {
  const pattern =
    /\b(m[1-4])\s*(?:[=:(]|(?:fue|era|was)\s+(?:por |de )?)\s*["'«]?(read|lectura|write|escritura|execute|ejecucion|bytes|inodos|inodes)\b(?!\s+(?:libres?|disponibles?|free|available|sobrantes?))/g;
  for (const [, ref, label] of normalize(reason).matchAll(pattern)) {
    const option = options.find((o) => o.id === ref!.toUpperCase());
    const p = option?.context?.previous;
    if (p?.length && !p.some((value) => value === namedConditions[label!]))
      return (
        'The condition attributed to ' +
        option!.id +
        ' contradicts its past observations. Compare the current E with the previous conditions of each M. Retry only close.'
      );
  }
}

// Las ventanas verifican el seguimiento de una intervención. Contarlas
// como intervenciones independientes exagera el historial (y viceversa).
// Solo comprobar un total atribuido de forma explícita a un M concreto.
function misstatedCount(reason: string, options: readonly MemoryOption[]) {
  const pattern =
    /\b(m[1-4])\s*(?:[(:=]|(?:tuvo|registra|had|has)\s+)\s*(\d+)\s+(?:(ventanas?|series?)\s+favorables?|favorable\s+(windows?|series))\b(?!\s+(?:de|entre|out of|of)\b)/g;
  for (const [, ref, count, es, en] of normalize(reason).matchAll(pattern)) {
    const option = options.find((o) => o.id === ref!.toUpperCase());
    if (!option) continue;
    const windows = /^(?:ventana|window)/.test(es ?? en!);
    if (Number(count) !== (windows ? option.favorableWindows : option.favorable))
      return (
        `${option.id} has ${option.favorable} favorable series covering ${option.favorableWindows} favorable windows. ` +
        'Do not count windows as separate interventions. Retry close with the correct units or omit the totals.'
      );
  }
}

// Solo cuando la evidencia ya distingue una opción. Una causa común,
// un recuento idéntico o dudar de la eficacia no contradicen esa medición.
export function contradictsUniqueMatch(reason: string, viable: readonly MemoryOption[]) {
  const es =
    /(?:^|,)\s*ninguna? (?:m|opcion|alternativa|antecedente|intervencion|condicion) coincide(?: de (?:forma|manera) unica)? con la (?:condicion|medicion) (?:actual|medida|observada)$/;
  const en =
    /(?:^|,)\s*no (?:m|option|intervention|precedent|condition) (?:uniquely )?matches the (?:current|measured|observed) (?:condition|measurement)$/;
  const tie =
    /\b(m[1-4]) (?:y|and) (m[1-4]) (?:(?:igualan|coinciden con) la condicion (?:actual|medida|observada|del contador agotado)|(?:both )?match the (?:current|measured|observed) condition)\b/;
  return normalize(reason)
    .split(/[.:;!?\n]|\b(?:pero|but)\b/)
    .some((sentence) => {
      if (/\b(?:si|quizas?|podria|if|unless|might|could)\b/.test(sentence)) return false;
      if (es.test(sentence.trim()) || en.test(sentence.trim())) return true;
      const match = tie.exec(sentence);
      return (
        !!match &&
        match[1] !== match[2] &&
        !uncertain.test(sentence.slice(0, match.index)) &&
        match.slice(1).every((id) => viable.some((o) => o.id === id.toUpperCase()))
      );
    });
}

/** Un veto a repetir la intervención no borra el resultado que precedió
 * a la recaída. Tampoco se pueden inventar o abreviar ids del archivo. */
export function precedentConflict(
  reason: string,
  options: readonly MemoryOption[],
  reads: ReadonlyMap<string, Evidence>,
) {
  const cited: string[] = reason.match(/\bM[0-9]+\b/g) ?? [];
  if (cited.some((id) => !options.some((o) => o.id === id)))
    return 'Mention only visible M identifiers in precedent.reason.';
  const mismatch = misattributedCondition(reason, options) ?? misstatedCount(reason, options);
  if (mismatch) return mismatch;
  const group = cited.length ? options.filter((o) => cited.includes(o.id)) : options;
  if ((reason.match(/\binc_[\w-]+/gi) ?? []).some((id) => !group.some((o) => o.latest === id)))
    return 'Unknown or shortened incident id. Cite only the M and current E ids in precedent.reason.';
  if (
    /\b(?:(?:incidente|caso|informe|registro) (?:previo|anterior)|(?:prior|previous|past) (?:case|incident|report))\s*[(\[]?E\d+\b/i.test(
      reason,
    )
  )
    return 'E ids refer only to the current readings. Use M ids to describe past outcomes.';
  // Limitar las comprobaciones a la afirmación que contiene la referencia.
  // El estado actual y el anterior pueden ser muy distintos.
  for (const clause of reason.split(/[.!?;\n]|\b(?:pero|aunque|but|whereas)\b/i)) {
    const refs = new Set(clause.match(/\bE[1-9]\d*\b/g) ?? []);
    const option = group.find(
      (o) => refs.has(o.state) && reads.get(o.state)?.facts?.docker?.health === 'unhealthy',
    );
    if (
      option &&
      (claimsStoppedOrHealthy(clause) ||
        /\b(?:health|salud)\s*(?:[:=]|es|esta|is)?\s*(?:estable|stable|healthy|sana|correcta)\b/i.test(
          normalize(clause),
        ))
    )
      return (
        option.state +
        ' shows health=unhealthy. A running process or zero restarts do not mean the service is healthy. Use M for previous outcomes and E for the current failure.'
      );
    const ids = new Set(clause.match(/\bM[0-9]+\b/g) ?? []);
    if (!group.some((o) => ids.has(o.id) && o.favorableWindows > 0)) continue;
    const claim = normalize(clause);
    if (/\b(?:actual\w*|hoy|ahora|todavia|nuev\w*|today|now|new|current\w*)\b/.test(claim))
      continue;
    // Un resultado observado y el efecto futuro de la misma intervención
    // son hechos distintos. No extrapolar a otra M de una frase compuesta.
    if (
      ids.size === 1 &&
      group.some((o) => ids.has(o.id) && o.favorableWindows && !o.uncertain) &&
      !/\b(?:si|quizas?|podria|no|sin|if|unless|might|could|not|future|futur[ao]s?|proxim[ao]s?)\b/.test(
        claim,
      ) &&
      /\b(?:(?:ventanas?|series?)(?: previas?| anteriores?)?(?: de m[1-4])? (?:son|fueron|es|fue) inciertas?|(?:tuvo|registra) (?:ventanas?|series?) inciertas?|(?:had|has) uncertain (?:windows?|series)|(?:windows?|series) (?:are|were|is|was) uncertain)\b/.test(
        claim,
      )
    )
      return 'This option has verified favorable windows and no uncertain series. Its effect today remains unknown. Compare the observed conditions only. Retry close.';
    if (
      /\b(?:(?:sin|ninguna|no (?:hubo|hay)) (?:ventanas?|series?) (?:verificables?|verificadas?|favorables?)|no (?:verified|favorable|successful) (?:windows?|series))\b/.test(
        claim,
      )
    )
      return 'There are verified favorable windows in the history. A later relapse vetoes a preference without erasing earlier results. Distinguish past outcomes from the current E reading.';
  }
}

/** Una hipótesis descartada o condicional no es una declaración de estado. */
export function claimsStoppedOrHealthy(claim: string) {
  const text = normalize(claim);
  const opposite =
    /(?:\b(?:el contenedor|el proceso|the container|the process) (?:esta (?:detenido|parado)|se (?:ha )?detenido|no esta (?:activo|en ejecucion)|is (?:stopped|not running)|has stopped)\b|\bhealth\s*[:=]\s*healthy\b)/g;
  for (const match of text.matchAll(opposite))
    if (!uncertain.test(text.slice(0, match.index))) return true;
  return false;
}

// Una aplicación puede reintentar la misma petición o escribir varias líneas
// por fallo. El contador de un grupo solo mide entradas de registro.
export function claimsUnmeasuredTraffic(claim: string, reads: readonly Evidence[]) {
  const text = normalize(claim);
  const volumes =
    /\b(?:\d+|todas las|todos los|all(?: the)?)\s+(?:(?:errores|fallos) (?:en |de )(?:las )?|failed )?(?:peticiones|solicitudes|usuarios|clientes|requests|users|clients)\b/g;
  for (const match of text.matchAll(volumes)) {
    const before = text.slice(0, match.index);
    // «No puede abrir el archivo» describe la avería. Solo una reserva
    // explícita sobre la cifra o una atribución local matiza el impacto.
    if (
      /\b(?:se desconoce si|no (?:sabemos|se sabe|se midio|se verifico) si|unknown whether|unclear whether)\b[^,.!?;\n]{0,30}$/.test(
        before,
      ) ||
      /\b(?:reportad[oa]s?|comunicad[oa]s?|segun el usuario|reported|user reports)\b[^,.!?;\n]{0,40}$/.test(
        before,
      )
    )
      continue;
    if (
      !reads.some(
        (e) =>
          e.facts?.containerRead === 'logs' &&
          normalize(e.excerpt).match(volumes)?.includes(match[0]),
      )
    )
      return true;
  }
  return false;
}

// Solo indicaciones explícitas del estado de una unidad determinada.
// Un histórico de estados distintos no se interpreta como contradicción.
export function serviceContradiction(reads: readonly Evidence[], claim: string) {
  const cases =
    /\b([a-z0-9][a-z0-9_@.-]{0,87}\.service)(?:\s+(?:en|on)\s+(ssh:[\w.-]+))?\s*(?::|=|se encuentra|esta|figura|sigue|aparece|is|remains)?\s*(?:(?:en estado|actualmente|ahora|currently|now)\s+)?(running|activ[oa]|en ejecucion|failed|fallid[oa]|inactiv[oa]|stopped|detenid[oa]|not_found|ausente)\b/gi;
  const text = normalize(claim);
  for (const match of text.matchAll(cases)) {
    if (uncertain.test(text.slice(0, match.index))) continue;
    const [, unit, host, state] = match;
    const measured = reads.filter(
      (r) =>
        r.tool === 'service_status' &&
        r.facts?.service?.unit.toLowerCase() === unit &&
        (!host || r.target.toLowerCase() === host) &&
        r.facts.service.state !== 'unknown',
    );
    if (!measured.length || new Set(measured.map((r) => r.target)).size > 1) continue;
    const latest = measured.sort((a, b) => a.at.localeCompare(b.at)).at(-1)!;
    if (
      new Set(measured.map((r) => r.facts!.service!.state)).size > 1 &&
      !/\b(?:actualmente|ahora|currently|now)\b/i.test(match[0])
    )
      continue;
    const expected = /^(?:running|activ|en ejecucion)/.test(state!)
      ? 'running'
      : /^(?:fail|fall)/.test(state!)
        ? 'failed'
        : /^(?:ausente|not_found)/.test(state!)
          ? 'not_found'
          : 'stopped';
    if (latest.facts!.service!.state !== expected)
      return (
        'El estado atribuido a ' +
        unit +
        ' contradice ' +
        latest.id +
        ' en ' +
        latest.target +
        ' (' +
        latest.facts!.service!.state +
        '). Distingue el estado medido del fallo histórico y de la disponibilidad de las peticiones.'
      );
  }
}

/** Una explicación que el propio veredicto descarta no puede habilitar
 * una remediación. Una recuperación se vincula al mismo servicio y origen. */
export function contradictoryConfirmation(
  hypothesis: string,
  reason: string,
  reads: readonly Evidence[],
) {
  const claim = normalize(hypothesis);
  const why = normalize(reason);
  if (
    /\b(?:se (?:mantiene|deja) (?:aplazad[ao]|sin verificar|sin confirmar)|no (?:se puede|es posible) confirmar (?:la|esta) hipotesis|cannot confirm this hypothesis)\b/.test(
      why,
    )
  )
    return 'La justificación deja la hipótesis sin confirmar. Usa defer para registrar la incertidumbre.';
  if (
    /\b(?:esta|la|esa|dicha|this|the) (?:hipotesis|explicacion|causa|hypothesis|explanation|cause) (?:queda (?:refutada|descartada)|no (?:explica|es la causa|se (?:confirma|sostiene))|is (?:refuted|ruled out)|does not explain)\b/.test(
      why,
    )
  )
    return 'La justificación descarta la propia hipótesis. Usa refute con evidencia contraria o defer si falta comprobarla.';
  if (!/\b(?:dns|resolucion de nombres|name resolution)\b/.test(claim)) return;
  const dnsCause = /\b(?:dns|resolucion de nombres|name resolution)\b/.exec(claim)!;
  if (
    /\b(?:no (?:por |es |fue )?|sin |descart\w* |not |unrelated to )(?:(?:el |la |una? )?(?:fallo|caida|problema|error) (?:de |del )?)?$/.test(
      claim.slice(0, dnsCause.index),
    )
  )
    return;
  if (
    /\b(?:dns|resolucion de nombres|name resolution)\b[^.!?\n;]{0,40}\b(?:no (?:explica|es la causa|provoco|causo)|does not explain|was not the cause)\b/.test(
      why,
    )
  )
    return 'La justificación descarta DNS, pero el veredicto lo confirma. Usa refute o defer.';
  // No bloquear una causa diferente que menciona DNS como alternativa.
  if (
    /\b(?:oom\w*|memoria|memory|inod\w*|disco|disk|enospc|bytes?|erofs|read.only)\b/.test(claim) &&
    !/\b(?:se (?:explica|debe) por|provocado por|causad[oa] por|debido a|due to)\b[^.;]{0,40}\bdns\b/.test(
      claim,
    )
  )
    return;
  for (const read of reads) {
    if (read.tool !== 'log_query' || !read.facts?.host) continue;
    for (const recovery of read.facts.signals) {
      if (recovery.recovered !== 'dns' || !recovery.source) continue;
      const local = reads.flatMap((r) =>
        r.facts?.host === read.facts?.host && r.target === read.target && r.tool === 'log_query'
          ? r.facts!.signals.filter((s) => s.source === recovery.source)
          : [],
      );
      const dns = local.filter((s) => s.kind === 'dns');
      if (
        dns.length &&
        dns.every((s) => (s.last ?? s.at) < recovery.at) &&
        local.some(
          (s) =>
            s.at > recovery.at &&
            ['oom', 'enospc', 'readOnly', 'missing', 'permission', 'timeout', 'gpuMemory'].includes(
              s.kind,
            ),
        )
      )
        return (
          read.id +
          ' registra la recuperación de DNS antes del fallo posterior de la misma unidad. Sin una nueva caída no se acredita DNS como causa. Contrasta esa hipótesis con refute o defer.'
        );
    }
  }
}

/** Un fallo del proveedor y una espera posterior no son una traza de la
 * misma petición. Solo se contrasta una atribución explícita al consumidor
 * declarado. Una mención condicional puede quedar como interpretación. */
export function propagationConflict(incident: Incident, source: string, value: string) {
  const topology = incident.limits?.topology;
  if (!topology?.links.length) return;
  const text = normalize(value);
  for (const verb of text.matchAll(
    /\b(?:causo|provoco|genero|desencadeno|caused|triggered|led to)\b/g,
  )) {
    const before = text.slice(0, verb.index);
    if (
      uncertain.test(before) ||
      /\b(?:probablemente|posiblemente|likely|possibly)\s*$/.test(before)
    )
      continue;
    const effect = text
      .slice(verb.index! + verb[0].length, verb.index! + 180)
      .split(/[;!?\n]|\.\s/)[0]!;
    const hosts = Array.from(
      effect.matchAll(/\b(?:ssh:|(?:en|on|at)\s+(?:ssh:)?)([\w.-]+)/g),
      (m) => 'ssh:' + m[1]!.replace(/\.+$/, ''),
    );
    const link = topology.links.find(
      (l) => l.to === source && hosts.includes(l.from.toLowerCase()),
    );
    if (link)
      return `Las lecturas de ${source} no prueban que el fallo causara los errores de ${link.from}. Confirma solo el mecanismo local. Compara los tiempos en la conclusión y deja la propagación sin verificar.`;
  }
}

function singleSampleChange(reads: readonly Evidence[], value: string) {
  const text = normalize(value);
  for (const m of text.matchAll(
    /\b(memoria(?: ram)?|ram|espacio|inodos?|memory|disk space|inodes?)\s+(?:(?:libres?|disponibles?)\s+)?(?:cayo|descendio|bajo|subio|aumento|disminuyo|fell|dropped|rose|increased)\s+(?:hasta\s+)?(?:a|al|to|by)\s+(?:un |el )?\d/g,
  )) {
    if (uncertain.test(text.slice(0, m.index))) continue;
    const metric = m[1]!;
    const key = metric.startsWith('ino')
      ? 'freeInodesPct'
      : /espacio|disk/.test(metric)
        ? 'freeDiskPct'
        : 'freeMemoryPct';
    const sources = new Set<string>();
    let repeated = false;
    for (const { sample } of reads) {
      if (!sample?.values.some(([k]) => k === key)) continue;
      if (sources.has(sample.source) || sample.previous?.values.some(([k]) => k === key))
        repeated = true;
      sources.add(sample.source);
    }
    if (sources.size && !repeated)
      return (
        'Solo hay una medición de ' +
        metric +
        ' por origen. Indica el valor observado sin afirmar que subió o bajó.'
      );
  }
}

export function conclusionConflicts(
  incident: Incident,
  reads: readonly Evidence[],
  links: readonly Dependency[],
  claim: string,
) {
  const issues: string[] = [];
  const text = normalize(claim);
  const trend = singleSampleChange(reads, claim);
  if (trend) issues.push(trend);
  for (const match of text.matchAll(
    /\b(h[1-9]\d*)\s+(?:queda |esta |fue |is )?(confirmad[ao]|refutad[ao]|descartad[ao]|aplazad[ao]|confirmed|refuted|deferred)\b/g,
  )) {
    if (uncertain.test(text.slice(0, match.index))) continue;
    const id = match[1]!.toUpperCase();
    const verdict = incident.entries.find(
      (e) => e.hypothesis === id && ['confirm', 'refute', 'defer'].includes(e.action),
    );
    const expected = /^confirm/.test(match[2]!)
      ? 'confirm'
      : /^(?:aplaz|defer)/.test(match[2]!)
        ? 'defer'
        : 'refute';
    if (verdict && verdict.action !== expected)
      issues.push(id + ' consta como ' + verdict.action + '. Corrige el veredicto citado.');
  }
  for (const m of text.matchAll(/\b(e[1-9]\d*)\s+(?:de|en|from|on)\s+(ssh:[\w.-]+)/g)) {
    const evidence = reads.find((r) => r.id === m[1]!.toUpperCase());
    if (evidence && evidence.target.toLowerCase() !== m[2]!.replace(/\.+$/, ''))
      issues.push(
        evidence.id +
          ' procede de ' +
          evidence.target +
          '. No traslades una medición a otro destino.',
      );
  }
  for (const link of links) {
    if (link.seconds === undefined || !link.consumer || !link.provider) continue;
    for (const m of text.matchAll(
      /\b(e[1-9]\d*)\s+(?:es |fue |ocurrio |was )?(?:(\d+(?:[.,]\d+)?)\s*(?:s|segundos?|seconds?)\s+)?(antes de|anterior a|before|posterior a|despues de|after)\s+(e[1-9]\d*)\b/g,
    )) {
      const a = m[1]!.toUpperCase(),
        b = m[4]!.toUpperCase();
      if (
        a === b ||
        ![a, b].includes(link.consumer) ||
        ![a, b].includes(link.provider) ||
        uncertain.test(text.slice(0, m.index))
      )
        continue;
      const earlier = link.state === 'reversed' ? link.consumer : link.provider;
      if (
        link.seconds === 0 ||
        (a === earlier) !== /^(?:antes|anterior|before)/.test(m[3]!) ||
        (m[2] && Math.abs(Number(m[2].replace(',', '.')) - link.seconds) > 0.001)
      )
        issues.push('El orden o intervalo citado contradice los registros. ' + link.description);
    }
  }
  return [...new Set(issues)];
}
