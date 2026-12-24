import { useMemo } from 'react';
import type { ProtocolSubagent, ProtocolToolCall } from '../../protocol';
import { formatElapsed } from './JobsPanel';

const STATUS_LABEL: Record<ProtocolSubagent['status'], string> = {
  running: 'trabajando',
  completed: 'terminado',
  failed: 'falló',
  cancelled: 'cancelado',
  budget_exceeded: 'agotó su presupuesto',
  interrupted: 'interrumpido',
};

const TOOL_LABEL: Record<ProtocolToolCall['state'], string> = {
  pending: 'pendiente',
  running: 'en marcha',
  completed: 'hecha',
  error: 'error',
  blocked: 'bloqueada',
};

const FILE_LABEL: Record<NonNullable<ProtocolSubagent['filesChanged']>[number]['action'], string> = {
  created: 'creado',
  modified: 'modificado',
  deleted: 'borrado',
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Las llamadas de cada subagente, en el orden en que empezaron. */
export function callsBySubagent(calls: ProtocolToolCall[]): Map<string, ProtocolToolCall[]> {
  const out = new Map<string, ProtocolToolCall[]>();
  for (const call of calls) {
    if (!call.subagentId) continue;
    const own = out.get(call.subagentId);
    if (own) own.push(call);
    else out.set(call.subagentId, [call]);
  }
  for (const own of out.values()) own.sort((a, b) => a.startedAt - b.startedAt);
  return out;
}

function SubagentRow({ subagent, calls }: { subagent: ProtocolSubagent; calls: ProtocolToolCall[] }) {
  const running = subagent.status === 'running';
  const current = running ? calls.filter((c) => c.state === 'running').at(-1) : undefined;
  const files = subagent.filesChanged ?? [];
  return (
    <li className="subagent-row" data-status={subagent.status}>
      <strong className="subagent-row__name">{subagent.profile || 'subagente'}</strong>
      <p className="subagent-row__task" title={subagent.task}>
        {subagent.task}
      </p>
      <span className="job-row__meta">
        <span className="subagent-row__status" data-status={subagent.status}>
          {STATUS_LABEL[subagent.status]}
        </span>
        {subagent.durationMs !== undefined && <span>{formatElapsed(subagent.durationMs)}</span>}
        {subagent.iterations !== undefined && (
          <span>{plural(subagent.iterations, 'iteración', 'iteraciones')}</span>
        )}
      </span>
      {current && (
        <p className="subagent-row__current">
          Ahora: <code>{current.description || current.name}</code>
        </p>
      )}
      {subagent.error && (
        <p className="notice" data-tone="warning">
          {subagent.error}
        </p>
      )}
      {calls.length > 0 && (
        <details className="subagent-row__details">
          <summary>{plural(calls.length, 'herramienta', 'herramientas')}</summary>
          <ul className="subagent-calls">
            {calls.map((call) => (
              <li key={call.id} data-state={call.state}>
                <code title={call.error ?? call.description}>{call.description || call.name}</code>
                <span>{TOOL_LABEL[call.state]}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {files.length > 0 && (
        <details className="subagent-row__details">
          <summary>{plural(files.length, 'fichero cambiado', 'ficheros cambiados')}</summary>
          <ul className="subagent-calls">
            {files.map((file) => (
              <li key={file.path}>
                <code title={file.path}>{file.path}</code>
                <span>{FILE_LABEL[file.action]}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {subagent.summary && (
        <details className="subagent-row__details">
          <summary>Lo que entregó</summary>
          <p className="subagent-row__summary">{subagent.summary}</p>
        </details>
      )}
    </li>
  );
}

/**
 * Los subagentes del último turno (`delegate_task`, `@perfil`): qué se les
 * pidió, por dónde van y qué entregaron. Todo sale de la foto de la sesión;
 * solo se mira: se cancelan cancelando el turno.
 */
export function SubagentsPanel({
  subagents,
  toolCalls,
  hasSession,
}: {
  subagents: ProtocolSubagent[];
  toolCalls: ProtocolToolCall[];
  hasSession: boolean;
}) {
  const calls = useMemo(() => callsBySubagent(toolCalls), [toolCalls]);
  return (
    <div className="side-panel">
      <div className="side-panel__header">
        <h2 className="side-panel__title">Subagentes</h2>
      </div>
      <div className="side-panel__body">
        {!hasSession ? (
          <p className="side-panel__empty">Abre una sesión de código para ver sus subagentes.</p>
        ) : subagents.length === 0 ? (
          <p className="side-panel__empty">
            En este turno no ha trabajado ningún subagente.
            <br />
            Aparecen cuando el agente delega una tarea en otro perfil.
          </p>
        ) : (
          <>
            <p className="side-panel__empty">Los del último turno: la lista se vacía al empezar otro.</p>
            <ul className="job-list">
              {subagents.map((s) => (
                <SubagentRow key={s.id} subagent={s} calls={calls.get(s.id) ?? []} />
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
