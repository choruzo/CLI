import { Command } from 'commander';
import { commandDefinitions } from '../command-definitions.js';
import { loadConfig } from '../../config/loader.js';
import { recentReports } from '../../session/incident-archive.js';
import { incidentMemory } from '../../session/incident-learning.js';
import { latestChecks } from '../../session/incident-health.js';
import { readIndex, recordResolution, resolutionFor } from '../../session/incident-knowledge.js';
import { checkLabel, followupReport, resourceLabel } from '../../session/incident-followup.js';
import { combinedStatus, watchLine } from '../../session/incident-series.js';
import {
  followRecovery,
  watchRecovery,
  type WatchOptions,
  type Verification,
} from '../../tools/infra/verify-recovery.js';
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
        process.stdout.write(
          '  ' +
            resourceLabel(check) +
            ' · ' +
            checkLabel(check) +
            ' · ' +
            check.checkedAt +
            (check.step?.mode === 'watch'
              ? ' · serie ' + check.series + ' · ' + check.step.index + '/' + check.step.total
              : '') +
            '\n',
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

const memory = new Command('memory')
  .description('Compare local outcomes for the same signal and resource. No server or model calls.')
  .argument('<id>', 'Incident id')
  .option('--json', 'Print a machine-readable result')
  .action((id: string, input: { json?: boolean }) => {
    try {
      const result = incidentMemory(process.cwd(), loadConfig(), id);
      process.stdout.write(input.json ? JSON.stringify(result) + '\n' : result.text);
    } catch (error) {
      memory.error(error instanceof Error ? error.message : String(error));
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

const reportCommand = new Command('report')
  .description('Read the post mortem, operator interventions and recovery history. Local only.')
  .argument('<id>', 'Incident id')
  .option('--save', 'Save a separate Markdown snapshot next to the original')
  .option('--json', 'Print a machine-readable result')
  .action((id: string, input: { save?: boolean; json?: boolean }) => {
    try {
      const result = followupReport(process.cwd(), loadConfig(), id, input.save);
      process.stdout.write(input.json ? JSON.stringify(result) + '\n' : result.markdown);
      if (result.path && !input.json) process.stderr.write('Copia local · ' + result.path + '\n');
    } catch (error) {
      reportCommand.error(error instanceof Error ? error.message : String(error));
    }
  });

function verificationCommand(watch: boolean) {
  const cmd = new Command(watch ? 'watch' : 'verify')
    .description(
      watch
        ? 'Follow recovery in the foreground with resumable, read-only windows. No daemon or LLM.'
        : 'Check one original service, Docker container or Kubernetes pod. Local or SSH, read-only.',
    )
    .argument('<id>', 'Incident id')
    .option('--target <target>', 'Original local or ssh:<alias> target', 'local')
    .option('--container <name>', 'Original Docker name or ID, requires --context')
    .option('--service <unit>', 'Original service name on the target')
    .option('--pod <name>', 'Original Kubernetes pod, requires --context and --namespace')
    .option('--context <name>', 'Expected active Docker or Kubernetes context')
    .option('--namespace <name>', 'Exact Kubernetes namespace')
    .option(
      '--intervention <text>',
      'Describe a change already applied by the operator, without credentials',
    )
    .option(
      '--checks <n>',
      watch ? 'Observation windows (2–145, default 13)' : 'Observation windows (1–12, default 1)',
    )
    .option(
      '--interval-seconds <n>',
      watch
        ? 'Seconds between windows (1–3600, default 300)'
        : 'Seconds between windows (1–300, default 5)',
    )
    .option(
      '--wait-seconds <n>',
      'Wait for fresh Docker probes or separate two state readings (1–120 seconds, default 15)',
    )
    .option('--json', 'Print a machine-readable result');
  if (watch)
    cmd.option(
      '--resume <series>',
      'Continue the original plan with the same explicit target and resource',
    );
  return cmd.action(
    async (
      id: string,
      input: Omit<WatchOptions, 'checks' | 'intervalSeconds' | 'waitSeconds' | 'signal' | 'env'> & {
        checks?: string;
        intervalSeconds?: string;
        waitSeconds?: string;
        json?: boolean;
      },
    ) => {
      const stop = new AbortController();
      const cancel = () => stop.abort();
      process.once('SIGINT', cancel);
      process.once('SIGTERM', cancel);
      try {
        const cwd = process.cwd();
        const config = loadConfig(cwd);
        const number = (v?: string) => (v === undefined ? undefined : Number(v));
        const options: WatchOptions = {
          target: input.target,
          container: input.container,
          service: input.service,
          pod: input.pod,
          namespace: input.namespace,
          context: input.context,
          intervention: input.intervention,
          checks: number(input.checks),
          intervalSeconds: number(input.intervalSeconds),
          waitSeconds: number(input.waitSeconds),
          resume: input.resume,
          signal: stop.signal,
        };
        let announced = false;
        const progress = (r: Verification) => {
          if (watch && r.series && !announced)
            process.stderr.write(
              'Serie · ' + r.series + ' · ventana ' + r.step!.index + '/' + r.step!.total + '\n',
            );
          announced = true;
          if (!input.json)
            process.stdout.write(
              (r.step ? '[' + r.step.index + '/' + r.step.total + '] ' : '') +
                r.status +
                (r.relapsed ? ' · recaída observada' : '') +
                (r.step?.gap ? ' · pausa sin cobertura' : '') +
                ' · ' +
                r.reason +
                '\nComprobación local · ' +
                r.path +
                '\n',
            );
        };
        if (watch) {
          const result = await watchRecovery(cwd, config, id, options, progress);
          process.stdout.write((input.json ? JSON.stringify(result) : watchLine(result)) + '\n');
          if (result.status !== 'recovered')
            process.exitCode = result.status === 'not_recovered' ? 2 : 3;
          return;
        }
        const readings = await followRecovery(cwd, config, id, options, progress);
        const status = combinedStatus(readings);
        const lastStatus = readings.at(-1)!.status;
        const relapses = readings.filter((r) => r.relapsed).length;
        if (input.json)
          process.stdout.write(
            JSON.stringify(
              readings.length === 1 ? readings[0] : { status, lastStatus, relapses, readings },
            ) + '\n',
          );
        else if (readings.length > 1)
          process.stdout.write(
            'Serie · ' +
              status +
              ' · última ventana ' +
              lastStatus +
              ' · recaídas ' +
              relapses +
              '\n',
          );
        if (status !== 'recovered') process.exitCode = status === 'not_recovered' ? 2 : 3;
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
        process.off('SIGTERM', cancel);
        await closeExecRuntime();
      }
    },
  );
}

export const incidentsCommand = commandDefinitions
  .incidents()
  .addCommand(list)
  .addCommand(reportCommand)
  .addCommand(memory)
  .addCommand(verificationCommand(false))
  .addCommand(verificationCommand(true))
  .addCommand(resolve);
