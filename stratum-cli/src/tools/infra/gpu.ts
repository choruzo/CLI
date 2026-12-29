import type { Platform, Reader } from './observation.js';

interface Gpu {
  id: string;
  name: string;
  usedMiB: number | null;
  totalMiB: number | null;
  utilizationPct: number | null;
  temperatureC: number | null;
  watts: number | null;
}

function metric(value: string | undefined, divisor = 1): number | null {
  if (!value || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  return Math.round((Number(value) / divisor) * 100) / 100;
}

const nvidia =
  'nvidia-smi --query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw --format=csv,noheader,nounits';

// Los controladores amdgpu de Linux exponen estas métricas sin instalar ROCm.
// Se leen atributos fijos de sysfs. Nunca se accede a la memoria de la GPU.
const amd = `
for card in /sys/class/drm/card[0-9]*; do
  d="$card/device"
  [ -r "$d/vendor" ] && [ "$(cat "$d/vendor")" = 0x1002 ] && [ -r "$d/mem_info_vram_total" ] || continue
  for hw in "$d"/hwmon/hwmon*; do
    printf 'amd,%s,%s,%s,%s,%s,%s\\n' "$(basename "$card")" "$(cat "$d/mem_info_vram_used" 2>/dev/null)" "$(cat "$d/mem_info_vram_total")" "$(cat "$d/gpu_busy_percent" 2>/dev/null)" "$(cat "$hw/temp1_input" 2>/dev/null)" "$(cat "$hw/power1_average" 2>/dev/null)"
    break
  done
done`;

export function parseGpu(text: string): Gpu[] {
  const devices: Gpu[] = [];
  for (const line of text.trim().split(/\r?\n/)) {
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length !== 7) continue;
    const [index, name, used, total, busy, temp, power] = parts;
    const isAmd = index === 'amd' && /^card\d+$/.test(name!);
    if (!isAmd && !/^\d+$/.test(index!)) continue;
    const unit = isAmd ? 1024 * 1024 : 1;
    devices.push({
      id: isAmd ? 'amd-' + name : 'nvidia-' + index,
      name: isAmd ? 'AMD ' + name : name!.slice(0, 100),
      usedMiB: metric(used, unit),
      totalMiB: metric(total, unit),
      utilizationPct: metric(busy),
      temperatureC: metric(temp, isAmd ? 1000 : 1),
      watts: metric(power, isAmd ? 1000000 : 1),
    });
  }
  return devices.slice(0, 16);
}

export async function inspectGpu(reader: Reader, platform: Platform): Promise<Gpu[]> {
  const windows = platform === 'win32';
  const command = windows
    ? `if (Get-Command nvidia-smi.exe -CommandType Application -ErrorAction SilentlyContinue) { ${nvidia} }`
    : `if command -v nvidia-smi >/dev/null 2>&1; then ${nvidia}; fi${platform === 'linux' ? amd : ''}`;
  const { stdout } = await reader.command(command, { windows, allowFailure: true });
  return parseGpu(stdout);
}
