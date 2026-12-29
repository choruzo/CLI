import type { Evidence, Hypothesis, Incident } from './incident.js';
import { workloadNames } from './diagnosis-scope.js';
import { claimsStoppedOrHealthy, claimsUnmeasuredTraffic } from './incident-contradictions.js';

const explanations = {
  enospc:
    'ENOSPC prevents writes. It does not distinguish free bytes, quota, inodes or host capacity.',
  missing: 'ENOENT identifies a missing file or path component. Its deployment history is unknown.',
  permission: 'Access denied at the reported operation. Ownership and policy are unknown.',
  readOnly:
    'The attempted write hit a read-only filesystem. The mount configuration and other paths are unknown.',
  oom: 'The victim is not necessarily the memory consumer.',
};

// Solo datos tipados, nunca interpolar una línea de log en las instrucciones.
// Con varios contenedores el triaje distribuido gestiona la cobertura.
export function containerNextStep(incident: Incident, reads: Evidence[], hypotheses: Hypothesis[]) {
  const w = incident.limits?.workload;
  if (!incident.limits?.postMortem || w?.engine !== 'docker' || workloadNames(w).length !== 1)
    return;
  const [name] = workloadNames(w);
  const pending = hypotheses.find((h) => h.verdict === 'open');
  if (pending && pending.check !== 'container_inspect') return;
  const local = reads.filter((r) => r.facts?.resource === name && r.tool === 'container_inspect');
  const state = local.filter((r) => r.facts?.containerRead === 'inspect').at(-1);
  const log = local.filter((r) => r.facts?.containerRead === 'logs').at(-1);
  if ((!state || !log) && incident.failedReads?.some((r) => r.tool === 'container_inspect'))
    return 'Do not retry failed reads. Use available E ids to assess what remains testable. If the missing data prevents attribution, defer and finish with inconclusive.';
  if (!state && !log)
    return 'First batch container_inspect inspect and logs for the assigned name. Wait for E ids before submitting any hypothesis. Then use one assess per explanation.';
  if (!state && log)
    return `Keep ${log.id}. Read container_inspect operation=inspect for that same container to test its state, health, OOM and restarts. Do not repeat logs.`;
  if (!state?.facts?.docker || state.facts.workloadRead !== 'unhealthy') return;
  const prefix = `${state.id} shows running and unhealthy. Process state does not establish availability. `;
  if (!log || state.facts.origin !== log.facts?.origin)
    return (
      prefix +
      'Read container_inspect operation=logs for the same name and context to look for an explanation.'
    );
  if (pending) {
    const missing = [state.id, log.id].filter((id) => !pending.observations.includes(id));
    if (missing.length)
      return (
        prefix +
        `Finish the open ${pending.id} in ONE call with action=assess, hypothesis=${pending.id}, observations for ${missing.join(' and ')} (one item per E id), verdict and reason. Omit text and check. Defer if the mechanism is unknown.`
      );
    return;
  }
  const alternative =
    state.facts.docker.oomKilled === false
      ? ' A testable alternative is an OOM kill of this process. ' +
        state.id +
        ' reports oomKilled=false. Restrict a refutation to that process. Broader pressure stays unverified.'
      : '';
  if (hypotheses.some((h) => h.verdict === 'confirm')) {
    if (alternative && !hypotheses.some((h) => h.verdict === 'defer' || h.verdict === 'refute'))
      return (
        'Assess one distinct alternative with action=assess, text, check=container_inspect, observations, verdict and reason. Omit hypothesis.' +
        alternative
      );
    return;
  }
  const pair =
    prefix +
    `For a new H call assess directly with text, check=container_inspect, observations [{"evidence":"${state.id}","text":"state"},{"evidence":"${log.id}","text":"error"}], verdict and reason. Omit hypothesis. Write the measured facts in place of state and error. `;
  if (log.facts.genericError || log.facts.emptyLog) {
    const limitation = log.facts.emptyLog
      ? 'No application errors are visible.'
      : 'Only generic errors were measured.';
    if (
      hypotheses.some((h) => h.observations.includes(state.id) && h.observations.includes(log.id))
    )
      return (
        prefix +
        limitation +
        ' Finish now with inconclusive, impact, verification (new passing health checks and no recurring errors), prevention and text explaining the missing evidence. Omit hypothesis. One short sentence per field under 220 characters.'
      );
    return (
      pair +
      limitation +
      ' Health is a symptom. Use verdict="defer" with both readings and explain the missing check. Then inconclusive. The context was already measured. Do not query it again. A stats snapshot alone cannot explain the outage.'
    );
  }
  const errors = log.facts.signals
    .filter((s) => Object.hasOwn(explanations, s.kind))
    .sort((a, b) => (b.last ?? b.at).localeCompare(a.last ?? a.at));
  const specific = errors[0];
  const at = specific?.last ?? specific?.at;
  const subsequent = at && log.facts.signals.some((s) => !s.sample && (s.last ?? s.at) > at);
  const operation =
    specific?.access &&
    !log.facts.invalidTime &&
    !log.facts.omitted &&
    errors.every((s) => (s.last ?? s.at) !== at || s.access === specific.access)
      ? specific.access
      : undefined;
  if (specific)
    return (
      pair +
      explanations[specific.kind as keyof typeof explanations] +
      (specific.kind === 'permission' && specific.fileKey
        ? ' Distinguish a process denied file access from an application refusing a user request. Latest access failure in ' +
          log.id +
          ' at ' +
          at +
          ': ' +
          (operation ?? 'mode undetermined') +
          '. State this in the hypothesis and closing text. Do not mix earlier attempts with the latest one.'
        : '') +
      (subsequent
        ? ' There is a later signal in the same log. Separate it by time. Continuity of this mechanism is unverified.'
        : '') +
      ' Name the specific error in assess.text. Log counts measure log entries, never traffic volume. Test one alternative with a separate assess using the same readings.' +
      alternative +
      ' For recovery require new passing health checks and no recurring errors.'
    );
}

// Solo orientar el siguiente paso con identificadores de la CLI y señales
// clasificadas. No convertir mensajes de la aplicación en instrucciones.
export function availabilityNextStep(incident: Incident, reads: Evidence[]) {
  if (!incident.limits?.postMortem || incident.limits.topology) return;
  const states = reads.filter(
    (e) =>
      (e.health?.kind === 'service' && e.health.state === 'failure') ||
      (e.health?.kind === 'pod' && e.facts?.workloadRead === 'notReady'),
  );
  if (new Set(states.map((e) => e.health!.scope)).size !== 1) return;
  const state = states.at(-1)!;
  const pod = state.health!.kind === 'pod';
  const related = reads.filter(
    (e) =>
      e.target === state.target &&
      (pod
        ? e.workload === state.workload && e.facts?.resource === state.facts?.resource
        : e.serviceFailure === state.health!.scope),
  );
  const event = related.filter((e) => e.facts?.workloadRead === 'unhealthy').at(-1);
  const logs = related.filter((e) => !pod || e.facts?.workloadRead === 'failureLog');
  if (!logs.length || logs.some((e) => e.facts?.invalidTime || e.facts?.omitted)) return;
  const signals = logs
    .flatMap((log) =>
      (log.facts?.signals ?? [])
        .filter((s) => !s.sample && s.kind !== 'failure')
        .map((s) => ({ kind: s.kind, at: s.last ?? s.at, log })),
    )
    .sort((a, b) => b.at.localeCompare(a.at));
  const recent = signals[0];
  if (!recent || !Object.hasOwn(explanations, recent.kind)) return;
  const { at: last, log } = recent;
  const ids = [state.id, event?.id, log.id].filter(Boolean).join(', ');
  if (signals.some((s) => s.kind !== recent.kind && s.at === last)) return;
  return (
    `In ${log.id} the latest specific error was recorded at ${last}. ` +
    explanations[recent.kind as keyof typeof explanations] +
    ` Name this specific error in assess.text and in the closing summary. Distinguish it from earlier errors. Time order alone does not establish cause. For a new assess use check=${log.tool}, omit hypothesis and link ${ids} once each in observations. Distinguish application symptoms from their mechanism. Generic errors alone do not prove a separate software defect. If uncertain, defer.`
  );
}

// Referir siempre el problema al origen de la evidencia citada, nunca al
// estado de otra carga o a otro contexto del mismo nombre.
export function containerProblem(
  reads: Evidence[],
  available: Evidence[],
  claim: string,
  confirm: boolean,
) {
  const origins = new Set(reads.flatMap((e) => (e.facts?.containerRead ? [e.facts.origin] : [])));
  for (const origin of origins) {
    const group = available.filter((e) => e.facts?.origin === origin);
    const state = group.filter((e) => e.facts?.containerRead === 'inspect').at(-1);
    if (state?.facts?.workloadRead !== 'unhealthy') continue;
    if (origins.size === 1 && claimsStoppedOrHealthy(claim))
      return (
        state.id +
        ' shows a running but unhealthy container. Distinguish the process from the failing service.'
      );
    if (
      origins.size === 1 &&
      reads.every((e) => e.tool === 'container_inspect') &&
      claimsUnmeasuredTraffic(claim, reads)
    )
      return 'The count measures log entries. Report the observed errors and leave client impact unverified unless the application explicitly measured it.';
    if (!confirm) continue;
    const logs = group.filter((e) => e.facts?.containerRead === 'logs');
    if (!logs.length)
      return 'A failed health check alone cannot establish the cause. Check the same container logs or defer if unavailable.';
    if (
      logs.every((e) => e.facts?.genericError || e.facts?.emptyLog) &&
      reads.every((e) => e.tool === 'container_inspect')
    )
      return 'Health and generic request failures describe symptoms only. Use assess with verdict=defer and both readings, then inconclusive unless an independent cause is measured.';
  }
}
