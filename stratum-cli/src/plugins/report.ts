/**
 * Textos de `stratum plugin list` y `/plugins` (PL1). Puro: recibe el informe
 * del host.
 */
import type { PluginReport } from './host.js';

const SOURCE_LABEL = {
  flag: '--plugin',
  config: 'config global',
  directory: '~/.stratum/plugins',
  project: 'proyecto',
} as const;

function hooksText(plugin: PluginReport['loaded'][number]): string {
  const { hooks } = plugin;
  const parts = Object.entries(hooks)
    .filter(([, n]) => (n ?? 0) > 0)
    .map(([hook, n]) => (n === 1 ? hook : `${hook} ×${n}`));
  parts.push(...(plugin.tools ?? []), ...(plugin.commands ?? []));
  return parts.length > 0 ? parts.join(', ') : 'sin hooks';
}

export function formatPluginsReport(report: PluginReport): string {
  if (!report.enabled) return 'Plugins desactivados (--no-plugins o plugins.enabled: false).';
  const lines: string[] = [];
  if (report.loaded.length === 0) {
    lines.push('Ningún plugin cargado.');
  } else {
    lines.push(`Plugins cargados (${report.loaded.length}):`);
    for (const p of report.loaded) {
      lines.push(
        `  ${p.suspended ? '○' : '✓'} ${p.id}  [${SOURCE_LABEL[p.source]}]  ${p.suspended ? 'desactivado en esta sesión' : hooksText(p)}`,
      );
      lines.push(`      ${p.entry}`);
    }
  }
  if (report.skipped.length > 0) {
    lines.push('', `Omitidos (${report.skipped.length}):`);
    for (const s of report.skipped) {
      const who = s.id ?? s.entry ?? '?';
      lines.push(`  ✗ ${who}  [${SOURCE_LABEL[s.source]}]  ${s.reason}`);
      if (s.id && s.entry) lines.push(`      ${s.entry}`);
    }
  }
  if (report.disabledHooks.length > 0) {
    lines.push('', 'Hooks dados de baja en esta sesión:');
    for (const d of report.disabledHooks) lines.push(`  ⚠ ${d.id} · ${d.hook}: ${d.reason}`);
  }
  return lines.join('\n');
}

export function pluginsToJson(report: PluginReport): string {
  return JSON.stringify(report, null, 2);
}

export function pluginDetails(report: PluginReport, id?: string) {
  if (!id) {
    const lines = [
      ...report.loaded.flatMap((p) => (p.lastError ? [p.id + ' · ' + p.lastError] : [])),
      ...report.skipped.map((s) => (s.id ?? s.entry ?? s.source) + ' · ' + s.reason),
      ...report.disabledHooks.map((h) => h.id + ' · ' + h.hook + ' · ' + h.reason),
    ];
    return lines.join('\n') || 'Sin errores de plugins.';
  }
  const p = report.loaded.find((x) => x.id === id);
  if (!p) return 'Plugin no cargado: ' + id;
  return [
    p.id +
      ' · ' +
      SOURCE_LABEL[p.source] +
      ' · setup ' +
      p.setupMs +
      ' ms' +
      (p.suspended ? ' · suspendido' : ''),
    p.entry,
    hooksText(p),
    p.lastActivity ? 'Última ejecución · ' + p.lastActivity : '',
    p.lastError ? 'Último error · ' + p.lastError : '',
    p.panels?.length ? 'Paneles · ' + p.panels.join(', ') : '',
    ...report.disabledHooks.filter((h) => h.id === id).map((h) => h.hook + ' · ' + h.reason),
  ]
    .filter(Boolean)
    .join('\n');
}
