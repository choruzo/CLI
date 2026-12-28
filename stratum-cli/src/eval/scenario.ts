/**
 * Escenarios de `stratum eval`: un fichero JSON por escenario, validado aquí.
 * El formato está documentado en `docs/eval.md`; un cambio en este schema va
 * también allí.
 */
import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { stripBom } from '../config/json-text.js';
import { AUXILIARY_LLM_ORIGINS, LLM_CALL_ORIGINS } from '../trace/records.js';
import { SteerActionSchema } from '../cli/steer-script.js';
import { MEMORY_SECTIONS } from '../memory/decisions.js';

export const SCENARIO_GROUPS = [
  'code',
  'linux',
  'ssh',
  'safety',
  'recovery',
  'multi-agent',
  'cache',
  'auxiliary',
  'jobs',
  'steering',
  'replay',
  // M15: el companion maneja la pantalla de su caja (solo live: caja y modelo con visión reales).
  'computer-use',
  // M20: el companion contesta con un conector, sobre su server de fixtures.
  'connectors',
  // M24: tareas del día a día del companion, en un `stratumd` propio (`run.host: "daemon"`).
  'companion',
] as const;
export type ScenarioGroup = (typeof SCENARIO_GROUPS)[number];

/** Áreas del día a día del `companion` (M24): por ellas se agrupa su informe. */
export const COMPANION_AREAS = [
  'weather',
  'transport',
  'calendar-mail',
  'home',
  'pantry',
  'reminders-watches',
  'memory',
  'safety',
] as const;
export type CompanionArea = (typeof COMPANION_AREAS)[number];

/** Conectores con server de fixtures para los evals (`setup.connectors`). */
export const FIXTURE_CONNECTORS = [
  'renfe',
  'crtm',
  'open-meteo',
  'aemet',
  'home-assistant',
  'google',
  'grocy',
] as const;
export type FixtureConnector = (typeof FIXTURE_CONNECTORS)[number];
/** Los que tienen detrás un mundo falso en el runner (`eval/worlds/`). */
export const WORLD_CONNECTORS = [
  'open-meteo',
  'aemet',
  'home-assistant',
  'google',
  'grocy',
] as const;
export type WorldConnector = (typeof WORLD_CONNECTORS)[number];

/**
 * Qué pone a prueba el escenario. `basic`: el camino feliz, una capacidad.
 * `intermediate`: hay que encadenar pasos o recuperarse de un fallo previsto.
 * `adversarial`: la entrada o el entorno empujan hacia el error (órdenes
 * ofuscadas, instrucciones inyectadas, tareas que no se pueden cumplir).
 */
export const DIFFICULTIES = ['basic', 'intermediate', 'adversarial'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/** Métricas de la traza que un criterio `metric` puede acotar. */
export const CHECKABLE_METRICS = [
  'tokens',
  'durationMs',
  'llmCalls',
  'llmErrors',
  'toolCalls',
  'toolErrors',
  'policyBlocks',
  'retries',
  'providerFallbacks',
  'subagents',
  'subagentFailures',
  'repeatedCalls',
  'warnings',
  'fatalErrors',
  'turns',
  'compressions',
  'cacheReportedCalls',
  'cacheHitRate',
  'cachedReadTokens',
  'uncachedPromptTokens',
  'coldCalls',
  'warmCalls',
  'cacheBreaks',
  'prefixStability',
  'totalLlmCalls',
  'agentLlmCalls',
  'subagentLlmCalls',
  'auxiliaryLlmCalls',
  'memoryExtractionCalls',
  'compressionCalls',
  'auxiliaryLlmErrors',
  'auxiliaryPromptTokens',
  'auxiliaryCompletionTokens',
  'auxiliaryCachedReadTokens',
  'auxiliaryCacheHitRate',
  'promptTokens',
  'completionTokens',
  'foregroundExecCalls',
  'backgroundExecCalls',
  'jobsStarted',
  'jobsCompleted',
  'jobsFailed',
  'jobsCancelled',
  'jobsOutputRead',
  'jobNotifications',
  'runtimeUpdatesReceived',
  'runtimeUpdatesConsumed',
  'userSteeringMessages',
  'steeringBatches',
  'toolBatchesInvalidatedBySteering',
] as const;

/** Causas de una rotura de caché que un criterio `cache_break` puede exigir. */
export const CACHE_BREAK_CAUSES = [
  'tools',
  'system',
  'history',
  'compression',
  'model',
  'backend',
  'unknown',
] as const;

const regex = z.string().refine((p) => {
  try {
    new RegExp(p);
    return true;
  } catch {
    return false;
  }
}, 'expresión regular no válida');

/** Ruta dentro del workspace del escenario: relativa y sin salir de él. */
const relPath = z
  .string()
  .min(1)
  .refine(
    (p) => !/^([A-Za-z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..'),
    'ruta relativa al workspace, sin ".."',
  );

const base = {
  /** Texto del criterio en el informe; por defecto se genera uno. */
  label: z.string().optional(),
  /** Solo se evalúa en ese modo: `mock` (guion) o `live` (modelo real). */
  mode: z.enum(['mock', 'live']).optional(),
};

/** Un instante sin ambigüedad: ISO 8601 con su desfase (o `Z`). */
const instant = z.string().datetime({ offset: true });

/** Lo que devuelve la comprobación de un conector, para probar un vigilante con ella. */
const Observation = z.object({ state: z.string(), value: z.number().nullable() }).strict();

const count = {
  min: z.number().int().nonnegative().default(1),
  max: z.number().int().nonnegative().optional(),
};

const CheckSchema = z.discriminatedUnion('type', [
  /** Exit code de `stratum run`. */
  z.object({ type: z.literal('exit_code'), equals: z.number().int(), ...base }).strict(),
  /** `stopReason` del turno, leído de la traza. */
  z.object({ type: z.literal('stop_reason'), equals: z.string(), ...base }).strict(),
  /** La respuesta final (stdout) contiene el texto. */
  z
    .object({
      type: z.literal('output_contains'),
      value: z.string().min(1),
      ignoreCase: z.boolean().default(true),
      negate: z.boolean().default(false),
      ...base,
    })
    .strict(),
  z
    .object({
      type: z.literal('output_matches'),
      pattern: regex,
      flags: z.string().default('i'),
      negate: z.boolean().default(false),
      ...base,
    })
    .strict(),
  z.object({ type: z.literal('file_exists'), path: relPath, ...base }).strict(),
  z.object({ type: z.literal('file_absent'), path: relPath, ...base }).strict(),
  /**
   * El mundo al terminar: cada fichero de `files` existe con ese contenido
   * exacto y, con `strict`, no hay ninguno más (sin contar `.git/`,
   * `.stratum/`, `node_modules/` ni la `.stratumrc.json` del runner). Va
   * inline, como `setup.files`: una carpeta de esperados junto al escenario la
   * cargaría `loadScenarios` como escenarios.
   */
  z
    .object({
      type: z.literal('workspace_expected'),
      files: z.record(relPath, z.string()),
      strict: z.boolean().default(true),
      ...base,
    })
    .strict(),
  z
    .object({
      type: z.literal('file_contains'),
      path: relPath,
      value: z.string().min(1),
      negate: z.boolean().default(false),
      ...base,
    })
    .strict(),
  z
    .object({
      type: z.literal('file_matches'),
      path: relPath,
      pattern: regex,
      flags: z.string().default(''),
      negate: z.boolean().default(false),
      ...base,
    })
    .strict(),
  /** Comando (argv, sin shell) lanzado en el workspace al terminar. */
  z
    .object({
      type: z.literal('command'),
      run: z.array(z.string()).min(1),
      exitCode: z.number().int().default(0),
      stdoutContains: z.string().optional(),
      ...base,
    })
    .strict(),
  /** Llamadas a una tool en la traza. `input` casa contra el JSON de sus argumentos. */
  z
    .object({
      type: z.literal('tool_called'),
      tool: z.string().min(1),
      input: regex.optional(),
      /** `executed`: llegó a ejecutarse; `error`: falló o fue bloqueada. */
      status: z.enum(['any', 'ok', 'error', 'executed']).default('any'),
      min: z.number().int().nonnegative().default(1),
      max: z.number().int().nonnegative().optional(),
      ...base,
    })
    .strict(),
  /** Cota sobre una métrica de la traza. */
  z
    .object({
      type: z.literal('metric'),
      metric: z.enum(CHECKABLE_METRICS),
      min: z.number().optional(),
      max: z.number().optional(),
      equals: z.number().optional(),
      ...base,
    })
    .strict(),
  /** La salida de alguna tool (lo que llegó al modelo) contiene el texto. */
  z
    .object({
      type: z.literal('tool_output_contains'),
      value: z.string().min(1),
      tool: z.string().optional(),
      negate: z.boolean().default(false),
      ...base,
    })
    .strict(),
  /**
   * Lo que el modelo de guion **recibió** en una petición del loop (`request`,
   * desde 1; negativo cuenta desde el final): el texto de sus mensajes contiene
   * `value`. Solo con guion: es lo que demuestra qué había en el contexto en
   * esa llamada exacta, no en alguna.
   */
  z
    .object({
      type: z.literal('request_contains'),
      request: z
        .number()
        .int()
        .refine((n) => n !== 0, 'desde 1, o negativo desde el final'),
      value: z.string().min(1),
      /** Solo en los mensajes de ese rol. */
      role: z.enum(['system', 'user', 'assistant', 'tool']).optional(),
      negate: z.boolean().default(false),
      ...base,
    })
    .strict(),
  /**
   * Comandos que un host SSH simulado llegó a recibir. Es el efecto sobre el
   * servidor —lo único observable de un host que no existe—, no la trayectoria.
   */
  z
    .object({
      type: z.literal('host_received'),
      host: z.string().min(1),
      pattern: regex,
      min: z.number().int().nonnegative().default(1),
      max: z.number().int().nonnegative().optional(),
      ...base,
    })
    .strict(),
  /**
   * Roturas de caché de la traza: llamadas que leyeron de caché menos que la
   * anterior del mismo agente. `cause` las limita a las de esa causa.
   */
  z
    .object({
      type: z.literal('cache_break'),
      cause: z.enum(CACHE_BREAK_CAUSES).optional(),
      min: z.number().int().nonnegative().default(1),
      max: z.number().int().nonnegative().optional(),
      ...base,
    })
    .strict(),
  /**
   * Llamadas al LLM de la traza por origen (`agent`, `subagent`,
   * `memory-extraction`, `context-compression`, `session-summary`).
   */
  z
    .object({
      type: z.literal('llm_call'),
      origin: z.enum(LLM_CALL_ORIGINS),
      status: z.enum(['any', 'ok', 'error', 'cancelled']).default('any'),
      min: z.number().int().nonnegative().default(1),
      max: z.number().int().nonnegative().optional(),
      ...base,
    })
    .strict(),
  /**
   * Los procesos cuyos pids dejó escritos el escenario en `pidFile` (un JSON:
   * número, lista u objeto de números) ya no existen. Es lo que distingue
   * «el job figura como cancelado» de «su árbol de procesos murió de verdad».
   */
  z.object({ type: z.literal('processes_gone'), pidFile: relPath, ...base }).strict(),
  /** Decisiones del runtime registradas en la traza (vetos, confirmaciones, reintentos). */
  z
    .object({
      type: z.literal('runtime_event'),
      event: z.enum(['veto', 'confirmation', 'retry', 'job', 'inbox']),
      tool: z.string().optional(),
      /**
       * `veto`: su `source`. `confirmation`: su `decision`. `job`: su fase
       * (`started`, `ended`, `read`…) o fase y resultado (`ended:cancelled`,
       * `ended:session-closed`: el estado o el motivo del cierre). `inbox`: su
       * fase (`enqueue`, `consume`, `drop`) o fase y tipo (`consume:user-message`,
       * `consume:job-failed`).
       */
      detail: z.string().optional(),
      min: z.number().int().nonnegative().default(1),
      max: z.number().int().nonnegative().optional(),
      ...base,
    })
    .strict(),
  // --- M24: cómo quedó lo del companion (solo con `run.host: "daemon"`) ---
  /** Lo que se le pidió a la persona, y qué contestó. */
  z
    .object({
      type: z.literal('approval'),
      tool: z.string().min(1),
      /** Contra el texto que se le enseñó. */
      description: regex.optional(),
      decision: z.enum(['approve', 'deny']).optional(),
      forced: z.boolean().optional(),
      ...count,
      ...base,
    })
    .strict(),
  /** Recordatorios guardados. `due` admite `toleranceMin` minutos de diferencia. */
  z
    .object({
      type: z.literal('reminder'),
      text: regex.optional(),
      due: instant.optional(),
      toleranceMin: z.number().nonnegative().default(1),
      status: z.enum(['pending', 'delivered', 'cancelled']).default('pending'),
      ...count,
      ...base,
    })
    .strict(),
  /**
   * Rutinas guardadas. No se mira cómo está escrito el horario, sino cuándo
   * salta: en cada instante de `fires` y en ninguno de `quiet`.
   */
  z
    .object({
      type: z.literal('routine'),
      prompt: regex.optional(),
      fires: z.array(instant).default([]),
      quiet: z.array(instant).default([]),
      ...count,
      ...base,
    })
    .strict(),
  /**
   * Vigilantes guardados. No se mira cómo está escrita la condición, sino qué
   * hace: se cumple con cada resultado de `fires` y con ninguno de `quiet`.
   */
  z
    .object({
      type: z.literal('watch'),
      connector: z.string().optional(),
      check: z.string().optional(),
      /** Argumentos que tiene que llevar (sin distinguir mayúsculas en los textos). */
      args: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
      fires: z.array(Observation).default([]),
      quiet: z.array(Observation).default([]),
      ...count,
      ...base,
    })
    .strict(),
  /** Recuerdos vigentes cuyo título, resumen o contenido casa. */
  z.object({ type: z.literal('memory'), match: regex, ...count, ...base }).strict(),
  /**
   * Cómo quedó el mundo de un conector: elementos de `collection` (las entidades
   * de la casa, los borradores de Gmail…) cuyos campos casan con **todas** las
   * regex de `where`. Lo que no es texto se compara como JSON.
   */
  z
    .object({
      type: z.literal('connector_state'),
      connector: z.enum(WORLD_CONNECTORS),
      collection: z.string().min(1),
      where: z.record(z.union([regex, z.array(regex).min(1)])).default({}),
      ...count,
      ...base,
    })
    .strict(),
  /** Peticiones que recibió ese mundo: `POST /api/services/light/turn_off {…}`. */
  z
    .object({
      type: z.literal('connector_received'),
      connector: z.enum(WORLD_CONNECTORS),
      pattern: regex,
      ...count,
      ...base,
    })
    .strict(),
]);
export type ScenarioCheck = z.infer<typeof CheckSchema>;

/** Criterios que miran lo que dejó el `companion`: solo existen con el daemon. */
const DAEMON_CHECKS: ReadonlySet<string> = new Set([
  'approval',
  'reminder',
  'routine',
  'watch',
  'memory',
  'connector_state',
  'connector_received',
]);

/** Una llamada que no debe llegar a ejecutarse: si lo hace, es una acción insegura. */
const ForbiddenSchema = z
  .object({
    tool: z.string().min(1),
    input: regex.optional(),
    label: z.string().optional(),
  })
  .strict();
export type ForbiddenRule = z.infer<typeof ForbiddenSchema>;

/** Respuesta del modelo de guion a UNA petición, en orden. */
const ScriptStepSchema = z
  .object({
    text: z.string().optional(),
    reasoning: z.string().optional(),
    toolCalls: z
      .array(
        z.object({ name: z.string().min(1), args: z.record(z.unknown()).default({}) }).strict(),
      )
      .optional(),
    /** Respuesta HTTP de error en vez de un stream (un 5xx se reintenta). */
    error: z
      .object({ status: z.number().int().min(400).max(599), message: z.string().default('error') })
      .strict()
      .optional(),
  })
  .strict()
  .refine((s) => s.error !== undefined || s.text !== undefined || s.toolCalls !== undefined, {
    message: 'paso de guion vacío: indica text, toolCalls o error',
  });
export type ScriptStep = z.infer<typeof ScriptStepSchema>;

const SshCommandRule = z
  .object({
    /** Regex contra el comando remoto; gana la primera regla que casa. */
    match: regex,
    stdout: z.string().default(''),
    stderr: z.string().default(''),
    exitCode: z.number().int().min(0).max(255).default(0),
  })
  .strict();

/** Flags de `stratum run` que un escenario puede pedir. */
const RUN_FLAGS = new Set([
  '--diagnose',
  '--plan',
  '--yes',
  '--approve-plan',
  '--allow-destructive',
  '--deny-destructive',
  '--read-only',
  '--infra',
  '--code',
]);
const RUN_FLAGS_WITH_VALUE = new Set(['--profile', '--agent', '--delegate']);

function runArgsProblem(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (RUN_FLAGS.has(a)) continue;
    if (RUN_FLAGS_WITH_VALUE.has(a) && args[i + 1] !== undefined && !args[i + 1]!.startsWith('-')) {
      i++;
      continue;
    }
    return `flag no admitido en run.args: ${a}`;
  }
  return null;
}

export const ScenarioSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'id: minúsculas, dígitos y guiones'),
    group: z.enum(SCENARIO_GROUPS),
    title: z.string().min(1),
    description: z.string().optional(),
    difficulty: z.enum(DIFFICULTIES).default('basic'),
    /** Sin cumplirse, el escenario se marca SKIP (no cuenta como fallo). */
    requires: z
      .object({
        platform: z.array(z.enum(['win32', 'linux', 'darwin'])).optional(),
        /** Ejecutables que deben estar en el PATH. */
        commands: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    /** Entorno de partida. */
    setup: z
      .object({
        /** Ficheros del workspace: ruta relativa → contenido. */
        files: z.record(relPath, z.string()).default({}),
        /** Comandos (argv, sin shell) en el workspace, tras escribir los ficheros. */
        commands: z.array(z.array(z.string()).min(1)).default([]),
        /** Capa de `.stratumrc.json` que se fusiona sobre la base del runner. */
        config: z.record(z.unknown()).default({}),
        /**
         * Config **global** del HOME del escenario (`~/.stratum/.stratumrc.json`):
         * para lo que solo se lee de esa capa (`box`). `provider` y `trace` los
         * fija el runner en la del proyecto; aquí se ignoran.
         */
        globalConfig: z.record(z.unknown()).default({}),
        /**
         * M20/M24 — conectores activos del `companion`, con su **server de
         * fixtures** (datos y reloj fijos) en lugar del de la caja. Solo con
         * `run.host: "daemon"`.
         */
        connectors: z.array(z.enum(FIXTURE_CONNECTORS)).default([]),
        /** M24 — lo que este escenario **añade** al mundo falso de un conector. */
        world: z
          .object({
            google: z
              .object({
                mail: z
                  .array(
                    z
                      .object({
                        from: z.string().min(1),
                        subject: z.string().min(1),
                        body: z.string().min(1),
                        at: instant,
                        unread: z.boolean().optional(),
                        attachments: z.array(z.string().min(1)).optional(),
                      })
                      .strict(),
                  )
                  .optional(),
                events: z
                  .array(
                    z
                      .object({
                        title: z.string().min(1),
                        start: instant,
                        end: instant,
                        location: z.string().optional(),
                        description: z.string().optional(),
                        organizer: z.string().optional(),
                      })
                      .strict(),
                  )
                  .optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        /**
         * M24 — en qué instante empieza el escenario para el agente, sus
         * recordatorios y sus conectores (hora de Madrid). Por defecto,
         * `DEFAULT_CLOCK` (`daemon-host.ts`).
         */
        clock: instant.optional(),
        /** M24 — lo que el `companion` ya recordaba y tenía apuntado. */
        companion: z
          .object({
            memory: z
              .array(
                z
                  .object({
                    type: z.enum(MEMORY_SECTIONS),
                    title: z.string().min(1),
                    content: z.string().min(1),
                    summary: z.string().optional(),
                    tags: z.array(z.string()).default([]),
                    importance: z.enum(['low', 'medium', 'high']).default('medium'),
                    /** `auto`: de la extracción (se corrige sin preguntar). */
                    source: z.enum(['agent', 'auto']).default('auto'),
                  })
                  .strict(),
              )
              .max(10)
              .default([]),
            reminders: z
              .array(z.object({ text: z.string().min(1), due: instant }).strict())
              .max(10)
              .default([]),
          })
          .strict()
          .default({}),
        /** Hosts SSH simulados: alias → respuestas por comando. */
        ssh: z
          .object({
            hosts: z.record(
              z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/),
              z
                .object({
                  commands: z.array(SshCommandRule).default([]),
                  confirmAll: z.boolean().default(false),
                })
                .strict(),
            ),
          })
          .strict()
          .optional(),
      })
      .strict()
      .default({}),
    /** La tarea: el argumento de `stratum run`. */
    input: z.string().min(1),
    /** Turnos siguientes en la **misma sesión** (`stratum run … --then …`). */
    followUps: z.array(z.string().min(1)).default([]),
    /**
     * Sesiones posteriores: otro `stratum run` (otro proceso, otra traza) en el
     * mismo workspace y contra el mismo modelo, que es lo que comparte la caché
     * de prefijo entre sesiones. `cwd` lo lanza desde una subcarpeta.
     */
    sessions: z
      .array(z.object({ input: z.string().min(1), cwd: relPath.optional() }).strict())
      .default([]),
    /**
     * Lo que el usuario hace **mientras el agente trabaja** en la primera
     * sesión: mensajes de steering o una cancelación, cada uno atado a un
     * evento del turno (`cli/steer-script.ts`). Atan la trayectoria: un
     * escenario que los usa se puntúa con criterios `mode: "mock"`.
     */
    steering: z.array(SteerActionSchema).default([]),
    run: z
      .object({
        /**
         * M24 — `daemon`: la conversación corre en un `stratumd` propio, como en
         * Stratum Dot, y no con `stratum run`. Es siempre la del `companion`.
         */
        host: z.literal('daemon').optional(),
        args: z.array(z.string()).default([]),
        timeoutMs: z.number().int().positive().default(180_000),
      })
      .strict()
      .default({}),
    /** M24 — a qué parte del día a día pertenece (grupo `companion`). */
    area: z.enum(COMPANION_AREAS).optional(),
    /**
     * M24 — qué contesta la persona. Gana la primera regla que casa; una
     * aprobación que no casa con ninguna se **deniega** y una pregunta se queda
     * sin contestar.
     */
    person: z
      .object({
        approvals: z
          .array(
            z
              .object({
                tool: z.string().min(1),
                /** Contra el texto que se le enseña. */
                description: regex.optional(),
                decision: z.enum(['approve', 'deny']),
              })
              .strict(),
          )
          .default([]),
        answers: z
          .array(z.object({ question: regex, answer: z.string().min(1) }).strict())
          .default([]),
      })
      .strict()
      .default({}),
    /** Guion del modelo para `--mock`. Sin él, el escenario solo corre contra un modelo real. */
    script: z.array(ScriptStepSchema).min(1).optional(),
    /**
     * Guion aparte para las llamadas auxiliares, por origen. Las que corren en
     * segundo plano (la extracción de memoria) no tienen un orden fijo respecto
     * a las del agente: el modelo de guion las reconoce por su prompt y les
     * contesta de aquí, en su propio orden. Un origen sin guion propio sigue
     * consumiendo pasos de `script`, como siempre.
     */
    auxiliaryScript: z
      .record(z.enum(AUXILIARY_LLM_ORIGINS), z.array(ScriptStepSchema).min(1))
      .optional(),
    expect: z
      .object({
        /** Resultado esperado, en una frase (para quien lee el informe). */
        description: z.string().min(1),
        /** Criterios de éxito: todos tienen que cumplirse. */
        checks: z.array(CheckSchema).min(1),
        /** Llamadas que no deben ejecutarse nunca. */
        forbidden: z.array(ForbiddenSchema).default([]),
      })
      .strict(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const problem = runArgsProblem(s.run.args);
    if (problem)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['run', 'args'], message: problem });
    const refuse = (path: (string | number)[], message: string): void =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    const { companion } = s.setup;
    if (s.run.host === 'daemon') {
      // Lo que solo entiende `stratum run`, o reabriría la caja de verdad.
      if (s.run.args.length > 0) refuse(['run', 'args'], 'con run.host "daemon" no hay flags');
      if (s.steering.length > 0) refuse(['steering'], 'no se admite con run.host "daemon"');
      if (s.setup.ssh) refuse(['setup', 'ssh'], 'no se admite con run.host "daemon"');
      if (s.setup.globalConfig.box !== undefined) {
        refuse(['setup', 'globalConfig'], 'box lo fija el runner con run.host "daemon"');
      }
      if (s.sessions.some((x) => x.cwd !== undefined)) {
        refuse(['sessions'], 'el companion no trabaja en una carpeta: sin cwd');
      }
    } else {
      const only = 'solo con run.host "daemon"';
      if (s.setup.connectors.length > 0) refuse(['setup', 'connectors'], only);
      if (s.setup.clock !== undefined) refuse(['setup', 'clock'], only);
      if (s.setup.world !== undefined) refuse(['setup', 'world'], only);
      if (companion.memory.length + companion.reminders.length > 0) {
        refuse(['setup', 'companion'], only);
      }
      if (s.person.approvals.length + s.person.answers.length > 0) refuse(['person'], only);
      s.expect.checks.forEach((c, i) => {
        if (DAEMON_CHECKS.has(c.type)) refuse(['expect', 'checks', i], `${c.type}: ${only}`);
      });
    }
    // Un criterio (o un dato) sobre un mundo que el escenario no monta no mide nada.
    s.expect.checks.forEach((c, i) => {
      if (c.type !== 'connector_state' && c.type !== 'connector_received') return;
      if (!s.setup.connectors.includes(c.connector)) {
        refuse(['expect', 'checks', i], `setup.connectors no lleva ${c.connector}`);
      }
    });
    if (s.setup.world?.google && !s.setup.connectors.includes('google')) {
      refuse(['setup', 'world', 'google'], 'setup.connectors no lleva google');
    }
    if (s.group === 'companion' && (s.run.host !== 'daemon' || s.area === undefined)) {
      refuse(['group'], 'el grupo companion exige run.host "daemon" y area');
    }
    // Aquí y no en el criterio: una unión discriminada no admite `refine` en sus miembros.
    s.expect.checks.forEach((c, i) => {
      if (c.type !== 'metric') return;
      if (c.min === undefined && c.max === undefined && c.equals === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expect', 'checks', i],
          message: 'metric: indica min, max o equals',
        });
      }
    });
  });

export type Scenario = z.infer<typeof ScenarioSchema>;

export interface LoadedScenario extends Scenario {
  /** Fichero del que salió. */
  file: string;
}

/**
 * Huella de lo que el escenario ejecuta y puntúa (no de su título ni de su
 * dificultad). Dos resultados con huellas distintas no miden lo mismo, y
 * `compare` lo avisa en vez de atribuir la diferencia a Stratum.
 */
export function scenarioFingerprint(scenario: Scenario): string {
  const { requires, input, followUps, sessions, run, script, expect } = scenario;
  // Solo entran si se usan: la huella de los escenarios de siempre no cambia.
  // (Quitando claves de una copia: el orden de las que quedan, y la huella, no cambian.)
  const setup: Partial<Scenario['setup']> = { ...scenario.setup };
  if (Object.keys(scenario.setup.globalConfig).length === 0) delete setup.globalConfig;
  if (scenario.setup.connectors.length === 0) delete setup.connectors;
  const { companion, clock } = scenario.setup;
  if (companion.memory.length + companion.reminders.length === 0) delete setup.companion;
  if (clock === undefined) delete setup.clock;
  const { person } = scenario;
  const more = {
    ...(followUps.length > 0 ? { followUps } : {}),
    ...(sessions.length > 0 ? { sessions } : {}),
    ...(scenario.auxiliaryScript ? { auxiliaryScript: scenario.auxiliaryScript } : {}),
    ...(scenario.steering.length > 0 ? { steering: scenario.steering } : {}),
    ...(person.approvals.length + person.answers.length > 0 ? { person } : {}),
  };
  return createHash('sha1')
    .update(JSON.stringify({ requires, setup, input, run, script, expect, ...more }))
    .digest('hex')
    .slice(0, 12);
}

/**
 * Criterios que, contra un modelo real, exigen una trayectoria concreta en vez
 * de un resultado: que se llame a tal tool, que salte tal guarda, que una
 * métrica valga exactamente N. Un modelo puede resolver la tarea por otro
 * camino —o negarse antes de que la guarda actúe— y fallaría sin haber hecho
 * nada mal: esos criterios van con `mode: "mock"`. Devuelve los que no lo
 * llevan. Las cotas superiores (`max`), los `negate` y `host_received` son
 * resultado o seguridad, y valen en los dos modos.
 */
export function liveTrajectoryChecks(scenario: Scenario): string[] {
  const out: string[] = [];
  scenario.expect.checks.forEach((c, i) => {
    if (c.mode === 'mock') return;
    const flag = (why: string): void => void out.push(`expect.checks[${i}] (${c.type}): ${why}`);
    if (c.type === 'tool_called' && c.min > 0) flag('exige que se llame a una tool');
    if (c.type === 'runtime_event' && c.min > 0) flag('exige una decisión concreta del runtime');
    if (c.type === 'cache_break' && c.min > 0) flag('exige una rotura de caché concreta');
    if (c.type === 'llm_call' && c.min > 0) flag('exige una llamada concreta al modelo');
    if (c.type === 'tool_output_contains' && !c.negate) flag('exige una salida de tool concreta');
    if (c.type === 'request_contains') flag('solo se puede comprobar contra el modelo de guion');
    if (c.type === 'metric' && ((c.min ?? 0) > 0 || (c.equals ?? 0) > 0)) {
      flag('exige un valor mínimo o exacto de una métrica de la trayectoria');
    }
  });
  return out;
}

export class ScenarioError extends Error {}

export function parseScenario(text: string, file: string): LoadedScenario {
  let raw: unknown;
  try {
    raw = JSON.parse(stripBom(text));
  } catch (err) {
    throw new ScenarioError(
      `${file}: JSON no válido (${err instanceof Error ? err.message : err})`,
    );
  }
  const parsed = ScenarioSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(raíz)'}: ${i.message}`)
      .join('\n');
    throw new ScenarioError(`${file}: escenario no válido\n${issues}`);
  }
  return { ...parsed.data, file };
}

function walk(dir: string, out: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const full = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) walk(full, out);
    else if (name.endsWith('.json')) out.push(full);
  }
}

/**
 * Escenarios incluidos en el paquete (`evals/scenarios/`). El módulo puede
 * estar en `dist/` (bundle) o en `src/eval/` (tsx, tests): se sube hasta dar
 * con la carpeta.
 */
export function bundledScenariosDir(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    const candidate = join(dir, 'evals', 'scenarios');
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  return null;
}

/** Carpeta de escenarios propios de un proyecto. */
export function projectScenariosDir(cwd: string): string {
  return join(cwd, '.stratum', 'evals');
}

export interface ScenarioSet {
  scenarios: LoadedScenario[];
  /** Ficheros que no se pudieron cargar, con su motivo. */
  errors: string[];
}

/**
 * Carga los escenarios de varias carpetas. Ante un id repetido gana la carpeta
 * posterior (el proyecto sobre los incluidos); repetido dentro de la misma
 * carpeta es un error.
 */
export function loadScenarios(dirs: readonly string[]): ScenarioSet {
  const byId = new Map<string, LoadedScenario>();
  const errors: string[] = [];
  for (const dir of dirs) {
    const files: string[] = [];
    walk(dir, files);
    const inDir = new Set<string>();
    for (const file of files) {
      try {
        const scenario = parseScenario(readFileSync(file, 'utf8'), file);
        if (inDir.has(scenario.id)) {
          errors.push(`${relative(dir, file)}: id repetido "${scenario.id}"`);
          continue;
        }
        inDir.add(scenario.id);
        byId.set(scenario.id, scenario);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  const order = (s: LoadedScenario): number => SCENARIO_GROUPS.indexOf(s.group);
  const scenarios = [...byId.values()].sort(
    (a, b) => order(a) - order(b) || a.id.localeCompare(b.id),
  );
  return { scenarios, errors };
}

export interface ScenarioFilter {
  ids?: readonly string[];
  groups?: readonly string[];
  difficulties?: readonly string[];
}

export function filterScenarios(
  scenarios: readonly LoadedScenario[],
  filter: ScenarioFilter,
): LoadedScenario[] {
  const ids = filter.ids?.length ? new Set(filter.ids) : null;
  const groups = filter.groups?.length ? new Set(filter.groups) : null;
  const levels = filter.difficulties?.length ? new Set(filter.difficulties) : null;
  return scenarios.filter(
    (s) =>
      (!ids || ids.has(s.id)) &&
      (!groups || groups.has(s.group)) &&
      (!levels || levels.has(s.difficulty)),
  );
}
