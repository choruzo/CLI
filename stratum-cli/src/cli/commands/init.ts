import { Command } from 'commander';
import chalk from 'chalk';
import { loadConfig } from '../../config/loader.js';
import { projectConfigTarget, writeProjectPreset } from '../../config/project-preset.js';
import { ProviderRouter } from '../../providers/router.js';
import { resolveStartupModel } from '../../host/startup-model.js';
import { ToolRegistry } from '../../tools/registry.js';
import { registerBuiltinTools } from '../../tools/index.js';
import { StratumAgent } from '../../agent/core.js';
import {
  StratumWriteWatch,
  initializePrompt,
  initializeRetryPrompt,
} from '../../agent/initialize-prompt.js';
import { makeCliQuestionAsker } from '../ask-questions.js';
import { closeExecRuntime } from '../../tools/exec/runtime.js';

// ---------------------------------------------------------------------------
// Comando init
// ---------------------------------------------------------------------------

export const initCommand = new Command('init')
  .description('Explore the project and create or update STRATUM.md')
  .argument(
    '[focus]',
    'Optional focus or constraints for the agent (e.g. "focus on the test setup")',
  )
  .option('--provider <name>', 'use a specific provider from config')
  .option('--model <id>', 'use a specific model of the provider for this run')
  .option('--allow-destructive', 'approve all destructive operations without prompting')
  .action(
    async (
      focus: string | undefined,
      opts: { provider?: string; model?: string; allowDestructive?: boolean },
    ) => {
      const cwd = process.cwd();

      process.stdout.write('\n  Stratum — Inicializando proyecto\n\n');

      let config;
      try {
        // Config de proyecto mínima si no hay ninguna: sin provider, que sigue
        // saliendo de la global (`config/project-preset.ts`).
        const target = projectConfigTarget(cwd);
        if (!target.exists && writeProjectPreset(target.path)) {
          process.stdout.write(
            `  ✓ ${target.path} creado (lo demás se hereda de la global; ajústalo con \`stratum config\`)\n\n`,
          );
        }
        config = loadConfig(cwd);
      } catch (err) {
        process.stderr.write(
          `\n  [error] Config: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exit(1);
      }

      const startupModel = await resolveStartupModel(config, opts);
      if (!startupModel.ok) {
        process.stderr.write(`\n  [error] Provider: ${startupModel.error}\n`);
        process.exit(1);
      }

      let router;
      try {
        router = new ProviderRouter(config, opts.provider);
      } catch (err) {
        process.stderr.write(`\n  [error] Provider: ${String(err)}\n`);
        process.exit(1);
      }

      const registry = new ToolRegistry();
      registerBuiltinTools(registry, config);
      // `init` no es trabajo de la sesión: sus snapshots no se deshacen.
      const agent = new StratumAgent(config, router, registry, { snapshots: false });

      const prompt = initializePrompt(cwd, focus);

      const controller = new AbortController();
      let aborting = false;
      process.on('SIGINT', () => {
        if (aborting) process.exit(1);
        aborting = true;
        process.stderr.write('\n[cancelled]\n');
        controller.abort();
      });

      const isColorTty = process.stdout.isTTY;
      const toolLabel = isColorTty ? chalk.hex('#9CA3AF')('[tool]') : '[tool]';
      const errorLabel = isColorTty ? chalk.hex('#EF4444')('[error]') : '[error]';
      const fatalLabel = isColorTty ? chalk.hex('#EF4444').bold('[fatal]') : '[fatal]';

      // Tanda única de preguntas (Hito 2.5, F7): solo con TTY; en CI el loop
      // instruye al agente a continuar con supuestos razonables.
      const onAskQuestions = makeCliQuestionAsker();

      const toolStartTimes = new Map<string, number>();
      const writes = new StratumWriteWatch();

      const consume = async (input: string): Promise<void> => {
        for await (const event of agent.run(input, {
          signal: controller.signal,
          allowDestructive: opts.allowDestructive,
          compressionMode: 'conservative',
          onAskQuestions,
        })) {
          writes.observe(event);
          switch (event.type) {
            case 'text_delta':
              process.stdout.write(event.delta);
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
              process.stderr.write(`${toolLabel} ${event.name}  (${duration}s)\n`);
              toolStartTimes.delete(event.id);
              break;
            }

            case 'tool_error':
              process.stderr.write(`${errorLabel} ${event.name}: ${event.error}\n`);
              toolStartTimes.delete(event.id);
              break;

            case 'warning':
              process.stderr.write(`${errorLabel} ${event.message}\n`);
              break;

            case 'error':
              if (event.fatal) {
                process.stderr.write(`\n${fatalLabel} ${event.message}\n`);
              } else {
                process.stderr.write(`${errorLabel} ${event.message}\n`);
              }
              break;

            case 'done':
              process.stdout.write('\n');
              break;
          }
        }
      };

      try {
        await consume(prompt);

        // Mitigación para modelos pequeños: si el run terminó sin escribir el
        // fichero, reinyectar una instrucción directa una única vez.
        if (writes.shouldRetry && !controller.signal.aborted) {
          process.stderr.write(
            `${errorLabel} El agente no escribió STRATUM.md — reintentando con instrucción directa...\n`,
          );
          await consume(initializeRetryPrompt(cwd));
        }
      } catch (err) {
        await closeExecRuntime();
        process.stderr.write(`\n${fatalLabel} ${String(err)}\n`);
        process.exit(1);
      }

      // §12.12: cerrar los sockets SSH y vaciar la auditoría antes de salir.
      await agent.dispose();
      await closeExecRuntime();

      if (controller.signal.aborted) {
        process.exit(130);
      }

      if (writes.written) {
        process.stdout.write(
          '\n  Tip: versiona STRATUM.md en git — se carga automáticamente en cada sesión.\n\n',
        );
      } else {
        process.stderr.write(
          `\n${errorLabel} El agente terminó sin escribir STRATUM.md. Vuelve a intentarlo o usa un modelo mayor.\n\n`,
        );
        process.exit(1);
      }
    },
  );
