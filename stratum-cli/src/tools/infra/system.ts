import { z } from 'zod';
import { inspectGpu } from './gpu.js';
import { observation, targetField, type Data, type Platform, type Reader } from './observation.js';

const sections = ['resources', 'disks', 'processes', 'listeners'] as const;
const inspectSchema = z
  .object({
    target: targetField,
    sections: z
      .array(z.enum([...sections, 'gpu', 'platform']))
      .min(1)
      .max(6)
      .optional()
      .describe(
        'Default: resources, disks, processes, listeners. Request gpu for VRAM, load, temperature and power. Use platform alone to identify only the operating system.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(30)
      .default(8)
      .describe('Max processes per ranking and listening sockets.'),
  })
  .strict();
type Inspect = z.infer<typeof inspectSchema>;

interface ProcessRow {
  pid: number;
  name: string;
  cpuPercent: number | null;
  rssBytes: number;
}
interface SocketRow {
  protocol: string;
  address: string;
  port: number;
  pid: number | null;
}
interface DiskRow {
  mount: string;
  totalBytes: number;
  availableBytes: number;
  inodes: number | null;
  availableInodes: number | null;
}

function processes(rows: ProcessRow[], limit: number) {
  return {
    byCpu: rows
      .filter((p) => p.cpuPercent !== null)
      .sort((a, b) => b.cpuPercent! - a.cpuPercent!)
      .slice(0, limit),
    byRss: [...rows].sort((a, b) => b.rssBytes - a.rssBytes).slice(0, limit),
  };
}

// Las secciones son fijas. No se piden argumentos de procesos ni variables de entorno.
function windowsScript(want: Set<string>, limit: number): string {
  const commands = ['$ErrorActionPreference = "Stop"; $data = @{}; $warnings = @()'];
  const section = (name: string, command: string) => {
    if (want.has(name))
      commands.push(`try { ${command} } catch { $warnings += "${name} unavailable" }`);
  };
  section(
    'resources',
    `
    $os = Get-CimInstance Win32_OperatingSystem
    $cpu = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction SilentlyContinue
    $data.resources = @{
      cpuCount = [Environment]::ProcessorCount
      cpuPercent = $cpu.PercentProcessorTime
      loadAverage = $null
      uptimeSeconds = [math]::Floor(((Get-Date) - $os.LastBootUpTime).TotalSeconds)
      memoryBytes = [long]$os.TotalVisibleMemorySize * 1024
      availableMemoryBytes = [long]$os.FreePhysicalMemory * 1024
    }`,
  );
  section(
    'disks',
    `
    $data.disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
      @{mount=$_.DeviceID; totalBytes=$_.Size; availableBytes=$_.FreeSpace; inodes=$null; availableInodes=$null}
    })`,
  );
  section(
    'processes',
    `
    $rows = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.IDProcess -gt 0 } | ForEach-Object {
      [pscustomobject]@{pid=$_.IDProcess; name=$_.Name; cpuPercent=$_.PercentProcessorTime; rssBytes=$_.WorkingSet}
    })
    $data.processes = @{
      byCpu = @($rows | Sort-Object cpuPercent -Descending | Select-Object -First ${limit})
      byRss = @($rows | Sort-Object rssBytes -Descending | Select-Object -First ${limit})
    }`,
  );
  section(
    'listeners',
    `
    $rows = @(Get-NetTCPConnection -State Listen | Sort-Object LocalPort)
    $data.listenerCount = $rows.Count
    $data.listeners = @($rows | Select-Object -First ${limit} | ForEach-Object {
      @{protocol='tcp'; address=$_.LocalAddress; port=$_.LocalPort; pid=$_.OwningProcess}
    })`,
  );
  commands.push('$data.warnings = $warnings; ConvertTo-Json -InputObject $data -Depth 5 -Compress');
  return commands.join('\n');
}

function unixScript(want: Set<string>, mac: boolean): string {
  const commands = ['export LC_ALL=C'];
  const emit = (key: string, command: string) =>
    commands.push(`echo __stratum_${key}__; ${command}`);
  if (want.has('resources')) {
    if (mac) {
      emit('boot', 'sysctl -n kern.boottime; date +%s');
      emit('cpu', 'sysctl -n hw.logicalcpu');
      emit('load', 'sysctl -n vm.loadavg');
      emit('memory', 'sysctl -n hw.memsize; vm_stat');
    } else {
      emit('boot', 'cat /proc/uptime');
      emit('load', 'cat /proc/loadavg');
      emit('memory', 'cat /proc/meminfo');
      emit(
        'cpu',
        `grep -c '^cpu[0-9]' /proc/stat; head -n 1 /proc/stat; sleep 0.2; head -n 1 /proc/stat`,
      );
    }
  }
  if (want.has('disks')) {
    emit('disks', mac ? 'df -kPi -l' : 'df -Pk -l');
    if (!mac) emit('inodes', 'df -Pi -l');
  }
  if (want.has('processes')) emit('processes', 'ps -A -o pid=,pcpu=,rss=,comm=');
  if (want.has('listeners')) {
    emit(
      'listeners',
      mac ? 'lsof -nP -iTCP -sTCP:LISTEN || echo unavailable' : 'ss -H -ltnp || echo unavailable',
    );
  }
  commands.push('echo __stratum_end__');
  return commands.join('\n');
}

function sectionsOf(raw: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let rows: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const key = /^__stratum_(\w+)__$/.exec(line)?.[1];
    if (key) {
      rows = [];
      out.set(key, rows);
    } else if (line.trim()) rows.push(line.trim());
  }
  if (!out.has('end')) throw new Error('Incomplete system snapshot.');
  return out;
}

function percentCpu(lines: string[]): number | null {
  const ticks = lines.slice(1).map((l) => l.split(/\s+/).slice(1, 9).map(Number));
  if (ticks.length !== 2 || ticks.some((a) => a.length < 4)) return null;
  const delta = ticks[1]!.map((n, i) => n - ticks[0]![i]!);
  const total = delta.reduce((a, b) => a + b, 0);
  return total > 0
    ? Math.max(0, Math.round(1000 * (1 - (delta[3]! + (delta[4] ?? 0)) / total)) / 10)
    : null;
}

function resources(parts: Map<string, string[]>, mac: boolean) {
  const boot = parts.get('boot') ?? [];
  const memory = (parts.get('memory') ?? []).join('\n');
  const cpu = parts.get('cpu') ?? [];
  const load = parts
    .get('load')?.[0]
    ?.match(/[\d.]+/g)
    ?.slice(0, 3)
    .map(Number);
  const kb = (name: string) => {
    const n = new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(memory)?.[1];
    return n ? Number(n) * 1024 : null;
  };
  const pageSize = /page size of (\d+)/i.exec(memory)?.[1];
  const freePages = /Pages free:\s+(\d+)/.exec(memory)?.[1];
  const up = mac
    ? Number(boot[1]) - Number(/sec\s*=\s*(\d+)/.exec(boot[0] ?? '')?.[1])
    : Number(boot[0]?.split(' ')[0]);
  return {
    cpuCount: Number(cpu[0]) || null,
    cpuPercent: mac ? null : percentCpu(cpu),
    loadAverage: load?.length === 3 ? load : null,
    uptimeSeconds: Number.isFinite(up) ? Math.floor(up) : null,
    memoryBytes: mac ? Number(memory.split('\n')[0]) || null : kb('MemTotal'),
    availableMemoryBytes: mac ? null : kb('MemAvailable'),
    ...(mac
      ? { freeMemoryBytes: pageSize && freePages ? Number(pageSize) * Number(freePages) : null }
      : {}),
  };
}

function disks(parts: Map<string, string[]>, mac: boolean): DiskRow[] {
  const out: DiskRow[] = [];
  const inodes = new Map<string, string[]>();
  for (const l of parts.get('inodes')?.slice(1) ?? []) {
    const a = l.split(/\s+/);
    inodes.set(a.slice(5).join(' '), a);
  }
  for (const l of parts.get('disks')?.slice(1) ?? []) {
    const a = l.split(/\s+/);
    const mount = a.slice(mac ? 8 : 5).join(' ');
    if (!mount || !Number.isFinite(Number(a[1])) || !Number.isFinite(Number(a[3]))) continue;
    if (/^\/(?:proc|sys|dev)(?:\/|$)/.test(mount) || mount.startsWith('/run/')) continue;
    const i = inodes.get(mount);
    const free = Number(mac ? a[6] : i?.[3]);
    const total = mac ? Number(a[5]) + free : Number(i?.[1]);
    out.push({
      mount: mount.slice(0, 200),
      totalBytes: Number(a[1]) * 1024,
      availableBytes: Number(a[3]) * 1024,
      inodes: total || null,
      availableInodes: total && Number.isFinite(free) ? free : null,
    });
  }
  // Mantener los volúmenes agotados incluso en hosts con decenas de montajes.
  const exhausted = (d: DiskRow) => Number(d.availableBytes === 0 || d.availableInodes === 0);
  return out.sort((a, b) => exhausted(b) - exhausted(a));
}

function listener(line: string, mac: boolean): SocketRow | null {
  const addr = mac ? /TCP\s+(\S+)\s+\(LISTEN\)/.exec(line)?.[1] : line.split(/\s+/)[3];
  const endpoint = addr && /^(.+):(\d+)$/.exec(addr);
  if (!endpoint) return null;
  const pid = mac ? line.split(/\s+/)[1] : /pid=(\d+)/.exec(line)?.[1];
  return {
    protocol: 'tcp',
    address: endpoint[1]!.replace(/^\[|\]$/g, ''),
    port: Number(endpoint[2]),
    pid: Number(pid) || null,
  };
}

export function parseUnixSystem(text: string, platform: Platform, limit: number): Data {
  const mac = platform === 'darwin';
  const parts = sectionsOf(text);
  const data: Data = {};
  const warnings: string[] = [];
  if (parts.has('cpu')) {
    const snapshot = resources(parts, mac);
    if (!snapshot.memoryBytes && !snapshot.cpuCount) warnings.push('resources unavailable');
    else data.resources = snapshot;
  }
  if (parts.has('disks')) {
    const list = disks(parts, mac);
    if (!list.length) warnings.push('disks unavailable');
    else data.disks = list.slice(0, 30);
    if (list.length > 30) warnings.push(`Showing 30 of ${list.length} filesystems`);
  }
  if (parts.has('processes')) {
    const rows: ProcessRow[] = [];
    for (const row of parts.get('processes')!) {
      const match = /^(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(row);
      if (match)
        rows.push({
          pid: Number(match[1]),
          cpuPercent: Number(match[2]),
          rssBytes: Number(match[3]) * 1024,
          name: match[4]!.slice(0, 100),
        });
    }
    if (!rows.length) warnings.push('processes unavailable');
    else data.processes = processes(rows, limit);
  }
  if (parts.has('listeners')) {
    const lines = parts.get('listeners')!;
    const sockets = lines.map((l) => listener(l, mac)).filter((s): s is SocketRow => s !== null);
    if (lines.includes('unavailable') || (lines.length && !sockets.length))
      warnings.push('listeners unavailable');
    else {
      data.listenerCount = sockets.length;
      data.listeners = sockets.slice(0, limit);
    }
  }
  return { ...data, warnings };
}

async function inspect(input: Inspect, reader: Reader): Promise<Data> {
  const platform = await reader.platform();
  const want = new Set<string>(input.sections ?? sections);
  want.delete('platform');
  if (!want.size) return { platform };
  const gpu = want.delete('gpu');
  const windows = platform === 'win32';
  const script = windows
    ? windowsScript(want, input.limit)
    : unixScript(want, platform === 'darwin');
  const { stdout } = want.size ? await reader.command(script, { windows }) : { stdout: '' };
  const result: Data = !want.size
    ? { warnings: [] }
    : windows
      ? (JSON.parse(stdout) as Data)
      : parseUnixSystem(stdout, platform, input.limit);
  if (gpu) {
    const devices = await inspectGpu(reader, platform);
    if (devices.length) result.gpu = devices;
    else
      (result.warnings as string[]).push(
        'GPU unavailable. Check nvidia-smi or Linux amdgpu telemetry.',
      );
  }
  if (!want.size && !result.gpu)
    throw new Error('GPU unavailable. Check nvidia-smi or Linux amdgpu telemetry.');
  if (!result.gpu && ![...want].some((k) => result[k] !== undefined)) {
    throw new Error('No requested section available. Check system tools and permissions.');
  }
  // El espacio y los inodos se agotan de forma independiente. Un dato
  // ausente no equivale a cero, en especial en volúmenes Windows.
  for (const disk of (result.disks ?? []) as DiskRow[]) {
    if (disk.availableBytes === 0)
      (result.warnings as string[]).push(`${disk.mount}: no free bytes`);
    if (disk.availableInodes === 0)
      (result.warnings as string[]).push(`${disk.mount}: no free inodes`);
  }
  return { platform, ...result };
}

export const sysInspectTool = observation(
  'sys_inspect',
  'Read host CPU, load, uptime, memory, disk space and inodes, top CPU/RSS processes and listening TCP ports. Request gpu explicitly for GPU/VRAM. Missing metrics are unknown.',
  inspectSchema,
  inspect,
);
