import { join } from 'node:path';
import { registerMarkdown } from './resources.js';
/**
 * `PluginHost` (PL1): los plugins cargados en una sesión y sus hooks. Es lo
 * único que el runtime ve de ellos: el dispatcher le pide vetos y anotaciones,
 * el agente le pasa sus eventos y quien aloja la sesión le avisa del principio
 * y el final.
 *
 * Reglas (`CLI-DOC/Plugins-Implementacion.md` §2–§3):
 * - `tool.before` **falla cerrado**: si lanza, vence `hookTimeoutMs` o se agota
 *   el tope del lote (`batchTimeoutMs`), la llamada se veta. Corre en secuencia,
 *   en orden de carga, y serializado con un mutex entre subagentes.
 * - Los demás hooks **fallan abierto**: el error se registra y se sigue; tres
 *   seguidos dan de baja ese handler para la sesión.
 * - Ningún hook recibe un objeto que el runtime vaya a leer después: todo llega
 *   clonado (y los argumentos de `tool.before`, congelados).
 * - Un plazo vencido deja de **esperar**, no detiene el handler (no hay sandbox):
 *   su resultado tardío se descarta.
 */
import { cleanPluginText, Contributions } from './extensions.js';
import type { ExtraRedaction } from '../security/redact-output.js';
import type { ToolRegistry } from '../tools/registry.js';
import { interactiveCommand, safeContent, type CommandDisplay } from './presentation.js';
import type { PluginUI, PanelContent, CommandResult } from './api.js';
import type { AgentEvent } from '../agent/events.js';
import { Mutex, untilAborted } from '../agent/concurrency.js';
import { getLogger } from '../logging/index.js';
import {
  PLUGIN_API_VERSION,
  type PluginAPI,
  type PluginAgentRef,
  type PluginHookName,
  type PluginHooks,
  type SessionEndInfo,
  type SessionStartInfo,
  type StratumPlugin,
  type ToolAfterInfo,
  type ToolCallInfo,
} from './api.js';
import type { PluginSkip, PluginSource } from './discover.js';

const log = getLogger('plugins');

/** Fallos seguidos de un handler de notificación antes de darlo de baja. */
export const NOTIFY_FAILURE_LIMIT = 3;
/** Notificaciones en cola por handler antes de descartar (un `text_delta` por token suma rápido). */
export const MAX_QUEUED_NOTIFICATIONS = 1_000;
/** Tope del motivo de un veto: va al modelo. */
const MAX_REASON_CHARS = 2_000;

export interface PluginLimits {
  hookTimeoutMs: number;
  setupTimeoutMs: number;
  batchTimeoutMs: number;
}

export const DEFAULT_PLUGIN_LIMITS: PluginLimits = {
  hookTimeoutMs: 5_000,
  setupTimeoutMs: 10_000,
  batchTimeoutMs: 15_000,
};

export interface PluginHostContext {
  cwd: string;
  worktree: string;
  version: string;
  redactions?: readonly ExtraRedaction[];
}

interface Registration<K extends PluginHookName> {
  pluginId: string;
  handler: PluginHooks[K];
  failures: number;
  disabled: boolean;
  /** Entrega en orden de las notificaciones de este handler. */
  queue: Promise<void>;
  /** Notificaciones en cola (tope `MAX_QUEUED_NOTIFICATIONS`). */
  pending: number;
  /** Se está descartando por cola llena (para avisar una sola vez). */
  dropping: boolean;
}

type Registry = { [K in PluginHookName]: Registration<K>[] };

export interface LoadedPluginInfo {
  id: string;
  source: PluginSource;
  entry: string;
  hooks: Partial<Record<PluginHookName, number>>;
  tools?: string[];
  commands?: string[];
  panels?: string[];
  setupMs?: number;
  lastActivity?: string;
  lastError?: string;
  suspended?: boolean;
}

export interface DisabledHook {
  id: string;
  hook: PluginHookName;
  reason: string;
}

export interface PluginReport {
  /** `false` con `--no-plugins` o `plugins.enabled: false`. */
  enabled: boolean;
  loaded: LoadedPluginInfo[];
  skipped: PluginSkip[];
  disabledHooks: DisabledHook[];
}

/** Una llamada que el dispatcher somete a `tool.before`. */
export interface VetoRequest {
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  agent: PluginAgentRef;
  sessionId?: string;
}

export interface PluginVeto {
  /** Plugin que vetó; `null` si fue el tope del lote. */
  pluginId: string | null;
  /** Texto para el modelo, sin redactar todavía (lo redacta el dispatcher). */
  reason: string;
}

type Outcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'error'; err: unknown }
  | { kind: 'timeout' }
  | { kind: 'aborted' };

/**
 * Corre `fn` con un plazo y la señal del turno. Le pasa una señal propia que se
 * aborta en cualquiera de los dos casos; el resultado tardío se descarta.
 */
async function bounded<T>(
  fn: (signal: AbortSignal) => T | Promise<T>,
  timeoutMs: number,
  parent?: AbortSignal,
): Promise<Outcome<T>> {
  if (parent?.aborted) return { kind: 'aborted' };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<Outcome<T>>((resolve) => {
    timer = setTimeout(
      () => {
        controller.abort(new Error('plugin hook timed out'));
        resolve({ kind: 'timeout' });
      },
      Math.max(0, timeoutMs),
    );
    if (parent) {
      onAbort = () => {
        controller.abort(parent.reason);
        resolve({ kind: 'aborted' });
      };
      parent.addEventListener('abort', onAbort, { once: true });
    }
  });
  const run = (async (): Promise<Outcome<T>> => {
    try {
      return { kind: 'ok', value: await fn(controller.signal) };
    } catch (err) {
      return { kind: 'error', err };
    }
  })();
  try {
    return await Promise.race([run, stop]);
  } finally {
    clearTimeout(timer);
    if (parent && onAbort) parent.removeEventListener('abort', onAbort);
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** Copia que el plugin puede tocar sin que el runtime lo note. `undefined` si no se puede clonar. */
function cloneForPlugin<T>(value: T): T | undefined {
  try {
    return structuredClone(value);
  } catch {
    return undefined;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clip(text: string): string {
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS)}…` : text;
}

export class PluginHost {
  private readonly folders = new Map<string, string>();
  private readonly suspended = new Set<string>();
  private readonly byPlugin = new Map<string, Contributions>();
  get resourceRoots() {
    return Array.from(this.folders)
      .filter(([id]) => !this.suspended.has(id))
      .map(([, root]) => root);
  }
  private get active() {
    return this.contributions.filter(
      (c) => this.byPlugin.get(c.id) !== c || !this.suspended.has(c.id),
    );
  }
  setEnabled(id: string, enabled: boolean, registry: ToolRegistry) {
    if (this.disposed || this.running) throw new Error('Espera al final del turno.');
    const contribution = this.byPlugin.get(id);
    if (!contribution) throw new Error('Plugin no cargado: ' + id);
    if (enabled === !this.suspended.has(id)) return;
    if (enabled) {
      this.suspended.delete(id);
      contribution.install(registry);
    } else {
      this.suspended.add(id);
      contribution.uninstall(registry);
    }
  }
  releaseProject?: () => void;
  projectFingerprint?: string;
  temporaryTrust?: string;
  /** Intercambia registros entre turnos. Los callbacks conservan su enlace
   * con el host vivo hasta que se retira esa generación. */
  async replace(next: PluginHost, registry: ToolRegistry, target?: string) {
    if (next === this) throw new Error('La recarga necesita una generación nueva.');
    if (this.disposed || this.running) {
      await next.dispose('discarded');
      throw new Error('Espera al final del turno.');
    }
    const keep = new Set<string>();
    const selected = (id: string) => (!target || id === target) && !keep.has(id);
    if (target && next.isLoaded(target)) {
      const incoming = next.byPlugin.get(target)!;
      const conflict = [...incoming.commands.keys()].find((name) =>
        this.contributions.some((c) => c !== this.byPlugin.get(target) && c.commands.has(name)),
      );
      if (conflict) {
        await next.dispose('discarded');
        const reason = 'Comando ya registrado: ' + conflict;
        this.noteSkipped({ source: next.loaded[0]!.source, id: target, reason });
        throw new Error('Se conserva la versión anterior. ' + reason);
      }
    }
    const failed = this.loaded.filter(
      (p) =>
        selected(p.id) &&
        !next.isLoaded(p.id) &&
        (target ||
          next.skipped.some(
            (e) =>
              (e.entry === p.entry || e.id === p.id) && e.reason !== 'desactivado en la config',
          )),
    );
    if (
      (target && !next.isLoaded(target)) ||
      (failed.length && this.projectFingerprint === next.projectFingerprint)
    ) {
      const rest = target
        ? this.skipped.filter(
            (p) => p.id !== target && p.entry !== this.loaded.find((p) => p.id === target)?.entry,
          )
        : [];
      this.skipped.splice(0, this.skipped.length, ...next.skipped, ...rest);
      await next.dispose('discarded');
      throw new Error(
        'Se conserva la versión anterior. ' +
          (this.report().skipped[0]?.reason ?? 'No se encontró el plugin ' + target),
      );
    }
    // Si cambia la confianza de proyecto no se puede restaurar el lote entero.
    // Conserva solo las versiones globales que fallaron de forma independiente.
    for (const p of failed) if (p.source !== 'project') keep.add(p.id);
    const retired = new PluginHost(this.limits, this.ctx);
    retired.sessionInfo = this.sessionInfo;
    const replace = <T>(current: T[], fresh: T[], take: (t: T) => boolean, old?: T[]) => {
      const pos = current.findIndex(take);
      const kept = current.filter((item) => !take(item));
      old?.push(...current.filter(take));
      kept.splice(pos < 0 ? kept.length : pos, 0, ...fresh);
      current.splice(0, current.length, ...kept);
    };
    const remove = (c: Contributions) => (this.byPlugin.get(c.id) === c ? selected(c.id) : !target);
    for (const c of this.contributions) if (remove(c)) c.uninstall(registry);
    replace(this.contributions, next.contributions, remove);
    replace(this.loaded, next.loaded, (p) => selected(p.id), retired.loaded);
    replace(
      this.skipped,
      next.skipped,
      (p) => !target || p.id === target || p.entry === next.loaded[0]?.entry,
    );
    replace(this.disabledHooks, [], (p) => selected(p.id));
    for (const p of retired.loaded) {
      const link = this.links.get(p.id);
      if (link) link.alive = false;
      this.links.delete(p.id);
      this.folders.delete(p.id);
      this.byPlugin.delete(p.id);
      if (this.suspended.has(p.id)) retired.suspended.add(p.id);
    }
    for (const [id, link] of next.links) {
      link.owner = this;
      this.links.set(id, link);
    }
    for (const [id, root] of next.folders) this.folders.set(id, root);
    for (const [id, c] of next.byPlugin) {
      this.byPlugin.set(id, c);
      if (!this.suspended.has(id)) c.install(registry);
    }
    for (const key of Object.keys(this.hooks) as PluginHookName[]) {
      replace<Registration<PluginHookName>>(
        this.hooks[key],
        next.hooks[key],
        (r) => selected(r.pluginId),
        retired.hooks[key],
      );
    }
    if (!target) {
      retired.releaseProject = this.releaseProject;
      this.releaseProject = next.releaseProject;
      this.projectFingerprint = next.projectFingerprint;
      this.temporaryTrust = next.temporaryTrust;
      this.enabled = next.enabled;
      this.limits = next.limits;
    }
    this.notices.push(...next.takeNotices());
    this.setRunning(false);
    const start = this.sessionInfo;
    if (start)
      for (const reg of next.hooks['session.start'])
        this.enqueue('session.start', reg, () => reg.handler(Object.freeze({ ...start })));
    await retired.dispose('reloaded');
  }
  /** Comandos sueltos. Proyecto > usuario > paquete, sin ocupar nombres nativos. */
  addTemplates(dir: string, scope: 'user' | 'project') {
    const warn = (message: string) =>
      this.noteSkipped({
        source: scope === 'project' ? 'project' : 'directory',
        entry: dir,
        reason: message,
      });
    const c = new Contributions(scope, this.clean, warn);
    registerMarkdown(dir, c.api, warn);
    c.seal();
    if (!c.commands.size) return;
    for (const name of c.commands.keys()) {
      for (const old of this.contributions) old.commands.delete(name);
      for (const p of this.loaded)
        if (p.commands) p.commands = p.commands.filter((key) => key !== name);
    }
    this.contributions.push(c);
  }
  private readonly hooks: Registry = {
    'compaction.context': [],
    'tool.before': [],
    'tool.after': [],
    event: [],
    'session.start': [],
    'session.end': [],
  };
  private readonly contributions: Contributions[] = [];
  private readonly notices: string[] = [];
  private idleListener?: (message: string) => void;
  private running = false;
  private clean = (value: string, limit?: number) =>
    cleanPluginText(value, this.ctx.redactions, limit);

  private announce(id: string, message: string): void {
    if (this.disposed || this.suspended.has(id) || typeof message !== 'string') return;
    const text = 'plugin:' + id + ': ' + this.clean(message, 1000);
    if (!this.running && this.idleListener) this.idleListener(text);
    else if (this.notices.length < 50) this.notices.push(text);
  }
  onNotice(listener: (message: string) => void): () => void {
    this.idleListener = listener;
    if (!this.running) this.takeNotices().forEach(listener);
    return () => {
      if (this.idleListener === listener) this.idleListener = undefined;
    };
  }
  setRunning(value: boolean): void {
    this.running = value;
    if (!value && this.idleListener) this.takeNotices().forEach(this.idleListener);
  }
  takeNotices(): string[] {
    return this.notices.splice(0);
  }
  registerTools(registry: ToolRegistry): void {
    for (const contribution of this.active) contribution.install(registry);
  }
  promptBlocks(): string {
    return this.active
      .map((c) => c.block)
      .filter(Boolean)
      .join('\n\n');
  }
  commands() {
    return this.active.flatMap((c) =>
      Array.from(c.commands, ([name, cmd]) => ({
        name,
        plugin: c.id,
        description: cmd.description + ' (plugin ' + c.id + ')',
        hasArgs: false,
      })),
    );
  }
  private record(id: string, name: string, start: number, outcome: Outcome<unknown>) {
    const plugin = this.loaded.find((p) => p.id === id);
    if (!plugin || outcome.kind === 'aborted') return;
    plugin.lastActivity = `${name} · ${Date.now() - start} ms`;
    if (outcome.kind === 'error' || outcome.kind === 'timeout') {
      plugin.lastError =
        name +
        ' · ' +
        (outcome.kind === 'error'
          ? this.clean(errorText(outcome.err), 300)
          : 'Tiempo de espera agotado');
    }
  }

  panels() {
    const seen = new Set(['git', 'context', 'agents', 'jobs', 'sessions']);
    return this.active.flatMap((c) =>
      Array.from(c.panels.values(), (panel) => {
        const id = seen.has(panel.id) ? c.id + '.' + panel.id : panel.id;
        seen.add(id);
        return {
          id,
          title: panel.title,
          plugin: c.id,
          refreshInterval: panel.refreshInterval,
          render: async (signal: AbortSignal): Promise<PanelContent> => {
            if (this.disposed || !this.active.includes(c) || signal.aborted)
              return { type: 'text', text: '' };
            const start = Date.now();
            const result = await bounded(
              (s) =>
                panel.render({
                  signal: s,
                  cwd: this.ctx.cwd,
                  sessionId: this.sessionInfo?.sessionId,
                  log: getLogger('plugin.' + c.id),
                }),
              this.limits.hookTimeoutMs,
              signal,
            );
            if (this.byPlugin.get(c.id) === c) this.record(c.id, 'panel ' + id, start, result);
            if (result.kind === 'ok') {
              try {
                return safeContent(result.value, this.clean);
              } catch {
                return { type: 'text', text: 'Contenido de panel inválido' };
              }
            }
            return {
              type: 'text',
              text:
                result.kind === 'error'
                  ? this.clean(errorText(result.err), 300)
                  : result.kind === 'timeout'
                    ? 'Tiempo de espera agotado'
                    : '',
            };
          },
        };
      }),
    );
  }

  async runCommand(
    name: string,
    args: string,
    signal?: AbortSignal,
    display?: CommandDisplay,
  ): Promise<CommandResult> {
    if (this.disposed) return;
    for (const c of this.active) {
      const command = c.commands.get(name);
      if (!command) continue;
      const invoke = (s: AbortSignal, ui?: PluginUI) =>
        command.handler(args, {
          signal: s,
          cwd: this.ctx.cwd,
          sessionId: this.sessionInfo?.sessionId,
          log: getLogger('plugin.' + c.id),
          ui,
        });
      const start = Date.now();
      const outcome = display
        ? await interactiveCommand(
            (ui, s) => invoke(s, ui),
            display,
            c.id,
            this.clean,
            this.limits.hookTimeoutMs,
            signal,
          ).then(
            (value) => ({ kind: 'ok' as const, value }),
            (err) => ({ kind: 'error' as const, err }),
          )
        : await bounded(invoke, this.limits.hookTimeoutMs, signal);
      if (signal?.aborted) return;
      this.record(c.id, name, start, outcome);
      if (outcome.kind === 'aborted') return;
      if (outcome.kind !== 'ok')
        return {
          text:
            'plugin:' +
            c.id +
            ': ' +
            (outcome.kind === 'timeout'
              ? 'Tiempo de espera agotado'
              : this.clean(errorText(outcome.err), 1000)),
        };
      const value = outcome.value;
      if (!value) return;
      if (typeof value === 'object') {
        if ('text' in value && typeof value.text === 'string')
          return { text: this.clean(value.text, 30000) };
        if ('prompt' in value && typeof value.prompt === 'string')
          return { prompt: this.clean(value.prompt, 30000) };
      }
      return { text: 'Respuesta de comando inválida: ' + name };
    }
  }
  async compactionContext(signal?: AbortSignal): Promise<string> {
    let context = '';
    for (const reg of this.hooks['compaction.context']) {
      if (reg.disabled || this.suspended.has(reg.pluginId) || this.disposed) continue;
      const start = Date.now();
      const result = await bounded(
        (s) => reg.handler({ sessionId: this.sessionInfo?.sessionId, signal: s }),
        this.limits.hookTimeoutMs,
        signal,
      );
      this.record(reg.pluginId, 'compaction.context', start, result);
      if (result.kind === 'aborted') return '';
      if (result.kind !== 'ok') {
        this.recordFailure('compaction.context', reg, result);
        continue;
      }
      if (!Array.isArray(result.value)) continue;
      reg.failures = 0;
      for (const line of result.value) {
        if (typeof line !== 'string' || !line.trim()) continue;
        context += '\n[' + reg.pluginId + '] ' + this.clean(line);
        if (context.length >= 4000) return context.slice(0, 4000);
      }
    }
    return context;
  }

  private readonly loaded: LoadedPluginInfo[] = [];
  private readonly skipped: PluginSkip[] = [];
  private readonly disabledHooks: DisabledHook[] = [];
  private readonly links = new Map<string, { owner: PluginHost; alive: boolean }>();
  private readonly vetoMutex = new Mutex();
  private sessionInfo: SessionStartInfo | null = null;
  private disposed = false;

  constructor(
    private limits: PluginLimits,
    private readonly ctx: PluginHostContext,
    private enabled = true,
  ) {}

  /** Sin plugins: el runtime se comporta exactamente como sin este módulo. */
  static empty(enabled = true): PluginHost {
    return new PluginHost(DEFAULT_PLUGIN_LIMITS, { cwd: '', worktree: '', version: '' }, enabled);
  }

  /** ¿Hay algún handler vivo de este hook? El dispatcher no hace nada si no. */
  hasHook(hook: PluginHookName): boolean {
    return this.hooks[hook].some((r) => !r.disabled && !this.suspended.has(r.pluginId));
  }

  get size(): number {
    return this.loaded.length;
  }

  /** Lo que no se cargó (descubrimiento o carga), para el informe. */
  noteSkipped(skip: PluginSkip): void {
    this.skipped.push(skip);
  }

  isLoaded(id: string): boolean {
    return this.loaded.some((p) => p.id === id);
  }

  /**
   * Ejecuta el `setup` de un plugin ya validado. Con un fallo o un plazo
   * vencido, todo lo que registró se retira y el plugin queda en `skipped`.
   */
  async add(
    plugin: StratumPlugin,
    meta: {
      source: PluginSource;
      entry: string;
      options: Record<string, unknown>;
      folder?: string;
    },
  ): Promise<boolean> {
    const id = plugin.id;
    const counts: Partial<Record<PluginHookName, number>> = {};
    const started = Date.now();
    const link = { owner: this as PluginHost, alive: true };
    this.links.set(id, link);
    const warn = (message: string) => {
      if (link.alive) link.owner.announce(id, message);
    };
    const contribution = new Contributions(id, this.clean, warn);
    const registrations = contribution.api;
    const api: PluginAPI = Object.freeze({
      registerTool: registrations.registerTool,
      registerPanel: registrations.registerPanel,
      registerCommand: registrations.registerCommand,
      addPromptBlock: registrations.addPromptBlock,
      get dataDir() {
        return registrations.dataDir;
      },
      notify: (message: string, level?: 'info' | 'warn' | 'error') => {
        if (link.alive && typeof message === 'string')
          warn(
            level === 'error'
              ? 'Error · ' + message
              : level === 'warn'
                ? 'Aviso · ' + message
                : message,
          );
      },
      id,
      on: <K extends PluginHookName>(hook: K, handler: PluginHooks[K]): (() => void) => {
        if (!link.alive || link.owner.disposed || !Object.hasOwn(link.owner.hooks, hook))
          return () => undefined;
        if (typeof handler !== 'function') return () => undefined;
        const reg: Registration<K> = {
          pluginId: id,
          handler,
          failures: 0,
          disabled: false,
          queue: Promise.resolve(),
          pending: 0,
          dropping: false,
        };
        (link.owner.hooks[hook] as Registration<K>[]).push(reg);
        counts[hook] = (counts[hook] ?? 0) + 1;
        return () => {
          const list = link.owner.hooks[hook] as Registration<K>[];
          const i = list.indexOf(reg);
          if (i >= 0) list.splice(i, 1);
        };
      },
      log: getLogger(`plugin.${id}`),
      project: Object.freeze({ cwd: this.ctx.cwd, worktree: this.ctx.worktree }),
      version: Object.freeze({ stratum: this.ctx.version, api: PLUGIN_API_VERSION }),
    });

    const options = cloneForPlugin(meta.options) ?? {};
    const outcome = await bounded(() => plugin.setup(api, options), this.limits.setupTimeoutMs);
    if (outcome.kind === 'ok' && meta.folder) {
      registerMarkdown(join(meta.folder, 'commands'), registrations, warn);
      this.folders.set(id, meta.folder);
    }
    contribution.seal();
    if (outcome.kind !== 'ok') {
      this.revoke(id);
      const reason =
        outcome.kind === 'timeout'
          ? `setup no terminó en ${this.limits.setupTimeoutMs} ms`
          : `setup falló: ${outcome.kind === 'error' ? errorText(outcome.err) : 'cancelado'}`;
      this.skipped.push({ source: meta.source, id, entry: meta.entry, reason });
      log.warn('plugin setup failed', { id, reason });
      return false;
    }
    for (const name of contribution.commands.keys()) {
      if (this.contributions.some((c) => c.commands.has(name))) {
        contribution.commands.delete(name);
        warn('Comando ya registrado: ' + name);
      }
    }
    this.byPlugin.set(id, contribution);
    this.contributions.push(contribution);
    this.loaded.push({
      id,
      source: meta.source,
      entry: meta.entry,
      hooks: counts,
      setupMs: Date.now() - started,
      ...(contribution.panels.size ? { panels: [...contribution.panels.keys()] } : {}),
      ...(contribution.tools.size ? { tools: [...contribution.tools.keys()] } : {}),
      ...(contribution.commands.size ? { commands: [...contribution.commands.keys()] } : {}),
    });
    log.info('plugin loaded', { id, source: meta.source, hooks: counts });
    return true;
  }

  /** Retira todo lo que registró un plugin; lo que registre después no tiene efecto. */
  private revoke(id: string): void {
    const link = this.links.get(id);
    if (link) link.alive = false;
    this.links.delete(id);
    for (const hook of Object.keys(this.hooks) as PluginHookName[]) {
      const list = this.hooks[hook] as Registration<PluginHookName>[];
      for (let i = list.length - 1; i >= 0; i--) if (list[i]!.pluginId === id) list.splice(i, 1);
    }
  }

  /**
   * `tool.before` de un lote. Devuelve el veto de cada llamada vetada; las que
   * no están en el mapa pasan. Si el turno se cancela a mitad, devuelve lo
   * decidido hasta entonces: el dispatcher ya no ejecuta nada de un turno
   * cancelado.
   */
  async vetoBatch(requests: VetoRequest[], signal: AbortSignal): Promise<Map<string, PluginVeto>> {
    const vetoes = new Map<string, PluginVeto>();
    if (requests.length === 0 || !this.hasHook('tool.before')) return vetoes;
    // Un turno cancelado no espera al lote de otro (un subagente): sale ya, y
    // el dispatcher no ejecuta nada de un turno cancelado.
    return untilAborted(this.vetoBatchExclusive(requests, signal, vetoes), signal, vetoes);
  }

  private vetoBatchExclusive(
    requests: VetoRequest[],
    signal: AbortSignal,
    vetoes: Map<string, PluginVeto>,
  ): Promise<Map<string, PluginVeto>> {
    return this.vetoMutex.runExclusive(async () => {
      const deadline = Date.now() + this.limits.batchTimeoutMs;
      for (const [index, req] of requests.entries()) {
        const handlers = this.hooks['tool.before'].filter(
          (r) => !r.disabled && !this.suspended.has(r.pluginId),
        );
        for (const reg of handlers) {
          if (signal.aborted) return vetoes;
          const left = deadline - Date.now();
          if (left <= 0) {
            // Tope del lote agotado: esta llamada y las que quedan se vetan
            // (falla cerrado). Las anteriores ya pasaron todos sus handlers.
            for (const rest of requests.slice(index)) {
              if (!vetoes.has(rest.callId)) {
                vetoes.set(rest.callId, {
                  pluginId: null,
                  reason:
                    `Blocked: the plugin checks for this batch of calls ran out of time ` +
                    `(${this.limits.batchTimeoutMs} ms), so this call was not executed. Retry it on its own.`,
                });
              }
            }
            return vetoes;
          }
          const input = deepFreeze(cloneForPlugin(req.input) ?? {});
          const start = Date.now();
          const outcome = await bounded(
            (handlerSignal) => {
              const info: ToolCallInfo = Object.freeze({
                tool: req.tool,
                input,
                callId: req.callId,
                ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
                agent: Object.freeze({ ...req.agent }),
                signal: handlerSignal,
              });
              return reg.handler(info);
            },
            Math.min(this.limits.hookTimeoutMs, left),
            signal,
          );
          this.record(reg.pluginId, 'tool.before', start, outcome);
          if (outcome.kind === 'aborted') return vetoes;
          const veto = this.vetoFrom(reg.pluginId, outcome);
          if (veto) {
            vetoes.set(req.callId, veto);
            break; // vetada: los demás plugins no la ven
          }
        }
      }
      return vetoes;
    });
  }

  private vetoFrom(pluginId: string, outcome: Outcome<unknown>): PluginVeto | null {
    if (outcome.kind === 'timeout') {
      log.warn('plugin tool.before timed out', { id: pluginId });
      return {
        pluginId,
        reason:
          `Blocked: plugin "${pluginId}" did not answer within its time limit, so this call ` +
          'was not executed. The user can disable the plugin (--no-plugins).',
      };
    }
    if (outcome.kind === 'error') {
      log.warn('plugin tool.before threw', { id: pluginId, err: outcome.err });
      return {
        pluginId,
        reason:
          `Blocked: plugin "${pluginId}" failed while checking this call, so it was not ` +
          'executed. The user can disable the plugin (--no-plugins).',
      };
    }
    if (outcome.kind !== 'ok') return null;
    const value = outcome.value as { block?: unknown; reason?: unknown } | null | undefined;
    if (!value || typeof value !== 'object' || value.block !== true) return null;
    const reason =
      typeof value.reason === 'string' && value.reason.trim()
        ? value.reason.trim()
        : 'no reason given';
    return { pluginId, reason: `Blocked by plugin ${pluginId}: ${clip(this.clean(reason))}` };
  }

  /**
   * `tool.after`: cada handler, en orden, puede sustituir la salida que verá el
   * modelo (solo si la llamada fue bien). Devuelve la salida nueva, o
   * `undefined` si nadie la cambió. Falla abierto.
   */
  async afterTool(
    info: Omit<ToolAfterInfo, 'signal'>,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const handlers = this.hooks['tool.after'].filter(
      (r) => !r.disabled && !this.suspended.has(r.pluginId),
    );
    if (handlers.length === 0) return undefined;
    let output = info.output;
    let changed = false;
    const input = deepFreeze(cloneForPlugin(info.input) ?? {});
    for (const reg of handlers) {
      const start = Date.now();
      const outcome = await bounded(
        (handlerSignal) =>
          reg.handler(
            Object.freeze({
              ...info,
              input,
              agent: Object.freeze({ ...info.agent }),
              ...(output !== undefined ? { output } : {}),
              signal: handlerSignal,
            }),
          ),
        this.limits.hookTimeoutMs,
        signal,
      );
      this.record(reg.pluginId, 'tool.after', start, outcome);
      // Turno cancelado: ni una anotación a medias.
      if (outcome.kind === 'aborted') return undefined;
      if (outcome.kind !== 'ok') {
        this.recordFailure('tool.after', reg, outcome);
        continue;
      }
      reg.failures = 0;
      const value = outcome.value as { output?: unknown } | null | undefined;
      if (info.ok && value && typeof value === 'object' && typeof value.output === 'string') {
        output = value.output;
        changed = true;
      }
    }
    return changed ? output : undefined;
  }

  /** Cada `AgentEvent`, clonado. No se espera: el stream no se retrasa. */
  notifyEvent(event: AgentEvent): void {
    if (!this.hasHook('event')) return;
    const copy = cloneForPlugin(event);
    if (copy === undefined) return;
    for (const reg of this.hooks.event) this.enqueue('event', reg, () => reg.handler(copy));
  }

  /** `session.start` una sola vez por host. */
  startSession(info: SessionStartInfo): void {
    if (this.sessionInfo || this.disposed) return;
    this.sessionInfo = info;
    const copy = Object.freeze({ ...info });
    for (const reg of this.hooks['session.start'])
      this.enqueue('session.start', reg, () => reg.handler(copy));
  }

  private enqueue<K extends PluginHookName>(
    hook: K,
    reg: Registration<K>,
    call: () => unknown,
  ): void {
    if (reg.disabled || this.suspended.has(reg.pluginId)) return;
    // Un handler lento no acumula trabajo sin tope: con la cola llena, lo que
    // llega se descarta (es una notificación; fallar abierto).
    if (reg.pending >= MAX_QUEUED_NOTIFICATIONS) {
      if (!reg.dropping) log.warn('plugin hook queue full, dropping', { id: reg.pluginId, hook });
      reg.dropping = true;
      return;
    }
    reg.pending++;
    reg.queue = reg.queue.then(async () => {
      try {
        if (reg.disabled || this.suspended.has(reg.pluginId)) return;
        const start = Date.now();
        const outcome = await bounded(() => call(), this.limits.hookTimeoutMs);
        if (!this.hooks[hook].includes(reg)) return;
        this.record(reg.pluginId, hook, start, outcome);
        if (outcome.kind === 'ok') reg.failures = 0;
        else this.recordFailure(hook, reg, outcome);
      } finally {
        reg.pending--;
        if (reg.pending === 0) reg.dropping = false;
      }
    });
  }

  private recordFailure<K extends PluginHookName>(
    hook: K,
    reg: Registration<K>,
    outcome: Outcome<unknown>,
  ): void {
    reg.failures++;
    const why =
      outcome.kind === 'timeout'
        ? 'timed out'
        : outcome.kind === 'error'
          ? errorText(outcome.err)
          : outcome.kind;
    log.warn('plugin hook failed', { id: reg.pluginId, hook, failures: reg.failures, why });
    if (reg.failures >= NOTIFY_FAILURE_LIMIT && !reg.disabled) {
      reg.disabled = true;
      const reason = `${reg.failures} fallos seguidos (último: ${why})`;
      this.announce(reg.pluginId, 'plugin_hook_disabled: ' + hook);
      this.disabledHooks.push({ id: reg.pluginId, hook, reason: this.clean(reason) });
      log.warn(`plugin_hook_disabled:${reg.pluginId}`, { hook, reason });
    }
  }

  /**
   * Fin de la sesión: `session.end` (con plazo) y se retira todo. Idempotente.
   * Un plugin que no coopera no puede retener el cierre más allá del plazo.
   */
  async dispose(reason = 'closed'): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const info: SessionEndInfo = Object.freeze({
      ...(this.sessionInfo?.sessionId !== undefined
        ? { sessionId: this.sessionInfo.sessionId }
        : {}),
      reason,
    });
    // Lo que quede en cola (eventos, `session.start`) se entrega antes que
    // `session.end`, y nada de ello retiene el cierre más que un plazo.
    const queued = [...this.hooks.event, ...this.hooks['session.start']].map((r) => r.queue);
    const ends = this.hooks['session.end']
      .filter((r) => !r.disabled)
      .map((reg) =>
        reg.queue.then(() => bounded(() => reg.handler(info), this.limits.hookTimeoutMs)),
      );
    await bounded(() => Promise.all([...queued, ...ends]), this.limits.hookTimeoutMs * 2);
    for (const id of this.loaded.map((p) => p.id)) this.revoke(id);
    this.releaseProject?.();
  }

  report(): PluginReport {
    return {
      enabled: this.enabled,
      loaded: this.loaded.map((p) => ({
        ...p,
        ...(this.suspended.has(p.id) ? { suspended: true } : {}),
        hooks: { ...p.hooks },
      })),
      skipped: this.skipped.map((s) => ({ ...s, reason: this.clean(s.reason) })),
      disabledHooks: [...this.disabledHooks],
    };
  }
}
