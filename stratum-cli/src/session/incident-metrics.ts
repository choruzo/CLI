import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { StratumConfig } from '../config/schema.js';
import type { Incident } from '../agent/incident.js';

// Solo métricas numéricas y etiquetas acotadas. Ni los logs ni las interpretaciones
// de sesiones anteriores forman parte del contexto de una investigación nueva.
const kinds = [
  'cpuPct',
  'freeMemoryPct',
  'freeDiskPct',
  'freeInodesPct',
  'gpuPct',
  'vramPct',
  'temperatureC',
  'restarts',
  'containerMemoryPct',
] as const;
type Kind = (typeof kinds)[number];
const subject = z
  .string()
  .max(120)
  .regex(/^[\w.:\-@/\\ ]+$/);
const point = z
  .tuple([z.enum(kinds), subject, z.number().finite().min(0).max(1e12)])
  .refine(([key, , value]) => !key.endsWith('Pct') || value <= 100)
  .refine(([key, , value]) => key !== 'restarts' || Number.isInteger(value));
type Point = z.infer<typeof point>;
const id = z.string().regex(/^inc_\d{8}_[a-f0-9]{16}$/);
const base = z
  .object({
    source: z.string().regex(/^[a-f0-9]{24}$/),
    at: z.string().datetime(),
    values: z.array(point).min(1).max(24),
  })
  .strict();
export const sampleSchema = base.extend({
  previous: z
    .object({ incident: id, at: z.string().datetime(), values: z.array(point).max(24) })
    .strict()
    .optional(),
});
export type Sample = z.infer<typeof sampleSchema>;
type Past = z.infer<typeof base> & { incident: string };

function sourceKey(target: string, config: StratumConfig, context: unknown) {
  const host = target.startsWith('ssh:') ? config.ssh?.hosts[target.slice(4)] : undefined;
  const endpoint = host ? [host.host, host.port, host.jumpHost, host.hostKeyHash] : [hostname()];
  return createHash('sha256')
    .update(JSON.stringify([target, endpoint, context]))
    .digest('hex')
    .slice(0, 24);
}

function pct(value: unknown, total: unknown) {
  return typeof value === 'number' &&
    typeof total === 'number' &&
    value >= 0 &&
    total > 0 &&
    value <= total
    ? (100 * value) / total
    : null;
}

/** Nunca se interpreta texto libre o un campo desconocido como un cero. */
export function measure(
  tool: string,
  target: string,
  output: string,
  at: string,
  config: StratumConfig,
  history: Past[],
): Sample | undefined {
  if (!['sys_inspect', 'service_status', 'container_inspect', 'k8s_inspect'].includes(tool)) return;
  try {
    const d = JSON.parse(output);
    if (d.tool !== tool || d.target !== target) return;
    const values: Point[] = [];
    const add = (key: Kind, label: unknown, n: unknown) => {
      const parsed = point.safeParse([key, label, n]);
      if (parsed.success)
        values.push([key, parsed.data[1], Math.round(parsed.data[2] * 100) / 100]);
    };
    if (tool === 'sys_inspect') {
      const r = d.resources;
      add('cpuPct', 'CPU', r?.cpuPercent);
      add('freeMemoryPct', 'RAM', pct(r?.availableMemoryBytes, r?.memoryBytes));
      for (const g of d.gpu ?? []) {
        add('gpuPct', g.id, g.utilizationPct);
        add('vramPct', g.id, pct(g.usedMiB, g.totalMiB));
        add('temperatureC', g.id, g.temperatureC);
      }
      for (const v of d.disks ?? []) {
        add('freeDiskPct', v.mount, pct(v.availableBytes, v.totalBytes));
        add('freeInodesPct', v.mount, pct(v.availableInodes, v.inodes));
      }
    } else if (tool === 'service_status') add('restarts', d.service, d.restarts);
    else if (tool === 'container_inspect') {
      add('restarts', d.name, d.restarts);
      add('containerMemoryPct', d.name, d.memoryPct);
    } else if (tool === 'k8s_inspect') {
      for (const item of d.items ?? [])
        for (const c of item.containers ?? [])
          add(
            'restarts',
            item.name + '/' + c.name + (item.uid ? '@' + item.uid.slice(0, 12) : ''),
            c.restarts,
          );
    }
    if (!values.length) return;
    const source = sourceKey(target, config, [
      tool,
      d.engine,
      d.context,
      d.namespace,
      ...(tool === 'container_inspect' ? [d.id] : []),
    ]);
    const sample: Sample = { source, at, values: values.slice(0, 24) };
    const matching = history.find(
      (old) =>
        old.source === source &&
        old.at < at &&
        old.values.some(([k, s]) =>
          sample.values.some(([kind, label]) => kind === k && label === s),
        ),
    );
    if (matching) {
      const same = matching.values.filter(([k, s]) =>
        sample.values.some(([kind, label]) => kind === k && label === s),
      );
      sample.previous = { incident: matching.incident, at: matching.at, values: same };
    }
    return sample;
  } catch {
    return;
  }
}

const labels: Record<Kind, string> = {
  cpuPct: 'uso de CPU',
  freeMemoryPct: 'RAM libre',
  freeDiskPct: 'espacio libre',
  freeInodesPct: 'inodos libres',
  gpuPct: 'uso de GPU',
  vramPct: 'VRAM usada',
  temperatureC: 'temperatura',
  restarts: 'reinicios',
  containerMemoryPct: 'memoria usada',
};
export function findings(sample: Sample) {
  return sample.values.map(([key, label, value]) => {
    const before = sample.previous?.values.find(([k, l]) => k === key && l === label)?.[2];
    const delta = before === undefined ? undefined : Math.round((value - before) * 100) / 100;
    const unit = key.endsWith('Pct') ? ' %' : key === 'temperatureC' ? ' °C' : '';
    const low = key.startsWith('free');
    const risk = low
      ? value <= 10
      : key === 'temperatureC'
        ? value >= 85
        : key === 'restarts'
          ? before === undefined && value >= 3
          : value >= 95;
    const change =
      delta !== undefined &&
      (key === 'restarts'
        ? delta > 0
        : low
          ? delta <= -10
          : key === 'temperatureC'
            ? delta >= 15
            : delta >= 20);
    const warning = risk ? 'umbral alcanzado' : change ? 'cambio a revisar' : undefined;
    return {
      key,
      label,
      value,
      before,
      delta,
      warning,
      description:
        `${label} · ${labels[key]} ${value}${unit}` +
        (before !== undefined
          ? ` (antes ${before}${unit}, ${delta! > 0 ? '+' : ''}${delta}${unit === ' %' ? ' pp' : unit})`
          : '') +
        (warning ? ' · ' + warning : ''),
    };
  });
}

/** Si una de las dos reservas de un volumen está en riesgo, mostrar también la
 * otra. ENOSPC no basta para decidir qué recurso se agotó. */
export function highlights(sample: Sample, includeBaseline = false) {
  const rows = findings(sample);
  const disk = (key: Kind) => key === 'freeDiskPct' || key === 'freeInodesPct';
  const volumes = new Set(rows.filter((r) => disk(r.key) && r.warning).map((r) => r.label));
  return rows.filter(
    (r) =>
      r.warning ||
      (disk(r.key) && volumes.has(r.label)) ||
      (includeBaseline && r.before !== undefined),
  );
}

const marker = '<!-- stratum-metrics-v1 ';
export function historyFooter(incident: Incident) {
  const unique = new Map<string, z.infer<typeof base>>();
  for (const entry of incident.entries) {
    const sample = entry.evidence?.sample;
    if (sample) {
      const { source, at, values } = sample;
      unique.set(entry.evidence!.id, { source, at, values });
    }
  }
  if (!unique.size) return '';
  return marker + JSON.stringify([...unique.values()]) + ' -->';
}

/** El índice está en el propio informe atómico. Validar de nuevo cada dato
 * local y no seguir enlaces. Una referencia histórica jamás es una E actual. */
export function readHistory(cwd: string, currentId: string): Past[] {
  const result: Past[] = [];
  try {
    const root = join(realpathSync(cwd), '.stratum'),
      dir = join(root, 'incidents');
    for (const d of [root, dir]) {
      const info = lstatSync(d);
      if (!info.isDirectory() || info.isSymbolicLink()) return [];
    }
    const files = readdirSync(dir).filter(
      (n) => n !== currentId + '.md' && /^inc_\d{8}_[a-f0-9]{16}\.md$/.test(n),
    );
    const recent = files
      .map((name) => {
        try {
          const path = join(dir, name),
            s = lstatSync(path);
          if (s.isFile() && !s.isSymbolicLink() && s.nlink === 1 && s.size <= 128 * 1024)
            return { path, name, time: s.mtimeMs };
        } catch {
          /* borrado concurrente */
        }
      })
      .filter((row) => !!row)
      .sort((a, b) => b.time - a.time)
      .slice(0, 40);
    for (const file of recent) {
      try {
        const last = readFileSync(file.path, 'utf8').trimEnd().split('\n').at(-1)!;
        if (!last.startsWith(marker) || !last.endsWith(' -->')) continue;
        const samples = z
          .array(base)
          .max(56)
          .parse(JSON.parse(last.slice(marker.length, -4)));
        for (const row of samples) result.push({ ...row, incident: file.name.slice(0, -3) });
      } catch {
        /* un informe dañado no impide medir */
      }
    }
  } catch {
    /* primera consulta o histórico inaccesible */
  }
  return result.sort((a, b) => b.at.localeCompare(a.at));
}
