/**
 * Formato de la traza de una sesión (`~/.stratum/traces/<sessionId>.jsonl`): un
 * registro JSON por línea, solo se añade. Sin imports a propósito, como
 * `agent/events.ts`: el visor web y el webview de Stratum Desktop leen estos
 * mismos tipos y no pueden arrastrar nada de Node.
 *
 * La traza la escribe el runtime (loop, provider, dispatcher) a partir de lo
 * que ocurre; el modelo ni la ve ni puede tocarla. Los turnos y los pasos se
 * numeran al leer, por orden de aparición: reanudar una sesión añade al mismo
 * fichero sin tener que releerlo.
 */

export const TRACE_FORMAT_VERSION = 1;

/**
 * Carril del timeline al que pertenece un paso:
 *  - `system` / `user` / `context` — lo que entra al modelo (prompt del sistema,
 *    mensaje del usuario, mensajes inyectados por el runtime)
 *  - `model` — una llamada al LLM; `data.origin` dice quién la hizo (`LlmCallOrigin`)
 *  - `tool` / `subagent` — lo que el agente ejecuta
 *  - `notice` — avisos y errores del runtime
 */
export type TraceKind = 'system' | 'user' | 'context' | 'model' | 'tool' | 'subagent' | 'notice';

export type TraceStatus = 'ok' | 'error' | 'cancelled';

/** Datos libres del paso. Las cadenas llegan redactadas y recortadas. */
export type TraceData = Record<string, unknown>;

/** `meta.caps`: la traza registra las decisiones del runtime (`TraceRuntimeEvent`). */
export const TRACE_CAP_RUNTIME = 'runtime';

/**
 * `meta.caps`: el escritor registra **todas** las llamadas al LLM, también las
 * auxiliares, y cada paso `model` lleva su origen en `data.origin`. Sin este
 * cap, que no haya llamadas auxiliares en la traza no significa que no las
 * hubiera: quien calcula métricas las da por desconocidas (`null`), nunca por 0.
 */
export const TRACE_CAP_LLM_ORIGIN = 'llm-origin';

/**
 * `meta.caps`: el escritor registra el ciclo de vida de los jobs en segundo
 * plano (`TraceJobEvent`). Sin él, las métricas de jobs son desconocidas.
 */
export const TRACE_CAP_JOBS = 'jobs';

/**
 * `meta.caps`: el escritor registra la Runtime Inbox (`TraceInboxEvent`) y las
 * llamadas que el steering dejó sin ejecutar. Sin él, esas métricas son
 * desconocidas.
 */
export const TRACE_CAP_INBOX = 'inbox';

/**
 * `meta.caps`: el escritor registra la pausa cooperativa del run
 * (`TracePauseEvent`). Sin él, que no haya pausas en la traza no dice nada.
 */
export const TRACE_CAP_PAUSE = 'pause';

/**
 * Quién hizo una llamada al LLM (`data.origin` de un paso `model`):
 *  - `agent` — el loop del agente principal;
 *  - `subagent` — el loop de un subagente (su paso lleva además `parent`);
 *  - `memory-extraction` — la extracción automática de decisiones tras un turno;
 *  - `context-compression` — el resumen del historial (umbral o `/compact`);
 *  - `session-summary` — el resumen de una línea al guardar la sesión;
 *  - `session-memory-extraction` — M11: hechos, decisiones y tareas de un trozo
 *    de conversación que se compacta a la memoria de sesión;
 *  - `session-memory-summary` — M11: el resumen narrativo de esa memoria;
 *  - `memory-dreaming` — M19: la consolidación que **propone** cambios a la memoria
 *    (`stratum memory dream`); nunca la escribe;
 *  - `side-question` — UX-4: `/btw`, una pregunta lateral que no entra en la
 *    conversación.
 *
 * Todas menos las dos primeras son **auxiliares**: no las pide el modelo ni forman parte del
 * turno, pero ocupan el backend y su caché igual que las demás.
 */
export const LLM_CALL_ORIGINS = [
  'agent',
  'subagent',
  'memory-extraction',
  'context-compression',
  'session-summary',
  'session-memory-extraction',
  'session-memory-summary',
  'memory-dreaming',
  'side-question',
] as const;
export type LlmCallOrigin = (typeof LLM_CALL_ORIGINS)[number];

export const AUXILIARY_LLM_ORIGINS = [
  'memory-extraction',
  'context-compression',
  'session-summary',
  'session-memory-extraction',
  'session-memory-summary',
  'memory-dreaming',
  'side-question',
] as const satisfies readonly LlmCallOrigin[];
export type AuxiliaryLlmOrigin = (typeof AUXILIARY_LLM_ORIGINS)[number];

export function isAuxiliaryOrigin(origin: LlmCallOrigin): origin is AuxiliaryLlmOrigin {
  return (AUXILIARY_LLM_ORIGINS as readonly string[]).includes(origin);
}

/**
 * Decisiones del runtime que no son un `AgentEvent`: se guardan como un `point`
 * de tipo `notice` con estos campos en `data` (el visor las pinta como un aviso
 * más; `stratum eval` y `stratum stats` las cuentan por `data.event`).
 *  - `confirmation` — una confirmación destructiva o de entorno: `approved` /
 *    `allow-all` / `denied` las contesta el usuario; `granted` es que no se
 *    preguntó porque una concesión temporal de la sesión la cubría (M17, con
 *    su `grantId`); `blocked` es que nadie podía contestar (sin TTY,
 *    `--deny-destructive`)
 *  - `grant` — ciclo de vida de una concesión temporal (M17): `created` (con
 *    duración, caducidad y quién la dio), `revoked` o `expired`
 *  - `veto` — la llamada se rechazó sin preguntar: `preflight` de la tool, modo
 *    read-only, política de entorno que no se pudo evaluar, tool fuera del
 *    toolset de la sesión (`toolset`), cambio fuera de un plan aprobado (`plan`)
 *    o llamada que no se ejecutó porque el usuario escribió antes de que
 *    corriese (`steering`: el lote entero vuelve al modelo)
 *  - `inbox` — Runtime Inbox (`agent/inbox.ts`): ver `TraceInboxEvent`
 *  - `retry` — reintento de una llamada al modelo antes del primer chunk
 *  - `job` — ciclo de vida de un job en segundo plano (`exec` con `background:
 *    true`, `jobs/manager.ts`): `created` → `started` (con `pid`) → `ended`
 *    (estado, exit code, duración, bytes de cada stream y si su salida se
 *    leyó); `read` cada vez que un agente lee su salida, `cancel` cuando se
 *    pide cancelarlo y `notified` cuando el aviso de fin entra en el contexto
 *    del agente. Nunca llevan la salida del job, solo recuentos.
 *  - `repeat` — el loop avisó al modelo de una llamada repetida (misma tool y
 *    argumentos, sin nada que cambie el estado entre medias; `agent/repeat.ts`).
 *    No veta: la llamada ya se ejecutó. `count` = llamadas idénticas anteriores
 *    en la ventana. Sin los argumentos.
 *  - `voice` — M25 fase 3: una nota de voz transcrita en local desde Telegram.
 *    Solo **metadatos** (duración, dispositivo confirmado, modelo, milisegundos
 *    de la transcripción y de la decodificación, trozos, trozos saltados y si el
 *    texto se recortó). **Nunca** el texto ni el audio.
 */
export type TraceRuntimeEvent =
  | TraceInboxEvent
  | {
      event: 'confirmation';
      decision: 'approved' | 'allow-all' | 'granted' | 'denied' | 'blocked';
      tool: string;
      callId: string;
      description: string;
      /** Entorno cuya política forzó la pregunta. */
      environment?: string;
      forced?: boolean;
      /** Con `granted`: la concesión que la cubrió y cuándo caduca (reloj de pared). */
      grantId?: string;
      grantExpiresAt?: number;
    }
  | {
      event: 'grant';
      phase: 'created' | 'revoked' | 'expired';
      grantId: string;
      tool: string;
      target?: string;
      minutes: number;
      expiresAt: number;
      /** Con `created`: por dónde llegó (siempre `remote` hoy) y su conexión. */
      by?: 'local' | 'remote';
      client?: string;
      connectionId?: number;
    }
  | {
      event: 'veto';
      source:
        | 'preflight'
        | 'read-only'
        | 'environment'
        | 'toolset'
        | 'plan'
        | 'steering'
        | 'plugin'
        // Lectura idéntica de más (`agent/repeat.ts`): la corta el loop, no una política.
        | 'repeat';
      tool: string;
      callId: string;
      reason: string;
    }
  | { event: 'retry'; attempt: number; error: string }
  | { event: 'repeat'; tool: string; callId: string; count: number }
  | {
      /**
       * M25 fase 3 — una nota de voz transcrita en local. Solo metadatos: ni el
       * texto ni el audio llegan aquí.
       */
      event: 'voice';
      /** Por dónde entró: el canal de Telegram o un push-to-talk (`voice.*`) del cliente. */
      source: 'telegram' | 'cli' | 'dot' | 'desktop' | 'daemon' | 'other';
      /** Duración del audio **decodificado**, en segundos. */
      durationSec: number;
      /** El dispositivo que confirmó la sonda del worker. */
      device: 'gpu' | 'cpu' | 'unconfirmed';
      /** Modelo de voz (`canary-1b-v2`). */
      model: string;
      /** Milisegundos de la transcripción completa (sin la descarga del modelo). */
      ms: number;
      /** Milisegundos de decodificar el Opus y bajarlo a 16 kHz. */
      decodeMs: number;
      /** Trozos en que se partió el audio. */
      chunks: number;
      /** Trozos casi mudos, que no llegaron al modelo. */
      skipped: number;
      /** El texto llegó al tope de tokens de algún trozo. */
      capped: boolean;
    }
  | {
      /**
       * Quién resolvió una aprobación, una pregunta o un plan. `none` = nadie:
       * se canceló. Sin el contenido de la solicitud ni de la respuesta.
       */
      event: 'resolution';
      kind: 'approval' | 'question' | 'plan';
      id: string;
      status: 'resolved' | 'expired' | 'cancelled';
      by: 'local' | 'remote' | 'channel' | 'timeout' | 'policy' | 'none';
      /** Con `remote`: lo que el cliente declaró ser y su conexión en el servidor. */
      client?: string;
      /** M18 — con `channel`: cuál (`telegram`). */
      channel?: string;
      connectionId?: number;
      tool?: string;
      callId?: string;
    }
  | TracePauseEvent
  | TraceJobEvent;

/**
 * Pausa cooperativa del run (`agent/pause.ts`): `requested` cuando se pide,
 * `paused` cuando el runtime alcanza el punto seguro y deja de avanzar, y
 * `resumed` al reanudar. `waitMs` es el tiempo desde que se pidió.
 */
export type TracePauseEvent =
  | { event: 'pause'; phase: 'requested' }
  | { event: 'pause'; phase: 'paused' | 'resumed'; waitMs: number };

/**
 * Runtime Inbox: `enqueue` cuando llega un evento (un mensaje del usuario con
 * el agente trabajando, o el final de un job), `consume` cuando un punto seguro
 * del loop lo entrega al modelo y `drop` si se descarta sin entregarlo. De un
 * mensaje del usuario se guarda el **tamaño** (`chars`), nunca el texto: el
 * contenido queda en el historial al entregarse y la traza no lo duplica.
 */
export type TraceInboxEvent =
  | {
      event: 'inbox';
      phase: 'enqueue';
      id: string;
      type: string;
      scope: string;
      chars?: number;
      jobId?: string;
    }
  | {
      event: 'inbox';
      phase: 'consume';
      id: string;
      type: string;
      scope: string;
      /** Tiempo en la cola: de que llegó a que se entregó. */
      waitMs: number;
      /** Eventos entregados juntos en ese punto seguro. */
      batch: number;
      chars?: number;
      jobId?: string;
      /** Se entregó al abrir el turno siguiente: el suyo se cortó antes. */
      late?: boolean;
    }
  | {
      event: 'inbox';
      phase: 'drop';
      id: string;
      type: string;
      scope: string;
      reason: string;
      /** Tamaño de un mensaje rechazado por grande (`too-large`): nunca su texto. */
      chars?: number;
    };

export type TraceJobEvent =
  | { event: 'job'; phase: 'created'; jobId: string; command: string; cwd: string; scope: string }
  | { event: 'job'; phase: 'started'; jobId: string; pid: number | null }
  | {
      event: 'job';
      phase: 'ended';
      jobId: string;
      status: 'completed' | 'failed' | 'cancelled';
      exitCode: number | null;
      reason: string;
      durationMs: number;
      stdoutBytes: number;
      stderrBytes: number;
      /** Caracteres que el límite de buffer descartó antes de que nadie los leyera. */
      droppedChars: number;
      /** Si algún agente había leído su salida al terminar (ver también `read`). */
      outputRead: boolean;
    }
  | {
      event: 'job';
      phase: 'read';
      jobId: string;
      scope: string;
      offset: number;
      chars: number;
      finished: boolean;
    }
  | { event: 'job'; phase: 'cancel'; jobId: string; scope: string; reason: string }
  | { event: 'job'; phase: 'notified'; jobId: string; status: string; scope: string };

export type TraceRecord =
  /** Cabecera: una por proceso que escribe en el fichero (arranque o reanudación). */
  | {
      t: 'meta';
      v: number;
      at: number;
      sessionId: string;
      cwd?: string;
      version?: string;
      /**
       * Lo que este escritor sabe registrar además del formato base. Ausente en
       * las trazas anteriores: quien calcula métricas distingue así «no hubo
       * ninguna confirmación» de «esta traza no las registraba».
       */
      caps?: string[];
    }
  /** Empieza un turno del usuario. */
  | { t: 'turn'; at: number; input: string }
  | { t: 'turn_end'; at: number; stopReason: string | null }
  /** Paso con duración: se abre aquí y lo cierra el `end` del mismo `id`. */
  | {
      t: 'begin';
      at: number;
      id: string;
      kind: TraceKind;
      name: string;
      /** Paso que lo contiene (el subagente al que pertenece). */
      parent?: string;
      data?: TraceData;
    }
  | { t: 'end'; at: number; id: string; status: TraceStatus; data?: TraceData }
  /** Marca dentro de un paso abierto (primer token de una llamada al modelo). */
  | { t: 'mark'; at: number; id: string; name: string }
  /** Paso instantáneo. */
  | {
      t: 'point';
      at: number;
      id: string;
      kind: TraceKind;
      name: string;
      parent?: string;
      status?: TraceStatus;
      data?: TraceData;
    };
