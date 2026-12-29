import { Command } from 'commander';
import { commandDefinitions } from '../command-definitions.js';
import { loadConfig } from '../../config/loader.js';
import { recentReports } from '../../session/incident-archive.js';
import { latestChecks } from '../../session/incident-health.js';
import { readIndex, recordResolution, resolutionFor } from '../../session/incident-knowledge.js';
import { verifyRecovery } from '../../tools/infra/verify-recovery.js';
import { closeExecRuntime } from '../../tools/exec/runtime.js';

const list = new Command('list')
  .description('List up to 40 recent local incident reports and operator-verified fixes')
  .action(() => {
    const cwd = process.cwd();
    const config = loadConfig(cwd);
    const reports = recentReports(cwd);
    const checks = latestChecks(cwd, reports);
    if (!reports.length) process.stdout.write('No hay informes locales disponibles.\n');
    for (const report of reports) {
      const index = readIndex(report);
      const state = index
        ? 'cerrado'
        : report.text.includes('\n**Inconcluso**')
          ? 'inconcluso'
          : report.text.includes('\n**En investigación**')
            ? 'abierto'
            : 'sin índice';
      process.stdout.write(
        report.id + '  ' + state + '  .stratum/incidents/' + report.id + '.md\n',
      );
      for (const check of checks.get(report.id)?.values() ?? []) {
        const label = {
          recovered: 'salud recuperada',
          not_recovered: 'sin recuperar',
          inconclusive: 'sin verificar',
        }[check.status];
        process.stdout.write(
          `  Docker · ${check.baseline.evidence} · ${label} · ${check.checkedAt}\n`,
        );
      }
      for (const cause of index?.causes ?? []) {
        const resolution = resolutionFor(cwd, config, report, cause.hypothesis);
        process.stdout.write(
          '  ' +
            cause.hypothesis +
            ' · ' +
            (resolution
              ? 'Solución declarada por el operador · ' +
                resolution.solution +
                '\n    Verificación · ' +
                resolution.verification
              : 'Sin solución registrada') +
            '\n',
        );
      }
    }
  });

const resolve = new Command('resolve')
  .description('Record a fix already applied and checked by the operator. Local only.')
  .argument('<id>', 'Incident id')
  .option('--hypothesis <id>', 'Confirmed hypothesis (required if there is more than one)')
  .requiredOption('--solution <text>', 'What you applied, without credentials')
  .requiredOption('--verification <text>', 'What you checked after the change')
  .action((id: string, input: { hypothesis?: string; solution: string; verification: string }) => {
    try {
      const stored = recordResolution(process.cwd(), loadConfig(), id, input);
      process.stdout.write(
        'Solución declarada por el operador para ' + stored.hypothesis + ' · ' + stored.path + '\n',
      );
    } catch (error) {
      resolve.error(error instanceof Error ? error.message : String(error));
    }
  });

const verify = new Command('verify')
  .description(
    'Check recovery on the same local Docker container using new health checks and recent logs. Read-only.',
  )
  .argument('<id>', 'Incident id')
  .requiredOption('--container <name>', 'Exact name or ID used in the original diagnosis')
  .requiredOption('--context <name>', 'Expected active local Docker context')
  .option('--wait-seconds <n>', 'Wait up to 1–120 seconds for new probes', '15')
  .option('--json', 'Print a machine-readable result')
  .action(
    async (
      id: string,
      input: { container: string; context: string; waitSeconds: string; json?: boolean },
    ) => {
      const stop = new AbortController();
      const cancel = () => stop.abort();
      process.once('SIGINT', cancel);
      try {
        const cwd = process.cwd();
        const result = await verifyRecovery(cwd, loadConfig(cwd), id, {
          container: input.container,
          context: input.context,
          waitSeconds: Number(input.waitSeconds),
          signal: stop.signal,
        });
        process.stdout.write(
          input.json
            ? JSON.stringify(result) + '\n'
            : result.status +
                ' · ' +
                result.reason +
                '\nComprobación local · ' +
                result.path +
                '\n',
        );
        if (result.status !== 'recovered')
          process.exitCode = result.status === 'not_recovered' ? 2 : 3;
      } catch (error) {
        process.stderr.write(
          (stop.signal.aborted
            ? 'Verificación cancelada.'
            : error instanceof Error
              ? error.message
              : String(error)) + '\n',
        );
        process.exitCode = stop.signal.aborted ? 130 : 1;
      } finally {
        process.off('SIGINT', cancel);
        await closeExecRuntime();
      }
    },
  );

export const incidentsCommand = commandDefinitions
  .incidents()
  .addCommand(list)
  .addCommand(verify)
  .addCommand(resolve);
