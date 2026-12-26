import { daemonSession } from '../daemon-session.js';
import { askPluginTrust } from '../plugin-trust.js';
import { Command } from 'commander';
import { createInterface } from 'readline';
import { askLine, dismissOn } from '../readline-prompt.js';
import chalk from 'chalk';
import type {
  AgentEvent,
  ConfirmRequest,
  DestructiveDecision,
  DestructivePolicy,
  Plan,
  PlanDecision,
} from '../../agent/types.js';
import { PLAN_MODE_PROMPT } from '../../agent/plan.js';
import type { TurnUsage } from '../../agent/usage.js';
import { makeCliQuestionAsker } from '../ask-questions.js';
import { loadConfig } from '../../config/loader.js';
import { resolveSessionStartup } from '../../host/session-startup.js';
import { closeExecRuntime } from '../../tools/exec/runtime.js';
import { formatJobEndLine, shortJobCommand } from '../../jobs/types.js';
import { warnConfigDeprecations } from '../../config/deprecation-warning.js';
import { SessionHost, type GateContext, type TurnOptions } from '../../host/session-host.js';
import { createSessionEnv, processSessionEnv } from '../../runtime/session-env.js';
import { COMPANION_AGENT } from '../../agent/presets.js';
import { ensureCompanionWorkspace } from '../../host/companion.js';
import { warnInheritedGitRouting } from '../../git/env-warning.js';
import { sessionProfileFlag } from '../session-flags.js';
import { createSteerDriver, loadSteerScript } from '../steer-script.js';
import { createCliBridge } from '../daemon-link.js';
import {
  configureLogging,
  flushLogging,
  getLogger,
  isLogLevel,
  type LogLevel,
} from '../../logging/index.js';

function summarizeInput(input: Record<string, unknown>): string {
  const keys = Object.keys(input);
  if (keys.length === 0) return '';
  const val = String(input[keys[0]!] ?? '');
  return val.length > 60 ? val.slice(0, 57) + '...' : val;
}

export const runCommand = new Command('run')
  .description('Run a one-shot task with the agent')
  .argument('<task>', 'task to execute')
  .option('--provider <name>', 'use a specific provider from config')
  .option('--model <id>', 'use a specific model of the provider for this run')
  .option('--allow-destructive', 'approve all destructive operations without prompting')
  .option('--deny-destructive', 'block all destructive operations automatically')
  .option('-b, --background', 'start in stratumd and return the session and run ids')
  .option('--plan', 'plan-and-execute mode: produce a plan, approve, then execute step by step')
  .option('--yes, --approve-plan', 'auto-approve the plan in --plan mode (no prompt)')
  .option(
    '--agent <profile>',
    'use an agent profile (mode primary/all) as the main agent, or "companion" (the assistant of Stratum Dot)',
  )
  .option(
    '--delegate <profile>',
    'hand the task straight to a subagent profile (mode subagent/all), without the main agent',
  )
  .option(
    '--then <task>',
    'follow-up turn in the same session, after the task (repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option('--read-only', 'observation only: no file writes and only read-only commands')
  .option(
    '--output-format <format>',
    'stdout format: text (default) | json | stream-json (JSON Lines)',
    'text',
  )
  .option('--profile <name>', 'session profile: auto | code | infra | full | <custom>')
  .option('--infra', 'shortcut for --profile infra')
  .option('--code', 'shortcut for --profile code')
  .option('--trust-project-plugins', 'trust this project’s plugins for this invocation only')
  .option('--no-plugins', 'load no plugins, not even the global ones')
  .option(
    '--plugin <path>',
    'load this plugin file or folder for this run (repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option('--log-level <level>', 'log level: trace|debug|info|warn|error|silent')
  .option('--debug', 'enable verbose debug logging (level debug + file sink)')
  .action(
    async (
      task: string,
      opts: {
        provider?: string;
        model?: string;
        allowDestructive?: boolean;
        denyDestructive?: boolean;
        plan?: boolean;
        approvePlan?: boolean;
        agent?: string;
        delegate?: string;
        then?: string[];
        logLevel?: string;
        debug?: boolean;
        readOnly?: boolean;
        profile?: string;
        infra?: boolean;
        code?: boolean;
        outputFormat?: string;
        background?: boolean;
        plugins?: boolean;
        trustProjectPlugins?: boolean;
        plugin?: string[];
      },
    ) => {
      // `--output-format` decide qué puede salir por stdout: en `json` y
      // `stream-json` solo JSON, y todo lo humano (avisos, plan, prompts,
      // confirmaciones) va a stderr.
      const outputFormat = opts.outputFormat ?? 'text';
      if (outputFormat !== 'text' && outputFormat !== 'json' && outputFormat !== 'stream-json') {
        process.stderr.write(`[fatal] Invalid --output-format: ${outputFormat}\n`);
        process.exit(1);
      }
      const jsonMode = outputFormat !== 'text';

      const profileFlag = sessionProfileFlag(opts);
      if (!profileFlag.ok) {
        process.stderr.write(`[fatal] ${profileFlag.error}\n`);
        process.exit(1);
      }
      // Hito 15: `--delegate` no pasa por el agente principal, así que no hay
      // plan que presentar ni perfil principal que activar.
      if (opts.delegate && (opts.plan || opts.agent || opts.then?.length)) {
        process.stderr.write(
          '[fatal] --delegate no se combina con --plan, con --agent ni con --then.\n',
        );
        process.exit(1);
      }

      // El companion no planifica ni delega: no tiene esas tools.
      if (opts.agent === COMPANION_AGENT && opts.plan) {
        process.stderr.write('[fatal] --agent companion no se combina con --plan.\n');
        process.exit(1);
      }

      if (opts.logLevel && !isLogLevel(opts.logLevel)) {
        process.stderr.write(`[fatal] Invalid --log-level: ${opts.logLevel}\n`);
        process.exit(1);
      }

      if (opts.background) {
        await daemonSession(opts, profileFlag.profile, task);
        return;
      }

      let config;
      try {
        config = loadConfig();
      } catch (err) {
        process.stderr.write(
          `[fatal] Config error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exit(1);
      }

      configureLogging(config, {
        level: opts.logLevel as LogLevel | undefined,
        debug: opts.debug,
        // Por defecto stderr solo muestra warn+ para no duplicar la UI de run;
        // --debug o --log-level lo elevan al nivel solicitado.
        stderrLevel: 'warn',
      });
      getLogger('cli').debug('run start', { task: task.slice(0, 120) });
      warnInheritedGitRouting();
      warnConfigDeprecations();

      // Modelo, provider, ventana de contexto y perfil de sesión: el arranque
      // común a todo anfitrión (`host/session-startup.ts`), que no sabe de
      // terminales. Aquí solo se decide cómo se cuenta cada fallo.
      const startup = await resolveSessionStartup({
        cwd: process.cwd(),
        config,
        provider: opts.provider,
        model: opts.model,
        ...(profileFlag.profile ? { sessionProfile: profileFlag.profile } : {}),
      });
      if (!startup.ok) {
        if (startup.stage === 'profile') await flushLogging();
        const prefix =
          startup.stage === 'provider'
            ? 'Provider error: '
            : startup.stage === 'profile'
              ? '--profile: '
              : startup.stage === 'config'
                ? 'Config error: '
                : '';
        process.stderr.write(`[fatal] ${prefix}${startup.error}
`);
        process.exit(1);
      }
      const router = startup.router;

      // Política destructiva de la invocación (§12.5):
      // --allow-destructive → 'allow'; --deny-destructive → 'deny';
      // sin flags → 'ask' con prompt interactivo si stdin es TTY, 'deny' si no (CI/piped).
      let basePolicy: DestructivePolicy = 'ask';
      if (opts.allowDestructive) basePolicy = 'allow';
      else if (opts.denyDestructive) basePolicy = 'deny';
      else if (!process.stdin.isTTY) basePolicy = 'deny';

      // La sesión: tools, servers MCP (conexión eager antes de lanzar el agente,
      // §12.8), agente, stores y traza. `run` es one-shot y no persiste sesión,
      // pero el id sí correlaciona en el log de auditoría los comandos de una
      // misma invocación y nombra su traza (`stratum auditor <id>`).
      // M14: `--agent companion` monta el agente embebido de Stratum Dot, en su
      // propio directorio (nunca el del proceso) y con `exec` solo en su caja.
      const companion = opts.agent === COMPANION_AGENT;
      const host = await SessionHost.create({
        env: companion
          ? createSessionEnv({ cwd: ensureCompanionWorkspace(), env: process.env })
          : processSessionEnv(),
        ...(companion ? { preset: 'companion' as const } : {}),
        config,
        router,
        mcp: 'eager',
        destructivePolicy: basePolicy,
        allowDestructive: opts.allowDestructive,
        agent: {
          readOnly: opts.readOnly === true,
          ...(profileFlag.profile ? { sessionProfile: profileFlag.profile } : {}),
        },
        plugins: {
          disabled: opts.plugins === false,
          trustProject: opts.trustProjectPlugins,
          askTrust: askPluginTrust,
          paths: opts.plugin ?? [],
        },
      });
      for (const w of host.mcpWarnings) {
        process.stderr.write(`[mcp] ${w.message}\n`);
      }
      for (const s of host.plugins.report().skipped) {
        process.stderr.write(`[plugins] ${s.id ?? s.entry ?? '?'}: ${s.reason}\n`);
      }
      const agent = host.agent;

      // Hito 15 — perfiles: `--agent` activa uno como agente principal;
      // `--delegate` le entrega la tarea a un subagente sin pasar por el principal.
      let profileFailure: string | null = null;
      if (opts.agent && !companion) {
        const applied = agent.setPrimaryProfile(opts.agent);
        if (!applied.ok) profileFailure = `--agent: ${applied.error}`;
        else for (const note of applied.notes) process.stderr.write(`[agent] ${note}\n`);
      } else if (opts.delegate) {
        const name = opts.delegate;
        const delegable = agent.delegableProfiles().map((p) => p.name);
        if (!delegable.includes(name)) {
          profileFailure = agent.listProfiles().some((p) => p.name === name)
            ? `--delegate: '${name}' es un perfil principal (mode: primary); usa --agent ${name}.`
            : `--delegate: el perfil '${name}' no existe. Disponibles: ${delegable.join(', ')}.`;
        }
      }
      if (profileFailure) {
        await host.dispose();
        await closeExecRuntime();
        await flushLogging();
        process.stderr.write(`[fatal] ${profileFailure}\n`);
        process.exit(1);
      }

      const controller = new AbortController();
      let aborting = false;
      /**
       * Salidas JSON (UX-3). Se asignan más abajo, cuando existen los
       * acumuladores del turno: el manejador de SIGINT se registra antes y
       * puede dispararse en mitad del arranque.
       */
      let emitFinalJson: () => void = () => undefined;
      let emitAbortResult: () => void = () => undefined;
      process.on('SIGINT', () => {
        if (aborting) {
          // Segundo Ctrl+C: se sale ya. En `json`/`stream-json` el consumidor
          // recibe antes el `result` (si no, se quedaría sin registro final) y
          // el código es el mismo que el del primer corte: 130.
          emitAbortResult();
          process.exit(130);
          return;
        }
        aborting = true;
        process.stderr.write('\n[cancelled]\n');
        controller.abort();
      });

      // Si hay `stratumd`, la sesión se publica en él como anfitrión par: otros
      // clientes la ven, la redirigen y la cancelan. El runtime sigue aquí, y
      // sin daemon (o si se cae a mitad) no cambia nada.
      const bridge = createCliBridge({
        session: host,
        name: 'stratum run',
        config,
        control: {
          cancel: () => {
            if (!aborting) process.stderr.write('\n[cancelled from another client]\n');
            aborting = true;
            controller.abort();
          },
          steer: (text, images) => host.steer(text, host.loadImages(images)),
          // Pausa cooperativa: la decide el runtime de esta sesión.
          pause: () => host.pause(),
          resume: () => host.resume(),
        },
      });
      // Una pausa pedida desde otro cliente no puede parecer un cuelgue: se dice
      // cuándo el turno deja de avanzar y cuándo sigue.
      agent.pause.subscribe((state, previous) => {
        if (state === 'paused') {
          process.stderr.write('\n[paused from another client · Ctrl+C cancels]\n');
        } else if (state === 'running' && previous === 'paused') {
          process.stderr.write('[resumed]\n');
        }
      });
      await bridge?.start();

      // Un perfil principal solo endurece la política, nunca la relaja: el host
      // la da ya compuesta con la del perfil activo.
      const policy = host.destructivePolicy;

      // Una solicitud abierta en esta terminal también se puede resolver desde
      // otro cliente (a través de `stratumd`). Si alguien llega antes, el prompt
      // se retira y se dice por qué; si lo que pasó es un Ctrl+C, ya se dijo.
      const resolvedElsewhere = (): void => {
        if (!controller.signal.aborted) {
          process.stderr.write('\n[resolved from another client]\n');
        }
      };

      const confirmDestructive = async (
        req: ConfirmRequest,
        ctx?: GateContext,
      ): Promise<DestructiveDecision> => {
        const env = req.environment
          ? ` en el entorno ${req.environment.name} (${req.environment.tier})`
          : '';
        process.stderr.write(
          `\n⚠  El agente quiere ejecutar una operación${req.forced ? '' : ' destructiva'}${env}:\n   ${req.description}\n\n`,
        );
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        const release = dismissOn(rl, ctx?.signal, resolvedElsewhere);
        try {
          // Hito 17 — confirmación con nombre: hay que teclear el alias exacto.
          if (req.confirmPhrase) {
            const typed = await askLine(
              rl,
              `Escribe "${req.confirmPhrase}" para confirmar (otra cosa cancela): `,
            );
            return typed?.trim() === req.confirmPhrase ? 'approve' : 'deny';
          }
          const answer = await askLine(rl, '¿Continuar? (s/N/!) ');
          if (answer === null) return 'deny';
          const a = answer.trim().toLowerCase();
          if (a === '!' && !req.forced) return 'allow-all';
          return a === 's' || a === 'y' || a === 'si' || a === 'sí' || a === 'yes'
            ? 'approve'
            : 'deny';
        } finally {
          release();
          rl.close();
        }
      };

      const isColorTty = process.stdout.isTTY;
      const toolLabel = isColorTty ? chalk.hex('#9CA3AF')('[tool]') : '[tool]';
      const errorLabel = isColorTty ? chalk.hex('#EF4444')('[error]') : '[error]';
      const fatalLabel = isColorTty ? chalk.hex('#EF4444').bold('[fatal]') : '[fatal]';

      // -----------------------------------------------------------------------
      // Hito 7 — Plan & Execute en `run` (no interactivo, UI §5.4). El plan se
      // imprime en stderr; la aprobación se resuelve por flags/TTY (sin TTY y
      // sin --yes el plan es el entregable y se termina sin ejecutar).
      // -----------------------------------------------------------------------
      const planMode = opts.plan === true;
      const input = planMode ? PLAN_MODE_PROMPT.replaceAll('$ARGUMENTS', task) : task;

      const printPlan = (plan: Plan): void => {
        plan.steps.forEach((s, i) => {
          process.stderr.write(`[plan] ${i + 1}. ${s.title}\n`);
        });
      };

      const onApprovePlan = async (plan: Plan, ctx?: GateContext): Promise<PlanDecision> => {
        printPlan(plan);
        if (opts.approvePlan) return { decision: 'approve', plan };
        // En `text` el prompt "cabe" si stdout es una terminal (la respuesta va
        // a stdout). En JSON stdout es un canal de datos aunque haya terminal:
        // lo que decide es que se pueda preguntar por stdin, como en las
        // confirmaciones destructivas.
        const canPrompt = jsonMode ? process.stdin.isTTY : process.stdout.isTTY;
        if (!canPrompt) {
          // CI/pipe sin --yes: el plan es el entregable; no se ejecuta.
          process.stderr.write('[plan] sin TTY y sin --yes: no se ejecuta el plan.\n');
          return { decision: 'reject' };
        }
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        const release = dismissOn(rl, ctx?.signal, resolvedElsewhere);
        try {
          const answer = await askLine(rl, '[plan] ¿Ejecutar? (S/N) ');
          if (answer === null) return { decision: 'reject' };
          const a = answer.trim().toLowerCase();
          return a === 's' || a === 'y' || a === 'si' || a === 'sí' || a === 'yes'
            ? { decision: 'approve', plan }
            : { decision: 'reject' };
        } finally {
          release();
          rl.close();
        }
      };

      const planPersister = host.planPersister(task);
      const planStepTitles = new Map<string, { n: number; title: string }>();

      let toolStartTimes = new Map<string, number>();
      let finalText = '';
      /**
       * Resultado de cada turno para `--output-format`: `stopReason` del turno,
       * su texto final y el uso de sesión **acumulado hasta cerrarlo** (el
       * `done` llega antes de que el agente consolide el uso, así que el
       * registro se cierra cuando la iteración del turno termina).
       */
      const turnResults: Array<{
        type: 'result';
        stopReason: string;
        text: string;
        usage: TurnUsage & { turns: number };
      }> = [];
      /** Eventos del agente vistos (campo `events` del objeto de `--output-format json`). */
      let eventCount = 0;
      /** Turnos de `--then`: en `json` el resultado lleva un `turns` con uno por turno. */
      const followUps = opts.then ?? [];
      /** Texto y `stopReason` del turno en curso (para el `result` de un corte). */
      let turnText = '';
      let turnStop: string | null = null;
      /** El `result` de `json` se escribe una sola vez, antes del teardown o en un corte. */
      let jsonResultWritten = false;
      const sessionResult = (stopReason: string, text: string) => ({
        type: 'result' as const,
        stopReason,
        text,
        usage: agent.getSessionUsage(),
        sessionId: host.sessionId,
      });
      emitFinalJson = (): void => {
        if (outputFormat !== 'json' || jsonResultWritten) return;
        jsonResultWritten = true;
        const last = turnResults.at(-1);
        const payload: Record<string, unknown> = {
          ...sessionResult(last?.stopReason ?? 'stop', last?.text ?? finalText),
          events: eventCount,
        };
        // Con `--then`, un `result` por turno dentro del array.
        if (followUps.length > 0) payload['turns'] = turnResults;
        process.stdout.write(JSON.stringify(payload) + '\n');
      };
      emitAbortResult = (): void => {
        if (!jsonMode || jsonResultWritten) return;
        jsonResultWritten = true;
        // `stream-json` ya emitió un `result` por turno cerrado: el que falta es
        // el del turno que se corta.
        const last = turnResults.at(-1);
        const payload =
          outputFormat === 'stream-json' && turnStop === null && last
            ? sessionResult('cancelled', turnText || last.text)
            : sessionResult('cancelled', turnText || finalText);
        process.stdout.write(JSON.stringify(payload) + '\n');
      };
      // Un error fatal (provider caído, fallback agotado) no es un éxito para
      // quien encadena `stratum run` en un script.
      let fatalError = false;
      // Con `--delegate` la salida es el resumen del subagente y el exit code su estado.
      let delegateStatus: string | null = null;
      // Atribución de subagentes en paralelo (§5.6): prefijo `[sub perfil#n]` a
      // stderr para que la salida entrelazada de varios hijos sea legible.
      const subLabels = new Map<string, string>(); // subagentId → "perfil#n"
      const subLabel = (id: string): string => {
        const tag = subLabels.get(id) ?? 'sub';
        return isColorTty ? chalk.hex('#F59E0B')(`[sub ${tag}]`) : `[sub ${tag}]`;
      };
      // Dedup de tool_call_start del hijo: el evento se repite por cada chunk de
      // argumentos streameado; solo imprimimos la primera aparición (como el
      // handler principal con `toolStartTimes`). Clave = subagentId:innerId.
      const subToolSeen = new Set<string>();

      // Jobs en segundo plano: su inicio y su fin se cuentan por stderr cuando
      // ocurren (un job puede terminar mientras el modelo está pensando). Al
      // acabar el run, los que sigan vivos se cancelan en `closeExecRuntime`.
      // Guion de steering (`STRATUM_STEER_SCRIPT`, lo usa `stratum eval`): envía
      // mensajes o cancela en puntos concretos del turno, como haría el usuario
      // en el chat. Sin la variable no hay driver y nada cambia.
      const steerScript = loadSteerScript();
      const steer = steerScript
        ? createSteerDriver(steerScript, {
            enqueue: (text) => agent.enqueueUserMessage(text).status,
            cancel: () => controller.abort(),
            log: (line) => process.stderr.write(`${line}\n`),
          })
        : null;

      agent.jobs?.subscribe((ev) => {
        if (ev.type === 'started' || ev.type === 'ended') {
          steer?.observe({ type: ev.type === 'started' ? 'job_started' : 'job_ended' });
        }
        if (ev.type === 'started') {
          process.stderr.write(
            `[background job #${ev.job.id} started: ${shortJobCommand(ev.job.command, 80)}]\n`,
          );
        } else if (ev.type === 'ended' && ev.job.endReason !== 'spawn-error') {
          const line = formatJobEndLine({
            ...ev.job,
            durationMs: (ev.job.endedAt ?? Date.now()) - ev.job.startedAt,
          });
          process.stderr.write(`${line}\n`);
        }
      });

      try {
        host.setGates({
          // Hito 17: con TTY el callback se pasa también con --allow-destructive:
          // un entorno `confirm-always` pregunta aunque la sesión permita todo.
          confirm:
            policy === 'ask' || (policy === 'allow' && process.stdin.isTTY)
              ? confirmDestructive
              : undefined,
          // Tanda única de preguntas (Hito 2.5, F7). Sin TTY no hay callback:
          // el loop se lo dice al agente y este continúa con supuestos.
          askQuestions: makeCliQuestionAsker(resolvedElsewhere),
          // Hito 17: el gate de aprobación se pasa siempre — un entorno con
          // `requirePlan` puede escalar el turno a modo plan.
          approvePlan: onApprovePlan,
        });
        // La cancelación es de la invocación entera (SIGINT), no de un turno:
        // todos los turnos de `--then` comparten la misma señal.
        const turn: TurnOptions = {
          signal: controller.signal,
          onPlanPersist: planPersister.persist,
          ...(planMode ? { mode: 'plan' as const } : {}),
        };
        // `--then`: turnos siguientes en la misma sesión (mismo historial, misma
        // traza). Un turno que no acaba en `stop` corta la cadena: seguir tras un
        // error fatal o una cancelación sería trabajar sobre un turno a medias.
        /** Un evento: lo humano a stderr; su JSON a stdout solo en `stream-json`. */
        const handleEvent = (event: AgentEvent): void => {
          eventCount++;
          if (outputFormat === 'stream-json') {
            process.stdout.write(JSON.stringify(event) + '\n');
          }
          steer?.observe(event);
          switch (event.type) {
            case 'text_delta':
              finalText += event.delta;
              turnText += event.delta;
              break;

            case 'runtime_updates':
              if (event.userMessages.length > 0) {
                const n = event.userMessages.length;
                process.stderr.write(`[agent received ${n} user update${n === 1 ? '' : 's'}]\n`);
              }
              break;

            case 'tool_call_start':
              if (!toolStartTimes.has(event.id)) {
                toolStartTimes.set(event.id, Date.now());
                process.stderr.write(`${toolLabel} ${event.name}: ...\n`);
              }
              break;

            case 'tool_result': {
              const duration = (
                (Date.now() - (toolStartTimes.get(event.id) ?? Date.now())) /
                1000
              ).toFixed(1);
              const label =
                summarizeInput(
                  (() => {
                    try {
                      return JSON.parse(event.result.slice(0, 200));
                    } catch {
                      return {};
                    }
                  })(),
                ) || event.result.slice(0, 60);
              process.stderr.write(`${toolLabel} ${event.name}: ${label}  (${duration}s)\n`);
              toolStartTimes.delete(event.id);
              break;
            }

            case 'tool_error':
              process.stderr.write(`${errorLabel} ${event.name}: ${event.error}\n`);
              toolStartTimes.delete(event.id);
              break;

            case 'warning':
              // Hito 17: un entorno con `requirePlan` escaló el turno a modo plan.
              if (event.message.startsWith('plan_required:')) {
                process.stderr.write(
                  `[plan] el entorno ${event.message.slice('plan_required:'.length)} exige un plan ` +
                    'aprobado: el turno pasa a modo plan.\n',
                );
                break;
              }
              process.stderr.write(`${errorLabel} [warning] ${event.message}\n`);
              break;

            case 'context_compressed':
              process.stderr.write(
                `[ctx] Contexto comprimido: ${event.tokensBefore} → ${event.tokensAfter} tokens ` +
                  `(${event.roundsCompressed} rondas)\n`,
              );
              break;

            // La tanda de preguntas la imprime el propio asker (readline);
            // aquí solo se deja constancia de que se omitió.
            case 'questions_asked':
              break;

            case 'questions_answered':
              if (event.answers === null) {
                process.stderr.write(
                  '[question] sin respuesta: el agente continuará con supuestos.\n',
                );
              }
              break;

            case 'plan_proposed':
              event.plan.steps.forEach((s, i) =>
                planStepTitles.set(s.id, { n: i + 1, title: s.title }),
              );
              break;

            case 'plan_step_update': {
              const meta = planStepTitles.get(event.stepId);
              const label = meta ? `${meta.n}. ${meta.title}` : event.stepId;
              process.stderr.write(`[plan] ${label}  (${event.status})\n`);
              break;
            }

            // ----- Subagentes (Hito 8C, §5.6): salida atribuible por prefijo -----
            case 'subagent_started': {
              const n = subLabels.size + 1;
              subLabels.set(event.subagentId, `${event.profile}#${n}`);
              process.stderr.write(`${subLabel(event.subagentId)} ⊳ delegado: ${event.task}\n`);
              break;
            }

            case 'subagent_event': {
              // Solo se refleja la actividad de tools del hijo (no su text_delta).
              const inner = event.event;
              if (inner.type === 'tool_call_start') {
                const key = `${event.subagentId}:${inner.id}`;
                if (!subToolSeen.has(key)) {
                  subToolSeen.add(key);
                  process.stderr.write(`${subLabel(event.subagentId)} ${inner.name}: ...\n`);
                }
              } else if (inner.type === 'tool_result') {
                process.stderr.write(`${subLabel(event.subagentId)} ✓ ${inner.name}\n`);
              } else if (inner.type === 'tool_error') {
                process.stderr.write(
                  `${subLabel(event.subagentId)} ✗ ${inner.name}: ${inner.error}\n`,
                );
              }
              break;
            }

            case 'subagent_completed': {
              const r = event.result;
              const files = r.filesChanged.length;
              process.stderr.write(
                `${subLabel(event.subagentId)} ${r.status === 'completed' ? '✓' : '✗'} ${r.status} · ` +
                  `${r.usage.iterations} it · ${files} fichero${files === 1 ? '' : 's'}\n`,
              );
              if (opts.delegate) {
                finalText = r.status === 'completed' ? r.summary : '';
                delegateStatus = r.status;
                if (r.status !== 'completed' && r.error) {
                  process.stderr.write(`${errorLabel} ${r.error}\n`);
                }
              }
              break;
            }

            case 'error':
              if (event.fatal) {
                fatalError = true;
                process.stderr.write(`${fatalLabel} ${event.message}\n`);
              } else {
                process.stderr.write(`${errorLabel} ${event.message}\n`);
              }
              break;

            case 'done':
              turnStop = event.stopReason;
              break;
          }
        };

        /**
         * Cierra el registro de un turno: su `stopReason`, su texto y el uso de
         * sesión **ya consolidado** (el `done` del agente llega antes de que
         * `StratumAgent` sume el turno, así que se lee aquí, no en el evento).
         */
        const closeTurn = (stopReason: string, text: string): void => {
          if (!jsonMode) return;
          const result = {
            type: 'result' as const,
            stopReason,
            text,
            usage: agent.getSessionUsage(),
            sessionId: host.sessionId,
          };
          turnResults.push(result);
          if (outputFormat === 'stream-json') {
            process.stdout.write(JSON.stringify(result) + '\n');
          }
        };

        if (opts.delegate) {
          // Un `--delegate` es un único turno: el del subagente.
          for await (const event of host.runDelegate(opts.delegate, task, turn)) {
            handleEvent(event);
          }
          closeTurn(delegateStatus ?? turnStop ?? 'stop', finalText);
        } else {
          for (const [index, turnInput] of [input, ...followUps].entries()) {
            if (index > 0) {
              // La cadena continúa solo si el turno anterior terminó bien.
              if (turnStop !== 'stop') break;
              // Separador humano entre respuestas; en JSON cada turno va aparte.
              if (!jsonMode) finalText += '\n\n';
            }
            turnText = '';
            turnStop = null;
            bridge?.expectRun({
              mode: planMode ? 'plan' : 'normal',
              input: turnInput === input ? task : turnInput,
            });
            for await (const event of host.run(turnInput, turn)) {
              handleEvent(event);
            }
            closeTurn(turnStop ?? 'stop', turnText);
          }
        }
      } catch (err) {
        steer?.dispose();
        getLogger('cli').error('run aborted with error', { err });
        await host.dispose({ cancelBackground: true });
        await bridge?.close();
        await closeExecRuntime();
        await flushLogging();
        process.stderr.write(`${fatalLabel} ${String(err)}\n`);
        process.exit(1);
      }

      steer?.dispose();
      // UX-3: el `result` sale ANTES del teardown. Un cierre que falle, un MCP
      // que no responda o un Ctrl+C a mitad no pueden dejar al consumidor sin el
      // registro final de la sesión.
      emitFinalJson();
      // Cierre de la sesión: servers MCP, jobs, sockets SSH (§12.12) y traza.
      // Las salidas con `process.exit` cortan la extracción de memoria de un
      // turno anterior (`--then`): se cancela para que la traza la cierre. En la
      // salida normal no se toca: el proceso espera a que termine, como siempre.
      await host.dispose({
        cancelBackground:
          controller.signal.aborted ||
          fatalError ||
          (opts.delegate !== undefined && delegateStatus !== 'completed'),
      });
      // Estado final y baja en el daemon, si lo había. Después del desmontaje:
      // los jobs que se cancelan al cerrar aún se publican.
      await bridge?.close();
      // Y lo que quede del proceso (nada, con una sola sesión).
      await closeExecRuntime();
      await flushLogging();

      // `text`: la respuesta, como siempre (en los modos JSON ya está escrito).
      if (!jsonMode && !controller.signal.aborted && finalText) {
        process.stdout.write(finalText + '\n');
      }

      if (controller.signal.aborted) {
        process.exit(130);
      }

      if (fatalError) {
        process.exit(1);
      }

      // `--delegate`: un subagente que no completó no es un éxito para quien
      // encadena `stratum run` en un script.
      if (opts.delegate && delegateStatus !== 'completed') {
        process.exit(1);
      }
    },
  );
