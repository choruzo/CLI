import { randomBytes } from 'crypto';
import type { AgentEvent } from '../agent/types.js';
import type { AgentObservation, AgentTurnKind, StratumAgent } from '../agent/core.js';
import type { StratumConfig } from '../config/schema.js';
import type { BackgroundJob } from '../jobs/types.js';
import { getDecisionMemory } from '../memory/decision-memory.js';
import { embeddedAgentName } from '../agent/presets.js';
import {
  LIMITS,
  EMPTY_TRANSCRIPT,
  SNAPSHOT_LIMITS,
  applyTranscriptEvent,
  boundedTranscript,
  clipText,
  snapshotSubagent,
  snapshotToolCall,
  type ClientKind,
  type ProtocolApproval,
  type ProtocolApprovalGrant,
  type ProtocolChatMessage,
  type ProtocolEvent,
  type ProtocolJob,
  type ProtocolPlan,
  type ProtocolPlanRequest,
  type ProtocolQuestionRequest,
  type ProtocolReminder,
  type ProtocolRun,
  type ProtocolSession,
  type ProtocolSessionHostInfo,
  type ProtocolSessionSnapshot,
  type ProtocolStateEvent,
  type ProtocolSubagent,
  type ProtocolTodo,
  type ProtocolToolCall,
  type ProtocolTranscript,
  type ProtocolVolatileEvent,
  type ProtocolWatchNotice,
  type ProtocolHealthNotice,
  type StateEventData,
  type StateEventType,
  type VolatileEventType,
} from '../protocol/index.js';
import { redactText } from '../security/redact-output.js';
import { targetOfCall } from '../tools/environments.js';
import { describeCall } from '../tools/registry.js';
import { getLogger } from '../logging/index.js';
import type { InteractionChange, PendingInteractions } from './interactions.js';
import type { GrantChange } from './approval-grants.js';

const log = getLogger('host').child('publisher');

/**
 * Quien recibe lo que publica una sesión: el bus de eventos de un daemon, o el
 * transporte de un anfitrión par. Se le llama **fuera** del turno del agente.
 */
export interface PublisherSink {
  /** Lote de eventos en orden. Los de estado, con `seq` consecutivo. */
  onEvents(events: ProtocolEvent[]): void;
  /**
   * La cola local se llenó y se descartaron eventos de estado: lo que llegue a
   * continuación tiene un hueco de `seq`. Quien recibe esto resincroniza con
   * `snapshot()`; no hay nada que reenviar.
   */
  onOverflow(): void;
}

/**
 * Lo que el publicador necesita de la sesión que publica. Un `SessionHost` lo
 * cumple tal cual; quien aún monta su sesión a mano (`chat`) lo da por piezas.
 */
export interface PublishedSession {
  readonly sessionId: string;
  readonly agent: StratumAgent;
  readonly config: StratumConfig;
  readonly env: { readonly cwd: string };
  /**
   * Las decisiones humanas pendientes de la sesión. Con ellas, el publicador
   * cuenta cada solicitud y su resolución como eventos de la sesión (con su
   * `seq`) y las lleva en la foto. No decide nada: solo las publica.
   */
  readonly interactions?: PendingInteractions;
}

export interface SessionPublisherOptions {
  host: PublishedSession;
  /** Dónde corre la sesión, tal como lo verán los clientes. */
  hostInfo: ProtocolSessionHostInfo;
  sink: PublisherSink;
  /** Eventos que esperan en la cola local antes de descartar. */
  maxQueue?: number;
  now?: () => number;
  /**
   * M10 — la sesión **continúa** aquí tras traspasarla otro anfitrión: el
   * estado publicado de partida es esta foto (la que el daemon tiene al día de
   * lo que publicó el anterior), y la numeración sigue desde su `seq`. `start()`
   * no abre la sesión: anuncia el cambio de anfitrión con un `session.updated`.
   */
  continueFrom?: ProtocolSessionSnapshot;
  /**
   * M11 — cada mensaje de la conversación publicada que aparece o cambia (una
   * tool que termina), en el mismo paso que lo numera. Lo usa quien la guarda
   * entera (`ConversationStore`): la foto solo lleva lo último. No decide nada
   * y lo que lance se registra y se descarta.
   */
  onTranscript?: (messages: ProtocolChatMessage[]) => void;
  /**
   * M12 — desde qué cliente se inició la sesión (`ProtocolSession.origin`).
   * Solo procedencia. Con `continueFrom`, si falta, se conserva el de la foto.
   */
  origin?: ClientKind;
  /**
   * M16 — la rutina a la que pertenece la sesión (`ProtocolSession.routineId`).
   * Solo procedencia. Con `continueFrom`, si falta, se conserva el de la foto.
   */
  routineId?: string;
  /**
   * M12 — conversación que la sesión ya tenía y que no sale de eventos (la de
   * una conversación de Stratum Desktop D1–D7 que se importa). Sus ids son
   * `m<n>`; la numeración empieza después del mayor, así ningún mensaje nuevo
   * repite id. Sin efecto con `continueFrom`.
   */
  seedTranscript?: ProtocolChatMessage[];
  /** M12 — título que ya tenía (con `seedTranscript`). */
  seedTitle?: string;
}

const DEFAULT_MAX_QUEUE = 4096;
/** Topes de lo que viaja en un DTO: el detalle completo está en la traza. */
const TITLE_CHARS = 80;
const INPUT_CHARS = 2_000;
const OUTPUT_CHARS = 8_000;
const TASK_CHARS = 1_000;
/** Texto de un fragmento volátil agrupado: muy por debajo del tope de una trama. */
const DELTA_CHARS = 32_000;
/** Lo que el snapshot conserva del bloque abierto. */
const PARTIAL_CHARS = SNAPSHOT_LIMITS.partialChars;
/** Tool calls y subagentes del run que se recuerdan. */
const RUN_ITEMS = 500;
// Un snapshot es **un** mensaje y tiene que caber de sobra en una trama: lleva
// las últimas llamadas y subagentes del run, con sus textos recortados
// (`SNAPSHOT_LIMITS`, en el protocolo: quien reduce eventos usa los mismos). El
// detalle completo viajó en los eventos y está en la traza.

const clip = clipText;

/**
 * Una foto es un solo mensaje del protocolo. Los límites por elemento la dejan
 * muy por debajo del tope con texto corriente, pero se cuentan en caracteres:
 * con un run enorme y texto de varios bytes por carácter podría pasarse, y una
 * foto que no cabe no llega nunca. Aquí se mide **en bytes**.
 *
 * Postcondición de `fitSnapshot`: lo que devuelve, serializado, ocupa como
 * mucho `budget` bytes. Con el presupuesto por defecto se cumple para
 * cualquier foto; con uno propio, a partir de `SNAPSHOT_MIN_BUDGET`.
 */
export const SNAPSHOT_BYTE_BUDGET = 768 * 1024;

/** Por debajo de esto ni la foto mínima (sesión y run, sin nada más) tiene garantía de caber. */
export const SNAPSHOT_MIN_BUDGET = 16 * 1024;

function bytesOf(snapshot: ProtocolSessionSnapshot): number {
  return Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
}

const isOpenCall = (call: ProtocolToolCall): boolean =>
  call.state === 'pending' || call.state === 'running';

/** Lo vivo y, de lo terminado, lo último: el orden no cambia. */
function liveAndRecent<T>(items: T[], live: (item: T) => boolean, recent: number): T[] {
  const from = items.length - recent;
  return items.filter((item, index) => live(item) || index >= from);
}

/**
 * La foto con sus textos a `text` caracteres y, de lo que ya terminó, solo lo
 * más reciente (`recent`). **Se conserva todo lo que describe el estado vivo**:
 * la sesión, el run, las tools y subagentes abiertos, los jobs en marcha, las
 * tareas sin terminar y cada solicitud pendiente, con sus ids, sus opciones y
 * su `confirmPhrase` intactos (sin ellos no se podría resolver). `cap` acota
 * esas listas vivas: solo se usa en la última etapa.
 */
function squeeze(
  s: ProtocolSessionSnapshot,
  text: number,
  recent: number,
  cap: number,
): ProtocolSessionSnapshot {
  const c = (value: string): string => clipText(value, text);
  const opt = <K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> =>
    value === undefined ? {} : ({ [key]: c(value) } as Record<K, string>);
  const last = <T>(items: T[]): T[] => (items.length > cap ? items.slice(-cap) : items);

  const messages = recent > 0 ? s.messages.slice(-recent) : [];
  return {
    seq: s.seq,
    session: {
      ...s.session,
      title: c(s.session.title),
      cwd: c(s.session.cwd),
      agent: c(s.session.agent),
      provider: c(s.session.provider),
      model: c(s.session.model),
      sessionProfile: c(s.session.sessionProfile),
      activeTarget: c(s.session.activeTarget),
      ...(s.session.environment
        ? { environment: { ...s.session.environment, name: c(s.session.environment.name) } }
        : {}),
    },
    run: s.run ? { ...s.run, input: c(s.run.input), ...opt('error', s.run.error) } : null,
    partial: { text: c(s.partial.text), reasoning: '' },
    toolCalls: last(liveAndRecent(s.toolCalls, isOpenCall, recent)).map((call) => ({
      ...call,
      name: c(call.name),
      description: c(call.description),
      ...opt('target', call.target),
      ...opt('output', call.output),
      ...opt('error', call.error),
    })),
    subagents: last(liveAndRecent(s.subagents, (a) => a.status === 'running', recent)).map((a) => {
      const { filesChanged: _files, ...rest } = a;
      void _files;
      return {
        ...rest,
        profile: c(a.profile),
        task: c(a.task),
        ...opt('summary', a.summary),
        ...opt('error', a.error),
      };
    }),
    todos: last(
      liveAndRecent(s.todos, (t) => t.status === 'pending' || t.status === 'in_progress', recent),
    ).map((t) => ({ ...t, title: c(t.title) })),
    jobs: last(liveAndRecent(s.jobs, (j) => j.status === 'running', recent)).map((j) => ({
      ...j,
      command: c(j.command),
      cwd: c(j.cwd),
    })),
    approvals: last(s.approvals).map((a) => ({
      ...a,
      tool: c(a.tool),
      description: c(a.description),
      ...opt('reason', a.reason),
      ...opt('target', a.target),
      ...(a.environment ? { environment: { ...a.environment, name: c(a.environment.name) } } : {}),
    })),
    questions: last(s.questions).map((q) => ({
      ...q,
      questions: last(q.questions).map((item) => ({
        ...item,
        question: c(item.question),
        ...(item.options
          ? { options: last(item.options).map((o) => ({ ...o, label: c(o.label) })) }
          : {}),
      })),
    })),
    ...(s.grants
      ? {
          grants: last(s.grants).map((g) => ({
            ...g,
            tool: c(g.tool),
            ...opt('target', g.target),
          })),
        }
      : {}),
    plans: last(s.plans).map((p) => ({
      ...p,
      plan: {
        summary: c(p.plan.summary),
        steps: last(p.plan.steps).map((step) => ({
          ...step,
          title: c(step.title),
          ...opt('detail', step.detail),
        })),
      },
    })),
    messages: messages.map((m) =>
      m.kind === 'tool'
        ? { ...m, name: c(m.name), description: c(m.description), ...opt('target', m.target) }
        : m.kind === 'outcome'
          ? { ...m, text: c(m.text) }
          : m.kind === 'image'
            ? { ...m, image: { ...m.image, ...opt('caption', m.image.caption) } }
            : { ...m, text: c(m.text), ...(m.text.length > text ? { truncated: true } : {}) },
    ),
    messagesTruncated: s.messagesTruncated || messages.length < s.messages.length,
  };
}

/**
 * Etapas del caso extremo, de más a menos detalle: `[texto, recientes, tope]`.
 * Hasta la penúltima no se toca nada vivo; la última acota también las listas
 * vivas, y con textos de 8 caracteres su tamaño tiene un máximo fijo.
 */
const SQUEEZE_STAGES: ReadonlyArray<readonly [text: number, recent: number, cap: number]> = [
  [512, 20, Infinity],
  [128, 5, Infinity],
  [32, 1, Infinity],
  [8, 0, 20],
];

export function fitSnapshot(
  snapshot: ProtocolSessionSnapshot,
  budget = SNAPSHOT_BYTE_BUDGET,
): ProtocolSessionSnapshot {
  let fit = snapshot;
  if (bytesOf(fit) <= budget) return fit;

  // 1. Lo menos valioso, sin quitar ningún elemento.
  const steps: Array<(s: ProtocolSessionSnapshot) => ProtocolSessionSnapshot> = [
    (s) => ({ ...s, partial: { ...s.partial, reasoning: '' } }),
    (s) => ({
      ...s,
      toolCalls: s.toolCalls.map((c) => ({
        ...c,
        description: clipText(c.description, 200),
        ...(c.output !== undefined ? { output: clipText(c.output, 200) } : {}),
        ...(c.error !== undefined ? { error: clipText(c.error, 200) } : {}),
      })),
      subagents: s.subagents.map((a) => {
        const { filesChanged: _files, ...rest } = a;
        void _files;
        return {
          ...rest,
          ...(a.summary !== undefined ? { summary: clipText(a.summary, 200) } : {}),
        };
      }),
    }),
    (s) => ({ ...s, partial: { ...s.partial, text: clipText(s.partial.text, 20_000) } }),
  ];
  for (const step of steps) {
    fit = step(fit);
    if (bytesOf(fit) <= budget) return fit;
  }

  // 2. La conversación más antigua, y se dice.
  while (fit.messages.length > 1 && bytesOf(fit) > budget) {
    fit = {
      ...fit,
      messages: fit.messages.slice(Math.ceil(fit.messages.length / 2)),
      messagesTruncated: true,
    };
  }
  if (bytesOf(fit) <= budget) {
    log.warn('snapshot over budget, detail dropped', { sessionId: fit.session.id });
    return fit;
  }

  // 3. Ni así: lo terminado se reduce a lo reciente y todos los textos se
  //    acortan, etapa a etapa, conservando el estado vivo y lo pendiente.
  for (const [text, recent, cap] of SQUEEZE_STAGES) {
    fit = squeeze(snapshot, text, recent, cap);
    if (bytesOf(fit) <= budget) {
      log.warn('snapshot far over budget, only live state kept in full', {
        sessionId: fit.session.id,
        text,
        recent,
      });
      return fit;
    }
  }

  // 4. Garantía final. Inalcanzable con el presupuesto por defecto (la etapa
  //    anterior tiene un tamaño máximo muy inferior): la sesión y su run, y nada más.
  log.error('snapshot does not fit even squeezed: published without detail', {
    sessionId: snapshot.session.id,
    budget,
  });
  return {
    ...fit,
    partial: { text: '', reasoning: '' },
    toolCalls: [],
    subagents: [],
    todos: [],
    jobs: [],
    approvals: [],
    questions: [],
    plans: [],
    ...(snapshot.grants ? { grants: [] } : {}),
    messages: [],
    messagesTruncated: snapshot.messagesTruncated || snapshot.messages.length > 0,
  };
}

function count(n: number | undefined): number {
  return Number.isFinite(n) && (n as number) > 0 ? Math.round(n as number) : 0;
}

function newRunId(): string {
  return `run_${randomBytes(8).toString('hex')}`;
}

interface TextScope {
  text: string;
  reasoning: string;
}

/**
 * Publica lo que ocurre en **una** sesión como eventos del Stratum Protocol, y
 * guarda el estado vivo del que sale un snapshot. Es la pieza que hay entre el
 * runtime y cualquier transporte, igual para una sesión alojada en el daemon
 * que para una de la CLI:
 *
 *   StratumAgent.observe()  →  [traducción + estado, síncrono]
 *                           →  cola local acotada
 *                           →  sink (asíncrono)
 *
 * Tres reglas:
 *
 *  1. **El `seq` es de aquí.** Lo asigna el anfitrión de la sesión, monótono y
 *     sin huecos desde 1, y nadie más lo cambia.
 *  2. **Observar no espera a nadie.** El observador traduce, actualiza el estado
 *     y encola; el sink se llama después, en otra vuelta del bucle de eventos.
 *     Si la cola se llena, lo volátil se descarta primero y, si aun así no
 *     cabe, se descarta todo y se avisa al sink de que resincronice. La memoria
 *     que ocupa está acotada pase lo que pase.
 *  3. **El snapshot es coherente con el `seq`.** `snapshot()` es el estado tras
 *     aplicar todos los eventos de estado hasta su `seq`, ni uno más ni uno
 *     menos: el estado se actualiza en el mismo paso síncrono que numera el
 *     evento.
 *
 * El runtime sigue siendo la autoridad: de aquí no sale ninguna decisión.
 */
export class SessionPublisher {
  private readonly host: PublishedSession;
  private readonly hostInfo: ProtocolSessionHostInfo;
  private readonly sink: PublisherSink;
  private readonly maxQueue: number;
  private readonly now: () => number;

  private seqValue = 0;
  private queue: ProtocolEvent[] = [];
  private overflowed = false;
  private flushScheduled = false;
  private started = false;
  private closed = false;
  private readonly detach: Array<() => void> = [];

  private readonly createdAt: number;
  private updatedAt: number;
  private title = '';
  private run: ProtocolRun | null = null;
  private runActive = false;
  private nextMode: ProtocolRun['mode'] = 'normal';
  private nextInput: string | null = null;
  /** M18 — por dónde llegó la entrada del próximo run (solo procedencia). */
  private nextVia: ProtocolRun['via'] = undefined;
  private lastFatal: string | null = null;
  private readonly main: TextScope = { text: '', reasoning: '' };
  private readonly subText = new Map<string, TextScope>();
  private toolCalls = new Map<string, ProtocolToolCall>();
  private subagents = new Map<string, ProtocolSubagent>();
  private todos: ProtocolTodo[] = [];
  private approvals = new Map<string, ProtocolApproval>();
  private questions = new Map<string, ProtocolQuestionRequest>();
  private plans = new Map<string, ProtocolPlanRequest>();
  /** M17 — concesiones vigentes, por id. Las decide `ApprovalGrants`; aquí se cuentan. */
  private grants = new Map<string, ProtocolApprovalGrant>();
  /**
   * M17 — las que contaba el anfitrión anterior (traspaso o reinicio): no
   * valen aquí, y `start()` publica que terminaron.
   */
  private readonly inheritedGrants: string[] = [];
  /** La conversación de la sesión: la misma función de los eventos que usa quien los reduce. */
  private transcript: ProtocolTranscript = EMPTY_TRANSCRIPT;
  /**
   * Jobs ya terminados que contaba el anfitrión anterior (M10). Sus procesos
   * eran de aquel: aquí solo se conservan para que la foto no los pierda.
   */
  private inheritedJobs: ProtocolJob[] = [];
  private readonly continuing: boolean;
  /** Se traspasó la sesión: este publicador ya no es de su anfitrión y no publica nada más. */
  private released = false;

  private readonly onTranscript: ((messages: ProtocolChatMessage[]) => void) | undefined;
  private readonly origin: ClientKind | undefined;
  private readonly routineId: string | undefined;

  constructor(opts: SessionPublisherOptions) {
    this.host = opts.host;
    this.onTranscript = opts.onTranscript;
    this.hostInfo = opts.hostInfo;
    this.origin = opts.origin ?? opts.continueFrom?.session.origin;
    this.routineId = opts.routineId ?? opts.continueFrom?.session.routineId;
    this.sink = opts.sink;
    this.maxQueue = Math.max(8, opts.maxQueue ?? DEFAULT_MAX_QUEUE);
    this.now = opts.now ?? Date.now;
    this.createdAt = this.now();
    this.updatedAt = this.createdAt;
    const from = opts.continueFrom;
    this.continuing = from !== undefined;
    if (from) {
      if (from.session.id !== this.host.sessionId) {
        throw new Error('continueFrom: the snapshot of another session');
      }
      this.seqValue = from.seq;
      this.createdAt = from.session.createdAt;
      this.updatedAt = from.session.updatedAt;
      this.title = from.session.title;
      // Sin turno en curso: un traspaso solo se hace con la sesión parada.
      this.run = from.run ? { ...from.run, counters: { ...from.run.counters } } : null;
      for (const call of from.toolCalls) {
        this.toolCalls.set(`${call.subagentId ?? ''}:${call.id}`, { ...call });
      }
      for (const sub of from.subagents) this.subagents.set(sub.id, { ...sub });
      this.todos = from.todos.map((t) => ({ ...t }));
      this.inheritedJobs = from.jobs.filter((j) => j.status !== 'running').map((j) => ({ ...j }));
      this.inheritedGrants = (from.grants ?? []).map((g) => g.id);
      this.transcript = {
        messages: from.messages.map((m) => ({ ...m })),
        messagesTruncated: from.messagesTruncated,
      };
    } else if (opts.seedTranscript && opts.seedTranscript.length > 0) {
      // Lo sembrado no salió de eventos: se redacta aquí, como todo lo que publica.
      const redact = (text: string): string => redactText(text, this.host.config);
      this.transcript = boundedTranscript(
        opts.seedTranscript.map((m) =>
          m.kind === 'tool'
            ? { ...m, description: redact(m.description) }
            : m.kind === 'image'
              ? m.image.caption === undefined
                ? m
                : { ...m, image: { ...m.image, caption: redact(m.image.caption) } }
              : { ...m, text: redact(m.text) },
        ),
      );
      if (opts.seedTitle?.trim())
        this.title = clipText(redactText(opts.seedTitle.trim(), this.host.config), TITLE_CHARS);
      for (const m of opts.seedTranscript) {
        const n = Number.parseInt(m.id.slice(1), 10);
        if (Number.isFinite(n) && n > this.seqValue) this.seqValue = n;
      }
    }
  }

  get sessionId(): string {
    return this.host.sessionId;
  }

  /** `seq` del último evento de estado emitido; `0` antes de `start()`. */
  get seq(): number {
    return this.seqValue;
  }

  /** El run en curso, o `null` entre turnos. */
  get activeRun(): ProtocolRun | null {
    return this.runActive && this.run ? { ...this.run, counters: { ...this.run.counters } } : null;
  }

  /** Eventos que esperan en la cola local (diagnóstico y tests). */
  get queued(): number {
    return this.queue.length;
  }

  /**
   * Empieza a publicar: emite `session.opened` (siempre `seq` 1) y se engancha
   * al agente, a sus jobs, a su inbox y a la memoria de decisiones.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    const agent = this.host.agent;
    // Una sesión que continúa no se abre otra vez: cambia de anfitrión.
    if (this.continuing) this.state('session.updated', () => ({ session: this.session() }));
    else this.state('session.opened', () => ({ session: this.session() }));
    // M17: las concesiones no viajan con la sesión; quien las tenía las ve terminar.
    for (const grantId of this.inheritedGrants.splice(0)) {
      this.state('grant.ended', () => ({ grantId, reason: 'host-changed' as const }));
    }

    this.detach.push(agent.observe((o) => this.guarded(() => this.onObservation(o))));
    if (agent.jobs) {
      this.detach.push(
        agent.jobs.subscribe((ev) =>
          this.guarded(() => {
            if (ev.type === 'created') return;
            if (ev.type === 'started' && this.run && this.runActive) this.run.counters.jobs++;
            this.state(ev.type === 'started' ? 'job.started' : 'job.ended', () => ({
              job: this.job(ev.job),
            }));
          }),
        ),
      );
    }
    this.detach.push(
      agent.inbox.subscribe((change) =>
        this.guarded(() => {
          if (change.type !== 'enqueued' || change.event.type !== 'user-message') return;
          const { id, text } = change.event;
          // Sin el texto: lo tiene quien lo envió.
          this.state('steering.queued', () => ({ id, chars: text.length }));
        }),
      ),
    );
    // La pausa es del runtime: aquí solo se cuenta. `paused` se publica cuando
    // el run ya no avanza (no cuando se pide), y deja de estarlo al reanudar.
    // El final del turno (`idle`) no se traduce: lo cierra `turn_ended`.
    this.detach.push(
      agent.pause.subscribe((state) =>
        this.guarded(() => {
          if (state !== 'idle') this.syncWaiting();
        }),
      ),
    );
    if (this.host.interactions) {
      this.detach.push(
        this.host.interactions.subscribe((change) =>
          this.guarded(() => this.onInteraction(change)),
        ),
      );
      const { grants } = this.host.interactions;
      for (const grant of grants.list()) this.grants.set(grant.id, grant);
      this.detach.push(grants.subscribe((change) => this.guarded(() => this.onGrant(change))));
    }
    try {
      this.detach.push(
        getDecisionMemory(this.host.config).subscribe((ev) =>
          this.guarded(() => {
            // La memoria es compartida: solo cuentan los intentos de **esta**
            // sesión. `record` puede ser de otra (dedup); `attempt` no.
            if (ev.type !== 'saved' || ev.attempt?.sessionId !== this.sessionId) return;
            if (this.run && this.runActive) this.run.counters.memoryWrites++;
            const at = this.now();
            const { source } = ev.attempt;
            const decisions = [{ id: ev.record.id, title: ev.record.title }];
            this.state('memory.write', () => ({
              memory: {
                kind: 'write' as const,
                source,
                decisions,
                at,
                ...(this.runActive && this.run ? { runId: this.run.id } : {}),
              },
            }));
          }),
        ),
      );
    } catch (err) {
      log.warn('memory not observable', { sessionId: this.sessionId, err });
    }
  }

  /**
   * Lo que `observe()` no trae del próximo run y sabe quien lo lanza: su modo, y
   * la entrada tal como la escribió el usuario (en modo plan, lo que llega al
   * agente es la plantilla del plan con la tarea dentro).
   */
  expectRun(next: { mode?: ProtocolRun['mode']; input?: string; via?: ProtocolRun['via'] }): void {
    this.nextMode = next.mode ?? 'normal';
    this.nextInput = next.input ?? null;
    this.nextVia = next.via;
  }

  /** Algo del resumen cambió fuera de un turno (modelo, perfil, read-only). */
  sessionChanged(): void {
    if (!this.started || this.closed) return;
    this.state('session.updated', () => ({ session: this.session() }));
  }

  /**
   * Último evento de la sesión. Se entrega al sink en el acto —no queda nada en
   * la cola— y se sueltan todos los enganches. Idempotente.
   */
  close(reason: StateEventData['session.closed']['reason']): void {
    if (!this.started || this.closed || this.released) return;
    if (this.runActive) this.endRun(this.run?.kind ?? 'run', 'cancelled');
    this.state('session.closed', () => ({ reason }));
    this.closed = true;
    for (const off of this.detach.splice(0)) {
      try {
        off();
      } catch {
        /* soltar un enganche no puede impedir el cierre */
      }
    }
    this.flush();
  }

  /**
   * M10 — la sesión ya es de otro anfitrión: deja de publicar **sin** cerrarla
   * (no hay `session.closed`: la sesión sigue viva en el daemon) y suelta sus
   * enganches. Lo que quedase en la cola se descarta: la autoridad es ya el
   * daemon, que continúa desde el `seq` que se le entregó. Idempotente.
   */
  release(): void {
    if (this.released) return;
    this.released = true;
    this.queue = [];
    this.overflowed = false;
    for (const off of this.detach.splice(0)) {
      try {
        off();
      } catch {
        /* soltar un enganche no puede impedir el traspaso */
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Estado
  // ---------------------------------------------------------------------------

  session(): ProtocolSession {
    const agent = this.host.agent;
    let context = { used: 0, max: 0, pct: 0, estimated: true };
    try {
      const usage = agent.getContextUsage();
      context = {
        used: count(usage.used),
        max: count(usage.max),
        pct: Number.isFinite(usage.pct) && usage.pct > 0 ? usage.pct : 0,
        estimated: usage.estimated,
      };
    } catch {
      /* sin medida: se queda en cero y estimado */
    }
    const tokens = agent.getTokenUsage();
    const active = agent.getActiveContext();
    return {
      id: this.sessionId,
      title: this.title,
      cwd: this.host.env.cwd,
      host: this.hostInfo,
      ...(this.origin ? { origin: this.origin } : {}),
      ...(this.routineId ? { routineId: this.routineId } : {}),
      state: this.closed
        ? 'closed'
        : !this.runActive
          ? 'idle'
          : this.paused()
            ? 'paused'
            : this.pendingCount() > 0
              ? 'waiting'
              : 'running',
      agent: agent.getActiveProfile()?.name ?? embeddedAgentName(agent.promptPreset) ?? 'general',
      provider: agent.providerName,
      model: agent.model,
      sessionProfile: agent.getSessionProfile()?.name ?? agent.getSessionProfileRequest(),
      readOnly: agent.isReadOnly(),
      activeTarget: active.target,
      ...(active.environment
        ? { environment: { name: active.environment.name, tier: active.environment.tier } }
        : {}),
      context,
      tokens: {
        total: tokens.status === 'reported' ? count(tokens.tokens) : null,
        status: tokens.status,
      },
      currentRunId: this.runActive && this.run ? this.run.id : null,
      seq: this.seqValue,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  /**
   * Foto de la sesión: el estado **después** de aplicar todos los eventos de
   * estado hasta `seq`, incluido ese. Quien la recibe sustituye lo que tuviera
   * y sigue desde `seq + 1`.
   */
  snapshot(): ProtocolSessionSnapshot {
    const live = this.host.agent.jobs?.list().map((j) => this.job(j)) ?? [];
    // Los ids de jobs son por anfitrión: uno nuevo con el id de uno heredado lo
    // sustituye, como hace quien reduce los eventos (`job.started`).
    const liveIds = new Set(live.map((j) => j.id));
    const inherited = this.inheritedJobs.filter((j) => !liveIds.has(j.id));
    const jobs = inherited.length > 0 ? [...inherited, ...live] : live;
    return fitSnapshot({
      session: this.session(),
      seq: this.seqValue,
      run: this.run ? { ...this.run, counters: { ...this.run.counters } } : null,
      partial: { text: this.main.text, reasoning: this.main.reasoning },
      toolCalls: [...this.toolCalls.values()]
        .slice(-SNAPSHOT_LIMITS.toolCalls)
        .map(snapshotToolCall),
      subagents: [...this.subagents.values()]
        .slice(-SNAPSHOT_LIMITS.subagents)
        .map(snapshotSubagent),
      todos: this.todos.map((t) => ({ ...t })),
      jobs,
      approvals: [...this.approvals.values()].map((a) => ({ ...a })),
      questions: [...this.questions.values()].map((q) => ({ ...q })),
      plans: [...this.plans.values()].map((p) => ({ ...p })),
      grants: [...this.grants.values()].map((g) => ({ ...g })),
      messages: this.transcript.messages.map((m) => ({ ...m })),
      messagesTruncated: this.transcript.messagesTruncated,
    });
  }

  // ---------------------------------------------------------------------------
  // Decisiones humanas pendientes
  // ---------------------------------------------------------------------------

  private pendingCount(): number {
    return this.approvals.size + this.questions.size + this.plans.size;
  }

  /**
   * Una solicitud se abrió o se resolvió. Aquí solo se **cuenta**: quién gana lo
   * decide `PendingInteractions`. Lo que viaja es lo que una persona necesita
   * para decidir, ya redactado: nunca los parámetros crudos de la tool.
   */
  private onInteraction(change: InteractionChange): void {
    const run = this.run;
    const { interaction } = change;
    if (change.type === 'requested') {
      if (!run || !this.runActive) {
        log.warn('interaction outside a run, not published', { kind: interaction.kind });
        return;
      }
      const base = {
        id: interaction.id,
        sessionId: this.sessionId,
        runId: run.id,
        requestedAt: interaction.requestedAt,
        expiresAt: interaction.expiresAt,
      };
      if (interaction.kind === 'approval') {
        const { request } = interaction;
        const approval: ProtocolApproval = {
          ...base,
          kind: 'tool',
          tool: request.toolName,
          description: clip(this.redact(request.description), INPUT_CHARS),
          ...(request.target ? { target: request.target } : {}),
          ...(request.environment
            ? { environment: { name: request.environment.name, tier: request.environment.tier } }
            : {}),
          forced: request.forced === true,
          ...(request.confirmPhrase !== undefined ? { confirmPhrase: request.confirmPhrase } : {}),
          ...(request.grantable === true && this.host.interactions?.grants.enabled
            ? { grantable: true }
            : {}),
          resolvable: 'anywhere',
          status: 'pending',
        };
        this.approvals.set(approval.id, approval);
        this.state('approval.requested', () => ({ approval: { ...approval } }));
      } else if (interaction.kind === 'question') {
        const request: ProtocolQuestionRequest = {
          ...base,
          questions: interaction.questions.map((q) => ({
            question: clip(this.redact(q.question), LIMITS.answerChars),
            ...(q.options
              ? { options: q.options.map((o) => ({ id: o.id, label: this.redact(o.label) })) }
              : {}),
            ...(q.allowCustom ? { allowCustom: true } : {}),
          })),
        };
        this.questions.set(request.id, request);
        this.state('question.requested', () => ({ request: { ...request } }));
      } else {
        const request: ProtocolPlanRequest = { ...base, plan: this.plan(interaction.plan) };
        this.plans.set(request.id, request);
        this.state('plan.proposed', () => ({ request: { ...request } }));
      }
      this.syncWaiting();
      return;
    }

    const { outcome } = change;
    const resolvedBy = outcome.by ? { resolvedBy: outcome.by } : {};
    if (outcome.kind === 'approval') {
      if (!this.approvals.delete(interaction.id)) return;
      const status =
        outcome.status !== 'resolved'
          ? outcome.status
          : outcome.decision === 'deny'
            ? 'denied'
            : 'approved';
      this.state('approval.resolved', () => ({
        approvalId: interaction.id,
        status,
        decision: outcome.decision,
        ...resolvedBy,
      }));
    } else if (outcome.kind === 'question') {
      if (!this.questions.delete(interaction.id)) return;
      const answers =
        outcome.answers?.map((a) => ({
          question: clip(this.redact(a.question), LIMITS.answerChars),
          answer: clip(this.redact(a.answer), LIMITS.answerChars),
          ...(a.optionId ? { optionId: a.optionId } : {}),
        })) ?? null;
      this.state('question.resolved', () => ({
        requestId: interaction.id,
        answers,
        status: outcome.status,
        ...resolvedBy,
      }));
    } else {
      if (!this.plans.delete(interaction.id)) return;
      const { decision } = outcome;
      this.state('plan.resolved', () => ({
        requestId: interaction.id,
        decision: decision.decision,
        ...(decision.decision === 'approve' ? { plan: this.plan(decision.plan) } : {}),
        status: outcome.status,
        ...resolvedBy,
      }));
    }
    this.syncWaiting();
  }

  /**
   * M17 — una concesión se abrió o terminó. Renovar la de una tool y target
   * sustituye la anterior (como hace quien reduce `grant.created`).
   */
  private onGrant(change: GrantChange): void {
    const { grant } = change;
    if (change.type === 'created') {
      for (const [id, g] of this.grants) {
        if (g.tool === grant.tool && g.target === grant.target) this.grants.delete(id);
      }
      this.grants.set(grant.id, { ...grant });
      this.state('grant.created', () => ({ grant: { ...grant } }));
      return;
    }
    if (!this.grants.delete(grant.id)) return;
    this.state('grant.ended', () => ({ grantId: grant.id, reason: change.reason }));
  }

  private plan(plan: { summary: string; steps: ProtocolPlan['steps'] }): ProtocolPlan {
    return {
      summary: clip(this.redact(plan.summary), LIMITS.planStepChars),
      steps: plan.steps.slice(0, LIMITS.planSteps).map((s) => ({
        id: s.id,
        title: clip(this.redact(s.title), LIMITS.planStepChars),
        ...(s.detail !== undefined
          ? { detail: clip(this.redact(s.detail), LIMITS.planStepChars) }
          : {}),
        status: s.status,
      })),
    };
  }

  /** ¿Está el run en pausa de verdad? Lo dice el runtime, no quien la pidió. */
  private paused(): boolean {
    return this.host.agent.pause.state === 'paused';
  }

  /**
   * El run espera a una persona, está en pausa, o deja de estarlo: `run.updated`
   * y el resumen. En pausa no hay nada del agente avanzando, así que gana a
   * cualquier otra espera.
   */
  private syncWaiting(): void {
    const run = this.run;
    if (!run || !this.runActive) return;
    const status: ProtocolRun['status'] = this.paused()
      ? 'paused'
      : this.approvals.size + this.plans.size > 0
        ? 'waiting_approval'
        : this.questions.size > 0
          ? 'waiting_input'
          : 'running';
    if (run.status === status) return;
    run.status = status;
    this.state('run.updated', () => ({ run: this.runCopy() }));
    this.state('session.updated', () => ({ session: this.session() }));
  }

  private job(job: BackgroundJob): ProtocolJob {
    return {
      id: job.id,
      sessionId: this.sessionId,
      command: job.command,
      cwd: job.cwd,
      status: job.status,
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      startedAt: job.startedAt,
      ...(job.endedAt !== undefined ? { endedAt: job.endedAt } : {}),
      scope: job.owner.scope,
    };
  }

  private redact(text: string): string {
    return redactText(text, this.host.config);
  }

  // ---------------------------------------------------------------------------
  // Del runtime al protocolo
  // ---------------------------------------------------------------------------

  /** Un fallo al traducir se registra y se descarta: publicar no puede romper el turno. */
  private guarded(fn: () => void): void {
    if (this.closed || this.released) return;
    try {
      fn();
    } catch (err) {
      log.error('publish failed', { sessionId: this.sessionId, err });
    }
  }

  private onObservation(o: AgentObservation): void {
    if (o.type === 'turn_started') return this.startRun(o.kind, o.input);
    if (o.type === 'turn_ended') return this.endRun(o.kind, o.stopReason);
    this.onEvent(o.event, undefined);
  }

  private startRun(kind: AgentTurnKind, input: string): void {
    const text = this.redact(this.nextInput ?? input);
    this.nextInput = null;
    if (!this.title) this.title = clip(text.replace(/\s+/g, ' ').trim(), TITLE_CHARS);
    this.toolCalls = new Map();
    this.subagents = new Map();
    this.subText.clear();
    this.main.text = '';
    this.main.reasoning = '';
    this.lastFatal = null;
    this.run = {
      id: newRunId(),
      sessionId: this.sessionId,
      kind,
      input: clip(text, INPUT_CHARS),
      ...(text.length > INPUT_CHARS ? { inputTruncated: true } : {}),
      ...(this.nextVia ? { via: this.nextVia } : {}),
      mode: this.nextMode,
      status: 'running',
      startedAt: this.now(),
      counters: {
        llmCalls: 0,
        toolCalls: 0,
        toolErrors: 0,
        blocked: 0,
        memoryReads: 0,
        memoryWrites: 0,
        subagents: 0,
        jobs: 0,
      },
    };
    this.nextMode = 'normal';
    this.nextVia = undefined;
    this.runActive = true;
    this.state('run.started', () => ({ run: this.runCopy() }));
    this.state('session.updated', () => ({ session: this.session() }));
  }

  private endRun(_kind: AgentTurnKind, stopReason: string | null): void {
    if (!this.run || !this.runActive) return;
    for (const id of [...this.subText.keys()]) this.closeText(id);
    this.closeText(undefined);
    const run = this.run;
    run.endedAt = this.now();
    // Sin `done` el turno se abandonó o lanzó: no terminó, falló.
    const reason = (stopReason ?? 'error') as NonNullable<ProtocolRun['stopReason']>;
    run.stopReason = reason;
    const type: StateEventType =
      reason === 'cancelled'
        ? 'run.cancelled'
        : reason === 'error'
          ? 'run.failed'
          : 'run.completed';
    run.status = reason === 'cancelled' ? 'cancelled' : reason === 'error' ? 'failed' : 'completed';
    if (run.status === 'failed') {
      run.error = clip(this.lastFatal ?? 'The turn ended without a result.', INPUT_CHARS);
    }
    // El evento de cierre va **dentro** del run; la sesión pasa a `idle` después.
    this.state(type as 'run.completed', () => ({ run: this.runCopy() }));
    this.runActive = false;
    this.state('session.updated', () => ({ session: this.session() }));
  }

  private runCopy(): ProtocolRun {
    const run = this.run!;
    return { ...run, counters: { ...run.counters } };
  }

  private textScope(subagentId: string | undefined): TextScope {
    if (!subagentId) return this.main;
    let scope = this.subText.get(subagentId);
    if (!scope) this.subText.set(subagentId, (scope = { text: '', reasoning: '' }));
    return scope;
  }

  /** Cierra el bloque de texto abierto con un `message.completed` que lo trae entero. */
  private closeText(subagentId: string | undefined): void {
    const scope = this.textScope(subagentId);
    const text = scope.text;
    scope.text = '';
    scope.reasoning = '';
    if (subagentId) this.subText.delete(subagentId);
    if (text) this.state('message.completed', () => ({ text }), subagentId);
  }

  private onEvent(event: AgentEvent, subagentId: string | undefined): void {
    const run = this.run;
    if (!run || !this.runActive) return;
    switch (event.type) {
      case 'text_delta': {
        const scope = this.textScope(subagentId);
        if (scope.text.length < PARTIAL_CHARS) scope.text += event.delta;
        this.volatile('message.delta', event.delta, subagentId);
        return;
      }
      case 'thinking': {
        const scope = this.textScope(subagentId);
        if (scope.reasoning.length < PARTIAL_CHARS) scope.reasoning += event.text;
        this.volatile('reasoning.delta', event.text, subagentId);
        return;
      }
      case 'tool_call_start':
        // Empieza una tool: el bloque de texto anterior está cerrado. La llamada
        // se anuncia cuando se conocen sus argumentos (`tool_call_ready`).
        this.closeText(subagentId);
        return;
      case 'tool_call_ready': {
        this.closeText(subagentId);
        const call = this.toolCall(event.id, event.name, subagentId);
        call.state = 'running';
        call.description = clip(
          this.redact(describeCall({ id: event.id, name: event.name, input: event.input })),
          INPUT_CHARS,
        );
        const target = safeTarget(event.name, event.input);
        if (target) call.target = target;
        run.counters.toolCalls++;
        this.state('tool.started', () => ({ call: { ...call } }), subagentId);
        return;
      }
      case 'tool_result': {
        const call = this.toolCall(event.id, event.name, subagentId);
        call.state = 'completed';
        call.output = clip(this.redact(event.result), OUTPUT_CHARS);
        if (!subagentId && event.name === 'send_document' && event.document) {
          call.document = event.document;
        }
        call.durationMs = count(event.durationMs);
        this.state('tool.completed', () => ({ call: { ...call } }), subagentId);
        return;
      }
      case 'tool_error': {
        const call = this.toolCall(event.id, event.name, subagentId);
        call.error = clip(this.redact(event.error), OUTPUT_CHARS);
        if (event.blocked) {
          // Vetada por el runtime: no llegó a ejecutarse, no es un fallo de la tool.
          call.state = 'blocked';
          run.counters.blocked++;
          const source = event.blocked;
          this.state('tool.blocked', () => ({ call: { ...call }, source }), subagentId);
          return;
        }
        call.state = 'error';
        run.counters.toolErrors++;
        this.state(
          'tool.failed',
          () => ({ call: { ...call }, recoverable: event.recoverable }),
          subagentId,
        );
        return;
      }
      case 'image_shared': {
        const image = { ...event.image, callId: event.id };
        this.state('image.shared', () => ({ image }), subagentId);
        return;
      }
      case 'memory_retrieved': {
        run.counters.memoryReads++;
        const at = this.now();
        const decisions = event.decisions.map((d) => ({ id: d.id, title: d.title }));
        this.state(
          'memory.read',
          () => ({
            memory: {
              kind: 'read' as const,
              source: 'tool' as const,
              decisions,
              runId: run.id,
              at,
            },
          }),
          subagentId,
        );
        return;
      }
      case 'context_compressed':
        this.state(
          'context.compressed',
          () => ({
            tokensBefore: count(event.tokensBefore),
            tokensAfter: count(event.tokensAfter),
            roundsCompressed: count(event.roundsCompressed),
          }),
          subagentId,
        );
        return;
      case 'todo_updated':
        this.todos = event.items.map((t) => ({ id: t.id, title: t.title, status: t.status }));
        this.state('todo.updated', () => ({
          items: this.todos.map((t) => ({ ...t })),
          stale: count(event.stale),
        }));
        return;
      case 'plan_step_update':
        this.state('plan.step_updated', () => ({ stepId: event.stepId, status: event.status }));
        return;
      case 'subagent_started': {
        run.counters.subagents++;
        const subagent: ProtocolSubagent = {
          id: event.subagentId,
          runId: run.id,
          profile: event.profile,
          task: clip(this.redact(event.task), TASK_CHARS),
          status: 'running',
        };
        this.remember(this.subagents, subagent.id, subagent);
        this.state('subagent.started', () => ({ subagent: { ...subagent } }));
        return;
      }
      case 'subagent_completed': {
        this.closeText(event.subagentId);
        const known = this.subagents.get(event.subagentId);
        const { result } = event;
        const subagent: ProtocolSubagent = {
          id: event.subagentId,
          runId: run.id,
          profile: known?.profile ?? '',
          task: known?.task ?? '',
          status: result.status,
          summary: clip(this.redact(result.summary), OUTPUT_CHARS),
          filesChanged: result.filesChanged.map((f) => ({ path: f.path, action: f.action })),
          iterations: count(result.usage.iterations),
          durationMs: count(result.usage.durationMs),
          ...(result.error ? { error: clip(this.redact(result.error), INPUT_CHARS) } : {}),
        };
        this.remember(this.subagents, subagent.id, subagent);
        this.state('subagent.completed', () => ({ subagent: { ...subagent } }));
        return;
      }
      case 'subagent_event':
        // Profundidad 1: el evento de un hijo nunca es a su vez de un nieto.
        if (event.event.type !== 'subagent_event') this.onEvent(event.event, event.subagentId);
        return;
      case 'runtime_updates':
        // Lo entregado abre otra petición al modelo: lo que llevaba escrito es
        // un bloque terminado, no el principio del siguiente.
        this.closeText(subagentId);
        this.state('steering.delivered', () => ({
          ids: event.userMessages.map((m) => m.id),
          jobs: count(event.jobs),
        }));
        return;
      case 'warning':
        this.warn(event.message);
        return;
      case 'error': {
        const message = clip(this.redact(event.message), INPUT_CHARS);
        if (event.fatal && !subagentId) this.lastFatal = message;
        this.state('error', () => ({ message, fatal: event.fatal }), subagentId);
        return;
      }
      // El final del turno llega por `turn_ended`, que también cubre el turno
      // abandonado. Planes y preguntas son solicitudes pendientes de una
      // decisión: se publican cuando se abren y se resuelven (`onInteraction`).
      case 'done':
      case 'plan_proposed':
      case 'questions_asked':
      case 'questions_answered':
      case 'subagent_progress':
      case 'job_notice':
        return;
    }
  }

  private toolCall(id: string, name: string, subagentId: string | undefined): ProtocolToolCall {
    const key = `${subagentId ?? ''}:${id}`;
    let call = this.toolCalls.get(key);
    // Un id ya cerrado que vuelve a aparecer es otra llamada (los ids del modelo se repiten).
    if (!call || call.state === 'completed' || call.state === 'error') {
      call = {
        id,
        runId: this.run!.id,
        ...(subagentId ? { subagentId } : {}),
        name,
        state: 'pending',
        description: name,
        startedAt: this.now(),
      };
      this.remember(this.toolCalls, key, call);
    }
    return call;
  }

  /** Guarda en un mapa acotado: al pasarse, se olvida lo más antiguo. */
  private remember<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > RUN_ITEMS) map.delete(map.keys().next().value as string);
  }

  // ---------------------------------------------------------------------------
  // Numeración y cola local
  // ---------------------------------------------------------------------------

  /**
   * Emite un evento de estado. Numera **antes** de construir los datos, para
   * que un `session` dentro del evento lleve el mismo `seq` que el evento.
   */
  private state<T extends StateEventType>(
    type: T,
    data: () => StateEventData[T],
    subagentId?: string,
    /** No es del run en curso aunque lo haya (`reminder.due`): sale sin `runId`. */
    outsideRun = false,
  ): void {
    if (this.released) return;
    this.seqValue++;
    this.updatedAt = this.now();
    const event = {
      type,
      sessionId: this.sessionId,
      at: this.updatedAt,
      seq: this.seqValue,
      ...(this.runActive && this.run && !outsideRun ? { runId: this.run.id } : {}),
      ...(subagentId ? { subagentId } : {}),
      data: data(),
    } as ProtocolStateEvent;
    const before = this.transcript;
    this.transcript = applyTranscriptEvent(before, event);
    if (this.transcript !== before && this.onTranscript) {
      const known = new Set(before.messages);
      const changed = this.transcript.messages.filter((m) => !known.has(m));
      if (changed.length > 0) {
        try {
          this.onTranscript(changed.map((m) => ({ ...m })));
        } catch (err) {
          log.warn('transcript observer failed', { sessionId: this.sessionId, err });
        }
      }
    }
    this.enqueue(event);
  }

  private volatile(type: VolatileEventType, text: string, subagentId?: string): void {
    if (!text || this.released) return;
    const runId = this.runActive && this.run ? this.run.id : undefined;
    // Agrupación: dos fragmentos seguidos del mismo bloque son uno más largo.
    const last = this.queue[this.queue.length - 1] as ProtocolVolatileEvent | undefined;
    if (
      last &&
      last.type === type &&
      last.after === this.seqValue &&
      last.subagentId === subagentId &&
      last.data.text.length + text.length <= DELTA_CHARS
    ) {
      last.data = { text: last.data.text + text };
      return;
    }
    this.enqueue({
      type,
      sessionId: this.sessionId,
      at: this.now(),
      after: this.seqValue,
      ...(runId ? { runId } : {}),
      ...(subagentId ? { subagentId } : {}),
      data: { text },
    } as ProtocolVolatileEvent);
  }

  private enqueue(event: ProtocolEvent): void {
    this.queue.push(event);
    if (this.queue.length > this.maxQueue) {
      // Primero lo que se puede perder sin consecuencias.
      const before = this.queue.length;
      this.queue = this.queue.filter((e) => 'seq' in e);
      const dropped = before - this.queue.length;
      if (dropped > 0) {
        log.debug('volatile events dropped', { sessionId: this.sessionId, dropped });
      }
      if (this.queue.length > this.maxQueue) {
        // Ni así cabe: se pierde el tramo entero y el sink resincroniza.
        log.warn('local queue overflow, resync required', {
          sessionId: this.sessionId,
          dropped: this.queue.length,
        });
        this.queue = [];
        this.overflowed = true;
      }
    }
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      setImmediate(() => this.flush());
    }
  }

  /** Publica un aviso de la sesión (`warning`), redactado y recortado. */
  warn(message: string): void {
    this.state('warning', () => ({ message: clip(this.redact(message), INPUT_CHARS) }));
  }

  /**
   * M21 — un recordatorio que vence (`reminder.due`): se publica **fuera** de
   * cualquier run. Solo informa: no lleva acciones y no entra en la
   * conversación (`applyTranscriptEvent` lo ignora).
   */
  reminderDue(reminder: ProtocolReminder): void {
    this.state('reminder.due', () => ({ reminder: { ...reminder } }), undefined, true);
  }

  /**
   * M22 — un aviso de un vigilante (`watch.notice`): también fuera de cualquier
   * run y sin entrar en la conversación. El texto trae lo que dijo el conector,
   * así que sale redactado, como todo lo que publica la sesión.
   */
  watchNotice(notice: ProtocolWatchNotice): void {
    this.state(
      'watch.notice',
      () => ({ notice: { ...notice, text: this.redact(notice.text) } }),
      undefined,
      true,
    );
  }

  /**
   * M23 — un aviso de degradación (`health.notice`), como `watch.notice`:
   * fuera de cualquier run, sin entrar en la conversación y redactado (el
   * motivo de un fallo puede traer lo que dijo el conector).
   */
  healthNotice(notice: ProtocolHealthNotice): void {
    this.state(
      'health.notice',
      () => ({ notice: { ...notice, text: this.redact(notice.text) } }),
      undefined,
      true,
    );
  }

  /** Entrega al sink lo que haya en la cola. Nunca lanza. */
  flush(): void {
    this.flushScheduled = false;
    if (this.released) return;
    const overflowed = this.overflowed;
    const events = this.queue;
    this.overflowed = false;
    this.queue = [];
    try {
      if (overflowed) this.sink.onOverflow();
      if (events.length > 0) this.sink.onEvents(events);
    } catch (err) {
      log.error('sink failed', { sessionId: this.sessionId, err });
    }
  }
}

function safeTarget(name: string, input: Record<string, unknown>): string | null {
  try {
    return targetOfCall(name, JSON.stringify(input));
  } catch {
    return null;
  }
}
