import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StratumConfig } from '../config/schema.js';
import { cleanText } from '../security/diagnosis-text.js';
import { redactText } from '../security/redact-output.js';
import { archiveDirectory } from './incident-archive.js';
import { readVerifications, readIncident, type Receipt } from './incident-health.js';
import { watchSummaries, watchLine, validSequence } from './incident-series.js';
import { readIndex, resolutionFor } from './incident-knowledge.js';

function line(text: string, config: StratumConfig) {
  return cleanText(
    text
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    config,
  );
}
export function cleanIntervention(text: string, config: StratumConfig) {
  const clean = line(text, config);
  if (!clean.length || clean.length > 400)
    throw Error('Describe la intervención en 1 a 400 caracteres, sin credenciales.');
  return clean;
}

export function checkLabel(check: Pick<Receipt, 'status' | 'relapsed'>) {
  if (check.relapsed) return 'recaída observada';
  return {
    recovered: 'salud recuperada',
    not_recovered: 'sin recuperar',
    inconclusive: 'sin verificar',
  }[check.status];
}
export function resourceLabel(check: Receipt) {
  return (
    { service: 'Servicio', docker: 'Docker', pod: 'Kubernetes' }[check.baseline.kind ?? 'docker'] +
    ' · ' +
    check.baseline.evidence
  );
}

function prose(text: string) {
  return text.replace(/([\\`*_[\]<>#!|])/g, '\\$1');
}

// Proyección a demanda. Los comentarios del operador nunca se registran como
// decisiones, soluciones aceptadas ni pruebas de una relación causal.
export function followupReport(cwd: string, config: StratumConfig, id: string, save = false) {
  const report = readIncident(cwd, id);
  const { rows: checks, partial } = readVerifications(cwd, [report]);
  const watches = watchSummaries(checks);
  const history = checks.map((r) => ({
    series: r.series,
    window: r.step?.index,
    planned: r.step?.total,
    gap: r.step?.gap,
    logsSince: r.logsSince,
    health: r.health ? line(r.health, config) : undefined,
    evidence: r.baseline.evidence,
    resource: resourceLabel(r),
    startedAt: r.startedAt,
    checkedAt: r.checkedAt,
    status: r.status,
    relapsed: r.relapsed,
    intervention: r.intervention ? line(r.intervention, config) : undefined,
    reason: line(r.reason, config),
    attempts: r.attempts,
    restarts: r.restarts,
    logs: r.logCheck?.result,
    events: r.eventCheck,
  }));
  // Solo asociar a la intervención las observaciones de su propia ejecución.
  // Otra consola puede estar comprobando la misma carga al mismo tiempo.
  const interventions = history.flatMap((row, i) => {
    if (!row.intervention) return [];
    const windows = row.series
      ? history.filter((w, j) => j >= i && w.series === row.series && w.evidence === row.evidence)
      : [row];
    const passed = windows.filter((w) => w.status === 'recovered').length;
    const failed = windows.filter((w) => w.status === 'not_recovered').length;
    const complete =
      !row.planned ||
      (windows.length === row.planned &&
        validSequence(checks.filter((c) => c.series === row.series)) &&
        !windows.some((w) => w.gap));
    const temporary = windows.some(
      (w, j) =>
        w.relapsed &&
        windows
          .slice(0, j)
          .some((prev) => prev.status === 'recovered' && prev.checkedAt <= w.startedAt),
    );
    const result = temporary
      ? 'Recuperación temporal seguida de recaída'
      : !complete
        ? 'Serie incompleta o con intervalos sin cubrir'
        : passed === windows.length
          ? 'Recuperación observada en todas las comprobaciones'
          : failed === windows.length
            ? 'El fallo persistía en todas las comprobaciones'
            : !passed && !failed
              ? 'Resultado no verificable'
              : 'Resultados dispares';
    return [
      {
        at: row.startedAt,
        resource: row.resource,
        description: row.intervention,
        result,
        checks: windows.length,
        recovered: passed,
        notRecovered: failed,
        inconclusive: windows.length - passed - failed,
        temporary,
      },
    ];
  });
  const solutions = (readIndex(report)?.causes ?? []).flatMap((c) => {
    const row = resolutionFor(cwd, config, report, c.hypothesis);
    return row ? [{ hypothesis: c.hypothesis, ...row }] : [];
  });
  const clean = redactText(report.text, config).replace(/[\p{Cc}\p{Cf}]/gu, (c) =>
    c === '\n' || c === '\r' || c === '\t' ? c : '',
  );
  const lines = [
    clean.trimEnd(),
    '',
    '## Seguimiento del incidente',
    '',
    'Cada comprobación describe su ventana de observación. Una recuperación posterior a un cambio no demuestra que el cambio la causara. Las referencias E corresponden al informe original.',
    '',
  ];
  if (!history.length) lines.push('Sin comprobaciones posteriores vinculadas.');
  if (partial.size)
    lines.push(
      'Historial parcial. Solo se muestran comprobantes válidos entre los 160 más recientes.',
      '',
    );
  if (watches.length) {
    lines.push('### Seguimiento prolongado', '');
    for (const w of watches)
      lines.push(
        '- ' + watchLine(w),
        '  - ' +
          w.startedAt +
          ' — ' +
          w.checkedAt +
          ' · intervalo previsto ' +
          w.intervalSeconds +
          ' s · última ventana ' +
          w.lastStatus,
      );
    lines.push('');
  }
  if (interventions.length) {
    lines.push(
      '### Intervenciones comunicadas por el operador',
      '',
      'La hora indica cuándo comenzó la comprobación. Solo se agrupan las lecturas de esa ejecución.',
      '',
    );
    for (const item of interventions)
      lines.push(
        '- ' + item.at + ' · ' + item.resource + ' — ' + prose(item.description),
        '  - **' +
          item.result +
          '** · ' +
          item.recovered +
          '/' +
          item.checks +
          ' favorables · ' +
          item.notRecovered +
          ' con fallo · ' +
          item.inconclusive +
          ' sin verificar',
      );
  }
  if (history.length) lines.push('', '### Cronología de comprobaciones', '');
  const labels = {
    passed: 'sin errores nuevos',
    failed: 'con errores',
    incomplete: 'lectura incompleta',
  };
  for (const row of history) {
    lines.push(
      '- ' +
        row.checkedAt +
        ' · ' +
        row.resource +
        ' · **' +
        checkLabel(row) +
        '** — ' +
        prose(row.reason),
    );
    const details = [
      'Lecturas de estado ' + row.attempts,
      row.restarts !== undefined ? 'Reinicios acumulados ' + row.restarts : undefined,
      row.logs ? 'Registros ' + labels[row.logs] : undefined,
      row.events ? 'Eventos ' + labels[row.events] : undefined,
      row.gap ? 'Pausa sin cobertura antes de esta ventana' : undefined,
    ].filter(Boolean);
    lines.push('  - ' + details.join(' · '));
  }
  if (solutions.length) {
    lines.push('', '### Soluciones declaradas por el operador', '');
    for (const row of solutions)
      lines.push(
        '- ' + row.at + ' · ' + row.hypothesis + ' — ' + prose(row.solution),
        '  - Comprobación declarada — ' + prose(row.verification),
      );
  }
  const markdown = lines.join('\n') + '\n';
  let path: string | undefined;
  if (save) {
    if (readIncident(cwd, id).text !== report.text)
      throw Error('El informe ha cambiado durante la exportación.');
    path = join(archiveDirectory(cwd), id + '.' + randomUUID() + '.followup.md');
    writeFileSync(path, markdown, { flag: 'wx', mode: 0o600 });
  }
  return {
    id,
    history,
    interventions,
    solutions,
    watches,
    partial: !!partial.size,
    markdown,
    path,
  };
}
