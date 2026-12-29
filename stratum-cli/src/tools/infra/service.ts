import { z } from 'zod';
import { shellQuote } from '../exec/backends/ssh.js';
import { observation, serviceField, targetField, type Data, type Reader } from './observation.js';

const schema = z
  .object({
    target: targetField,
    service: serviceField.describe(
      'Exact systemd unit, Windows service name or system launchd label.',
    ),
  })
  .strict();

type State = 'running' | 'stopped' | 'starting' | 'stopping' | 'failed' | 'not_found' | 'unknown';
const states: Record<string, State> = {
  running: 'running',
  active: 'running',
  stopped: 'stopped',
  inactive: 'stopped',
  'not running': 'stopped',
  'waiting for demand': 'stopped',
  exited: 'stopped',
  activating: 'starting',
  'start pending': 'starting',
  deactivating: 'stopping',
  'stop pending': 'stopping',
  failed: 'failed',
  'not-found': 'not_found',
};

function normalize(raw: string): State {
  return Object.hasOwn(states, raw.toLowerCase()) ? states[raw.toLowerCase()]! : 'unknown';
}

export function parseSystemd(text: string): Data {
  const values = new Map(
    text
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const i = line.indexOf('=');
        return [line.slice(0, i), line.slice(i + 1)] as const;
      }),
  );
  const raw = values.get('LoadState') === 'not-found' ? 'not-found' : values.get('ActiveState');
  if (!raw) throw new Error('systemd did not return a unit state.');
  return {
    manager: 'systemd',
    state: normalize(raw),
    raw,
    detail: values.get('SubState') ?? null,
    pid: Number(values.get('MainPID')) || null,
    result: values.get('Result') || null,
    since: values.get('StateChangeTimestamp') || null,
    restarts: values.has('NRestarts') ? Number(values.get('NRestarts')) : null,
    ...(values.get('InvocationID') ? { invocation: values.get('InvocationID') } : {}),
  };
}

export function parseLaunchd(text: string): Data {
  const raw = /^\s*state = (.+)$/m.exec(text)?.[1]?.trim();
  if (!raw) throw new Error('launchd did not return a job state.');
  return {
    manager: 'launchd',
    state: normalize(raw),
    raw,
    pid: Number(/^\s*pid = (\d+)/m.exec(text)?.[1]) || null,
    lastExitCode: /^\s*last exit code = (.+)$/m.exec(text)?.[1]?.trim() ?? null,
  };
}

async function serviceState({ service }: z.output<typeof schema>, reader: Reader): Promise<Data> {
  const platform = await reader.platform();
  if (platform === 'win32') {
    // Solo identificadores, sin comodines ni metacaracteres WQL.
    const { stdout } = await reader.command(
      `$ErrorActionPreference='Stop'
      $s=Get-CimInstance Win32_Service -Filter "Name='${service}'"
      if ($s) { ConvertTo-Json -Compress -InputObject @{raw=$s.State; pid=$s.ProcessId; startMode=$s.StartMode; exitCode=$s.ExitCode} }
      else { '{"raw":"not-found"}' }`,
      { windows: true },
    );
    const data = JSON.parse(stdout) as { raw: string; pid?: number };
    return {
      service,
      manager: 'windows',
      ...data,
      pid: data.pid || null,
      state: normalize(data.raw),
    };
  }
  if (platform === 'darwin') {
    // launchctl print también vuelca el entorno. En el destino solo salen los tres campos.
    const out =
      await reader.command(`v=$(launchctl print ${shellQuote('system/' + service)} 2>&1) || {
      case "$v" in *'Could not find service'*) echo not-found; exit 0;; *) exit 1;; esac; }
      printf '%s\\n' "$v" | grep -E '^[[:space:]]*(state|pid|last exit code) = '`);
    if (out.stdout.trim() === 'not-found')
      return { service, manager: 'launchd', state: 'not_found', raw: 'not-found', pid: null };
    return { service, ...parseLaunchd(out.stdout) };
  }
  const out = await reader.command(
    `LC_ALL=C systemctl show --no-pager --property=LoadState,ActiveState,SubState,MainPID,Result,NRestarts,StateChangeTimestamp${reader.verifying ? ',InvocationID' : ''} -- ${shellQuote(service)}`,
    { allowFailure: true },
  );
  if (out.exitCode !== 0 && !/^LoadState=not-found\s*$/m.test(out.stdout)) {
    throw new Error(out.stderr.trim() || 'systemctl unavailable or access denied.');
  }
  return { service, ...parseSystemd(out.stdout) };
}

export const serviceStatusTool = observation(
  'service_status',
  'Inspect one service without changing it. Reports normalized state, manager state, PID and available failure details.',
  schema,
  serviceState,
);
