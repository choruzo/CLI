/**
 * Conversación nueva sin espera (`docs/protocol.md` §22.1): la nueva se abre al
 * momento con lo que ya se sabía y los últimos mensajes de la anterior
 * (`provisionalInherited`), y aquí, en segundo plano, se compactan las
 * archivadas que faltan (`inherited.pending`) y se sustituye lo provisional.
 *
 *  - **Un turno manda.** Al empezar uno se corta (`pause`): un modelo local
 *    atiende de una en una, y lo heredado no cambia a mitad de un turno. Se
 *    retoma cuando la sesión lleva un rato en reposo.
 *  - **Paso a paso.** Cada archivada compactada se guarda antes de seguir con la
 *    siguiente. Lo que quede pendiente sobrevive a un reinicio y se retoma al
 *    volver a montar la sesión.
 *  - **Un fallo no pierde nada**: la archivada sigue en disco y lo provisional
 *    se queda. Se reintenta con espera; agotados los intentos, se avisa.
 */
import type { InheritedMemory } from '../conversation/inherited.js';
import { settleInherited } from '../conversation/inherited.js';
import type { SessionConversation } from '../conversation/session-conversation.js';
import { getLogger } from '../logging/index.js';

const log = getLogger('daemon');

export interface CarryOverTimings {
  /** Reposo tras un turno antes de retomarlo. */
  idleMs: number;
  /** Espera antes de cada reintento; agotados, se deja para el próximo montaje. */
  retryMs: readonly number[];
}

export const CARRY_OVER_TIMINGS: CarryOverTimings = {
  idleMs: 15_000,
  retryMs: [30_000, 120_000, 600_000],
};

/** Las conversaciones archivadas, para escribir en ellas (`SessionArchive`). */
export interface ArchivedConversations {
  /** `null`: ya no está. @throws si está y no se puede abrir. */
  openArchived(sessionId: string): { conversation: SessionConversation; close(): void } | null;
  /** Ya no hace falta: su memoria pasó a la siguiente. */
  releaseArchived(sessionId: string): void;
}

export interface CarryOverTarget {
  readonly sessionId: string;
  inherited(): InheritedMemory | null;
  /** Compacta entera una archivada con los modelos de memoria de esta sesión. */
  compact(
    archived: SessionConversation,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; cancelled: boolean; error: string }>;
  /** Guarda y adopta lo heredado; llega al modelo en el siguiente turno. */
  adopt(next: InheritedMemory): void;
  warn(message: string): void;
}

export class CarryOver {
  private running: { job: Promise<void>; abort: AbortController } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private failures = 0;
  private paused = false;
  private closed = false;

  constructor(
    private readonly target: CarryOverTarget,
    private readonly archive: ArchivedConversations,
    private readonly timings: CarryOverTimings = CARRY_OVER_TIMINGS,
  ) {}

  private get pending(): readonly string[] {
    return this.target.inherited()?.pending ?? [];
  }

  start(delayMs = 0): void {
    if (this.closed || this.paused || this.timer || this.pending.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.launch();
    }, delayMs);
    this.timer.unref();
  }

  /** Empieza un turno: se corta lo que haya en marcha. No espera. */
  pause(): void {
    this.paused = true;
    this.stop();
  }

  /** Acabó el turno. */
  resume(): void {
    this.paused = false;
    if (this.failures <= this.timings.retryMs.length) this.start(this.timings.idleMs);
  }

  /** Corta y espera: después no se toca ningún fichero. */
  async close(): Promise<void> {
    this.closed = true;
    this.stop();
    await this.running?.job;
  }

  private stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.running?.abort.abort();
  }

  private async launch(): Promise<void> {
    // El anterior, ya cortado, puede estar soltando aún el cerrojo de la archivada.
    await this.running?.job;
    if (this.closed || this.paused || this.running) return;
    const abort = new AbortController();
    const job = this.run(abort.signal)
      .catch((err: unknown) => (err instanceof Error ? err.message : String(err)))
      .then((error) => {
        this.running = null;
        if (error !== null && !abort.signal.aborted) this.failed(error);
      });
    this.running = { job, abort };
    await job;
  }

  /** Compacta lo pendiente, de la más antigua a la última. Devuelve el fallo, o `null`. */
  private async run(signal: AbortSignal): Promise<string | null> {
    for (;;) {
      const current = this.target.inherited();
      const id = current?.pending?.[0];
      if (!current || !id) return null;
      const files = this.archive.openArchived(id);
      if (!files) {
        log.warn('archived conversation missing', { sessionId: this.target.sessionId, from: id });
        this.target.adopt(settleInherited(current, id, null));
        continue;
      }
      try {
        const { conversation } = files;
        // La primera ya trae lo que heredó; las demás, lo que se acaba de fundir.
        if (current.settled) {
          const { pending: _p, recent: _r, settled: _s, ...carried } = current;
          conversation.adoptInherited({ ...carried, sessionId: id });
        }
        const done = await this.target.compact(conversation, signal);
        if (signal.aborted) return null;
        if (!done.ok) return done.cancelled ? null : done.error;
        this.target.adopt(settleInherited(current, id, conversation));
      } finally {
        files.close();
      }
      this.archive.releaseArchived(id);
      this.failures = 0;
      log.info('previous conversation carried over', {
        sessionId: this.target.sessionId,
        from: id,
        left: this.pending.length,
      });
    }
  }

  private failed(error: string): void {
    const delay = this.timings.retryMs[this.failures++];
    log.warn('previous conversation not carried over', {
      sessionId: this.target.sessionId,
      error,
      retry: delay !== undefined,
    });
    if (delay !== undefined) this.start(delay);
    else {
      this.target.warn(
        'The previous conversation could not be summarized, so only its last messages were ' +
          `carried over. It is archived and will be tried again when the daemon restarts: ${error}`,
      );
    }
  }
}
