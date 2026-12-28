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
import type { Incident, IncidentEntry } from '../agent/incident.js';
import { redactText } from '../security/redact-output.js';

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
function literal(text: string): string {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => '    ' + l)
    .join('\n');
}

export function renderIncident(incident: Incident, config: StratumConfig): string {
  const events = incident.entries;
  const last = events.at(-1)!;
  const closed = last.action === 'close';
  const inconclusive = last.action === 'inconclusive';
  const state = closed ? 'Cerrado con evidencia' : inconclusive ? 'Inconcluso' : 'En investigación';
  const lines = [
    '# Incidente ' + incident.id,
    '',
    `**${state}** · ${events[0]!.at} — ${last.at}`,
    '',
    '## Síntoma',
    '',
    prose(events[0]!.text),
    '',
    ...(incident.targets?.length
      ? ['Destinos indicados · ' + incident.targets.map(prose).join(', '), '']
      : []),
    '## Resultado',
    '',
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
  }
  lines.push('', '## Cronología de la investigación', '');
  for (const [index, entry] of events.entries()) {
    if (!index) continue;
    const evidence = entry.evidence;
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
  lines.push(
    '## Alcance',
    '',
    'Las lecturas son instantáneas y sus salidas se muestran como extractos. Las propuestas de remediación no se han ejecutado.',
    '',
  );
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
