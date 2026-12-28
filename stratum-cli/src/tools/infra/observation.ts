import { z } from 'zod';
import type { ToolContext, ToolDefinition, ToolResult } from '../../agent/types.js';
import type { StratumConfig } from '../../config/schema.js';
import { redactText } from '../../security/redact-output.js';
import { commandVeto } from '../guards.js';
import { sensitivePathNeedsConfirm, sensitivePathPreflight } from '../fs/sensitive.js';
import {
  ExecConnectError,
  ExecSpawnError,
  isHandedOver,
  type ExecOutcome,
} from '../exec/backend.js';
import { getExecBackend } from '../exec/router.js';
import { getExecAuditLog } from '../exec/runtime.js';
import { formatTarget, parseTarget, resolveTarget, type ExecutionTarget } from '../exec/target.js';
import { HostKeyError } from '../ssh/known-hosts.js';
import type { ObservationTool } from './names.js';

export const targetField = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .optional()
  .describe('local (default) or ssh:<inventory alias>.');
export const serviceField = z
  .string()
  .max(160)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/);
export type Platform = 'linux' | 'darwin' | 'win32';
export type Data = Record<string, unknown>;

/** La herramienta decide la orden fija. Ninguna acepta un comando como argumento. */
export interface Reader {
  target: string;
  local: boolean;
  signal: AbortSignal;
  cwd: string;
  config: StratumConfig;
  platform(signal?: AbortSignal): Promise<Platform>;
  command(
    script: string,
    options?: { windows?: boolean; allowFailure?: boolean; signal?: AbortSignal },
  ): Promise<ExecOutcome>;
}

function resolve(raw: string | undefined, ctx: ToolContext): ExecutionTarget {
  if (ctx.workspace)
    throw new Error('Infrastructure tools are unavailable in a confined workspace.');
  const parsed = parseTarget(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  if (parsed.target.kind === 'container') throw new Error('Expected local or ssh:<alias>.');
  const resolved = resolveTarget(parsed.target, ctx.config);
  if (!resolved.ok) throw new Error(resolved.error);
  return parsed.target;
}

export function asPlatform(value: string): Platform {
  if (value === 'linux' || value === 'Linux') return 'linux';
  if (value === 'darwin' || value === 'Darwin') return 'darwin';
  if (value === 'win32' || value === 'Windows_NT') return 'win32';
  throw new Error('Unsupported or unknown operating system.');
}

/** No incluir el mensaje de error de una consulta como si fuese evidencia. */
class ReadFailure extends Error {
  constructor(public readonly outcome: ExecOutcome) {
    super(
      outcome.status === 'exited'
        ? `Reader exited ${outcome.exitCode}: ${outcome.stderr.trim() || 'no usable data'}`
        : `Reader ${outcome.status}. Narrow the request or check the target.`,
    );
  }
}

function readerFor(target: ExecutionTarget, ctx: ToolContext): Reader {
  const local = target.kind === 'local';
  const label = formatTarget(target);
  const backend = getExecBackend(target.kind);
  const command: Reader['command'] = async (script, options = {}) => {
    const signal = options?.signal ?? ctx.signal;
    signal.throwIfAborted();
    const veto = commandVeto(script, ctx.config.tools.guardedCommands, label);
    if (veto) throw new Error(veto);
    const defaults = backend.defaults(target, ctx.config);
    const winSSH = !local && options.windows;
    const result = await backend.run(
      target,
      {
        command: winSSH ? 'powershell.exe -NoLogo -NoProfile -NonInteractive -Command -' : script,
        ...(winSSH ? { stdin: `& {\n${script.trim()}\n}\n\n` } : {}),
        timeoutMs: Math.min(defaults.timeoutMs, 20000),
        maxBytes: Math.min(defaults.maxBytes, 1024 * 1024),
        signal,
      },
      { ...ctx, jobs: undefined },
    );
    if (isHandedOver(result)) throw new Error('Observation cannot be a background job.');
    if (result.status !== 'exited' || (result.exitCode !== 0 && !options.allowFailure)) {
      throw new ReadFailure(result);
    }
    return result;
  };
  let platform: Platform | undefined;
  return {
    command,
    signal: ctx.signal,
    local,
    target: label,
    cwd: ctx.cwd,
    config: ctx.config,
    async platform(signal) {
      if (platform) return platform;
      if (local) return asPlatform(process.platform);
      const unix = await command('uname -s', { allowFailure: true, signal });
      if (unix.exitCode === 0) platform = asPlatform(unix.stdout.trim());
      else {
        const win = await command(
          'powershell.exe -NoProfile -NonInteractive -Command "[Environment]::OSVersion.Platform"',
          { signal },
        );
        platform = asPlatform(win.stdout.trim() === 'Win32NT' ? 'win32' : '');
      }
      return platform;
    },
  };
}

/** Redacción antes de recortar, también dentro de cadenas que después irán en JSON. */
export function cleanText(text: string, config: StratumConfig): string {
  const mask = (_match: string, prefix: string, value: string) => {
    const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : '';
    return prefix + quote + '[redacted: credential]' + quote;
  };
  // Cabeceras de varias palabras (incluidas las cookies separadas por ;),
  // cadenas entrecomilladas y credenciales cortas sin prefijo reconocible.
  const clean = redactText(text, config)
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\n' || c === '\t' ? c : ''))
    .replace(
      /(\b(?:authorization|cookie|set-cookie)["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\r\n"']+)/gi,
      mask,
    )
    .replace(
      /(\b(?:password|passwd|(?:client[_-]?)?secret|(?:(?:access|refresh)[_-]?)?token|api[_-]?key)["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\[redacted: [^\]\n]*\]|[^\s,;"'}]+)/gi,
      mask,
    )
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted: credential]@');
  return redactText(clean, config);
}

/** Redactar las cadenas por separado evita romper JSON con un PEM de varias líneas. */
function encode(data: Data, config: StratumConfig): string {
  return JSON.stringify(data, (_key, value: unknown) =>
    typeof value === 'string' ? cleanText(value, config) : value,
  );
}

function failed(error: unknown, ctx: ToolContext): ToolResult {
  return {
    ok: false,
    error: cleanText(error instanceof Error ? error.message : String(error), ctx.config).slice(
      0,
      900,
    ),
    recoverable: !(error instanceof HostKeyError) || error.recoverable,
    countsAsFailure: false,
    ...(error instanceof ReadFailure ? { executed: true } : {}),
  };
}

/**
 * Un intento, una fila de auditoría, también para consultas nativas sin shell.
 * Se registra el contrato tipado y el destino, nunca el contenido observado.
 */
export function observation<S extends z.ZodType<{ target?: string }, z.ZodTypeDef, unknown>>(
  name: ObservationTool,
  description: string,
  schema: S,
  collect: (input: z.output<S>, reader: Reader) => Promise<Data>,
): ToolDefinition {
  return {
    name,
    description,
    schema,
    timeout: 30000,
    structuredCancellation: true,
    preflight(params, ctx) {
      const parsed = schema.safeParse(params);
      if (!parsed.success)
        return {
          ok: false,
          error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          recoverable: true,
          countsAsFailure: false,
        };
      try {
        resolve(parsed.data.target, ctx);
        return name === 'log_query' ? sensitivePathPreflight(parsed.data, ctx) : null;
      } catch (error) {
        return failed(error, ctx);
      }
    },
    isDestructive(params, ctx) {
      const parsed = schema.safeParse(params);
      if (!parsed.success) return false;
      const target = parseTarget(parsed.data.target);
      return (
        (target.ok &&
          target.target.kind === 'ssh' &&
          ctx.config.ssh?.hosts[target.target.alias]?.confirmAll === true) ||
        (name === 'log_query' && sensitivePathNeedsConfirm(parsed.data, ctx))
      );
    },
    async execute(params, ctx) {
      const input = schema.parse(params) as z.output<S>;
      const target = resolve(input.target, ctx);
      const reader = readerFor(target, ctx);
      const start = Date.now();
      const timestamp = new Date(start).toISOString();
      let error: unknown;
      try {
        ctx.signal.throwIfAborted();
        const data = await collect(input, reader);
        ctx.signal.throwIfAborted();
        const output = encode(
          { tool: name, target: reader.target, timestamp, ...data },
          ctx.config,
        );
        if (output.length > 29500)
          throw new Error('Result too large. Request fewer entries or sections.');
        return { ok: true, output };
      } catch (err) {
        error = err;
        return failed(err, ctx);
      } finally {
        const outcome = error instanceof ReadFailure ? error.outcome : undefined;
        getExecAuditLog(ctx.config).write({
          timestamp,
          sessionId: ctx.sessionId,
          target: reader.target,
          ...(target.kind === 'ssh' ? { host: target.alias } : {}),
          command: name + ' ' + encode(input, ctx.config),
          status: ctx.signal.aborted
            ? 'cancelled'
            : error instanceof ExecConnectError || error instanceof HostKeyError
              ? 'connect_error'
              : error instanceof ExecSpawnError
                ? 'spawn_error'
                : (outcome?.status ?? 'exited'),
          exitCode: outcome ? outcome.exitCode : error ? 1 : 0,
          durationMs: Date.now() - start,
          truncated: outcome?.status === 'truncated',
        });
      }
    },
  };
}
