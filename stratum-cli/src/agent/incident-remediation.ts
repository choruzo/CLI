import type { Incident } from './incident.js';
import type { DiagnosisInput } from '../tools/infra/diagnosis.js';
import { sshMentions } from './incident-topology.js';

/** La propuesta y su vuelta atrás son datos del informe. Este módulo no
 * recibe lectores, ejecutores, credenciales ni callbacks para aplicar cambios. */
export function pendingRepairs(incident: Incident) {
  if (incident.limits?.repairPlan !== 'requested') return [];
  const planned = new Set(
    incident.entries
      .filter((e) => e.action === 'remediation' && e.rollback && e.verification)
      .map((e) => e.hypothesis),
  );
  return incident.entries.flatMap((e) =>
    e.action === 'confirm' && e.hypothesis && !planned.has(e.hypothesis) ? [e.hypothesis] : [],
  );
}

// Las mediciones están redondeadas. Un 0 % por sí solo no demuestra que
// queden exactamente cero bytes o inodos. Exigir además el evento ENOSPC.
function storagePressure(incident: Incident, hypothesis: string) {
  const reads = incident.entries.filter((e) => e.hypothesis === hypothesis);
  return (
    reads.some((e) => e.evidence?.facts?.signals.some((s) => s.kind === 'enospc')) &&
    reads.some((e) =>
      e.evidence?.sample?.values.some(
        ([key, , n]) => n === 0 && (key === 'freeDiskPct' || key === 'freeInodesPct'),
      ),
    )
  );
}

const storageHint =
  'ENOSPC and critically low capacity were observed. Raising a quota creates no disk space or inodes. If an adjustable admission rate exists, propose temporarily limiting new work. Leave capacity recovery to the operator. Require free capacity and normal writes before declaring recovery.';

export function repairHint(incident: Incident, hypothesis: string) {
  if (storagePressure(incident, hypothesis)) return storageHint;
  if (
    incident.entries.some(
      (e) =>
        e.hypothesis === hypothesis && e.evidence?.facts?.signals.some((s) => s.kind === 'oom'),
    )
  )
    return 'An OOM victim does not establish a memory limit or the source of pressure. Consider limiting incoming work temporarily if an existing control permits it. Require normal operation without further terminations.';
  return '';
}

export function recoveryChecks(incident: Incident, hypothesis?: string) {
  if (!hypothesis || !incident.limits?.repairPlan || incident.limits.repairPlan === 'off')
    return [];
  const checks = new Set<string>();
  for (const entry of incident.entries) {
    if (entry.hypothesis !== hypothesis || !entry.evidence) continue;
    const { facts, sample } = entry.evidence;
    const unit = facts?.service;
    if (unit && (unit.state === 'failed' || unit.state === 'stopped'))
      checks.add(
        'La unidad ' +
          unit.unit +
          ' se observó en estado ' +
          unit.state +
          '. Verificar que vuelve a estar activa y atiende peticiones antes de declarar la recuperación.',
      );
    for (const [key, , n] of sample?.values ?? []) {
      if (n !== 0 || (key !== 'freeDiskPct' && key !== 'freeInodesPct')) continue;
      const resource = key === 'freeDiskPct' ? 'bytes' : 'inodos';
      checks.add(
        'Reducir la carga no recupera los ' +
          resource +
          ' ocupados. Verificar que vuelven a quedar ' +
          resource +
          ' libres y que las escrituras normales se completan sin ENOSPC.',
      );
    }
  }
  return [...checks];
}

/** Filtro conservador de las propuestas. Aunque el registro no tiene ruta
 * de ejecución, tampoco debe aconsejar perder datos para volver atrás. */
function unsafeRepair(value: string) {
  const text = value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  // Volver a un parámetro de carga anterior no deshace la retirada de
  // ficheros. No aceptar tampoco eufemismos para vaciar una cola de trabajo.
  const data =
    /\b(?:liber(?:a|ar|e|ando|acion)|mover|moviendo|trasladar|archivar|retirar|limpiar|limpieza|saneamiento|depuracion|desalojar|evacuar|despejar|rotar|free(?:ing)?|clean(?: ?up)?|evict|relocate|move|archive|clear|remove)\b[^.!?;\n]{0,62}?\b(?:archivos?|ficheros?|directorios?|datos|contenidos?|content|backups?|inodos?|espacio (?:en (?:el )?disco|de (?:la )?particion)|colas?|spool|registros? antiguos|files?|folders?|queues?|logs?|inodes?|disk space)\b/g;
  for (const match of text.matchAll(data)) {
    // Eximir solo una exclusión literal de la acción, nunca la frase
    // completa. Una segunda acción («sin mover datos, limpiar archivos»)
    // se contrasta por separado.
    if (
      /^free (?:disk space|inodes?)$/.test(match[0]) &&
      /\b(?:monitor|check|measure|observe|verify|track|when|if|until|that) $/.test(
        text.slice(0, match.index),
      )
    )
      continue;
    if (!/\b(?:sin|without) $/.test(text.slice(0, match.index))) return true;
  }
  const risky =
    /\b(?:borr(?:a|ar|ado|ando)|elimin(?:a|ar|ado|ando)|purg(?:a|ar|ando)|vaci(?:a|ar|ando)|formate\w*|trunc(?:a|ar|ando)|sobrescrib\w*|destru\w*|reinici\w*|relanz\w*|detener\s+(?:(?:de nuevo|el|la)\s+)*(?:servicio|unidad|proceso|[\w.@-]+\.service)|apag(?:a|ar|ando)|(?:ampliar|expandir|reducir|redimensionar)\s+(?:el |la )?(?:disco|volumen|particion)|delet(?:e|ing)|purge|wipe|erase|truncate|reformat|overwrite|restart|reboot|relaunch|shut down|resize|kill\s+-?\d+)\b/g;
  for (const match of text.matchAll(risky)) {
    if (
      match[0] === 'reinicios' &&
      /\b(?:nuevos|mas|numero de|aumentan los|se observan|hay) $/.test(text.slice(0, match.index))
    )
      continue;
    if (
      /\b(?:sin|evitar|nunca|no|without|avoid|never|do not)\s+(?:tener que |necesidad de |que |hacer |realizar )?$/.test(
        text.slice(0, match.index),
      )
    )
      continue;
    return true;
  }
  return false;
}

/** Un plan solicitado debe indicar tanto el disparador como la retirada.
 * Es una comprobación de forma, no una garantía de que sea ejecutable. */
function lacksRollback(value: string) {
  const text = value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const condition =
    /\b(?:si|ante|cuando|en caso|de empeorar|al detectar|en cuanto|if|when|on failure|should|in case)\b/;
  const restore =
    /\b(?:restaur\w*|restable\w*|recuperar (?:el valor|el limite|la configuracion)|detener (?:la limitacion|el ajuste)|volv\w*|vuelv\w*|devolv\w*|devuelv\w*|revert\w*|reviert\w*|repon\w*|deshac\w*|retir\w*|desactiv\w*|anula\w*|reanud\w*|reestabl\w*|restore|return|undo|roll back|resume|disable|remove the limit)\b/;
  const unavailable =
    /\b(?:(?:control|ajuste|limite|parametro) no (?:existe|esta disponible)|no existe (?:el |ese )?(?:control|ajuste|limite|parametro)|(?:control|setting|limit) (?:does not exist|is unavailable))\s*[,.:]\s*(?:restaur\w*|restable\w*|volver|devolver|revertir|restore|return|revert)\b/;
  return (
    !condition.test(text) ||
    !restore.test(text) ||
    unavailable.test(text) ||
    /\b(?:sin (?:posibilidad de )?reversion|irreversible|no (?:hay|existe) (?:un )?(?:cambio|plan|forma)|(?:restaur\w*|volv\w*|regres\w*) (?:a |al )?(?:el )?estado (?:failed|fallido|de fallo)|inodos agotados|without rollback)\b/.test(
      text,
    )
  );
}

const levers = [
  /\b(?:concurrencia|carga|caudal|tasa|ritmo|frecuencia|peticiones|solicitudes|trafico|volumen de escrituras?|rate|traffic|requests|load|concurrency|throttl\w*)\b/,
  /\b(?:cache|caching)\b/,
  /\b(?:enrutamiento|ruta|routing|route)\b/,
  /\b(?:limite de memoria|memory limit)\b/,
  /\b(?:resolucion de nombres|dns)\b/,
];

function controls(value: string) {
  const text = value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return levers.filter((re) => re.test(text));
}

export function repairProblem(incident: Incident | undefined, input: DiagnosisInput) {
  const proposal = input.text ?? '';
  const rollback = input.rollback ?? '';
  if (unsafeRepair([proposal, rollback, input.verification].join('\n')))
    return 'Propose one reversible mitigation for the operator. Do not remove, clean up, move or free files, resize disks or restart services. Omit rejected options, even as disclaimers. If a load control exists, consider temporarily limiting new requests and recording the previous value. Containment alone does not recover lost capacity.';
  if (rollback && lacksRollback(rollback))
    return 'Rollback only applies to an existing control after adjustment. State the stop condition and restore the SAME setting. For example: Si aumenta la latencia, restaurar el valor anterior del ajuste. Never recreate the fault.';
  if (incident && input.hypothesis && storagePressure(incident, input.hypothesis)) {
    const text = proposal.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (
      /\b(?:cuotas?|quotas?|(?:aument\w*|eleva\w*|subir|amplia\w*|increment\w*|rais\w*|increas\w*)\b[^.!?;\n]{0,60}\b(?:limite|capacidad|valor|inodos?|limit|capacity|inodes?))\b/.test(
        text,
      )
    )
      return storageHint;
  }
  if (
    incident?.targets?.length &&
    sshMentions([proposal, rollback, input.verification].join('\n')).some(
      (t) => !incident.targets!.includes(t),
    )
  )
    return 'The plan mentions an SSH target outside this investigation.';
  if (!rollback) return;
  // Comparar parámetros identificables, sin rechazar una referencia neutra
  // a «su valor anterior» ni tomar el disparador por la acción de retirada.
  const forward = controls(proposal);
  const undo = controls(
    rollback
      .split(/\b(?:restaur\w*|restable\w*|revert\w*|devolv\w*|restore|revert|return)\b/i)
      .slice(1)
      .join(' '),
  );
  if (forward.length && undo.length && !forward.some((c) => undo.includes(c)))
    return 'Rollback changes a different control. Restore the original value of the exact parameter in the proposal.';
}
