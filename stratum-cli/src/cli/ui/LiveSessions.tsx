import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { StratumClient } from '../../client/client.js';
import { fileDiscovery } from '../../client/discovery.js';
import type { ClientIdentity } from '../../client/handshake.js';
import { applyOverviewEvent, EMPTY_OVERVIEW } from '../../protocol/overview.js';
import {
  applySessionEvent,
  type ProtocolSessionSnapshot,
  type ProtocolSession,
  type ProtocolQuestionAnswer,
  type ProtocolRun,
} from '../../protocol/index.js';
import { cliVersion } from '../version.js';
import { formatChatMessage } from '../attach-view.js';
import { cleanPluginText } from '../../plugins/extensions.js';
import { theme } from './theme.js';
import TextInput from './components/TextInput.js';
import { QuestionPrompt } from './QuestionPrompt.js';
import { ContentView, wrapRows } from './PluginDialog.js';

const safe = (value: string) => cleanPluginText(value, undefined, 4000).replace(/[\n\t]/g, ' ');
const identity = (operator: boolean): ClientIdentity => ({
  kind: 'cli',
  name: 'Stratum · sesiones en vivo',
  version: cliVersion(),
  roles: [operator ? 'operator' : 'observer'],
});
const errorText = (error: unknown) => safe(error instanceof Error ? error.message : String(error));

export function useLiveSessions(enabled: boolean, operator: boolean) {
  const [client, setClient] = useState<StratumClient>();
  const [data, setData] = useState(EMPTY_OVERVIEW);
  const [runs, setRuns] = useState<ProtocolRun[]>([]);
  const [status, setStatus] = useState('Conectando…');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    setData(EMPTY_OVERVIEW);
    setRuns([]);
    setClient(undefined);
    setStatus('Conectando…');
    if (!enabled) return;
    let closed = false;
    const fail = (err: unknown) => {
      if (!closed) setStatus(errorText(err) + ' · T reintentar');
    };
    const peer = new StratumClient({
      discovery: fileDiscovery(),
      identity: identity(operator),
      reconnect: false,
      requestTimeoutMs: 10000,
      onStatus: (s) => {
        if (!closed && s === 'closed') {
          setClient(undefined);
          setStatus('Sin conexión con stratumd · T reintentar');
        }
      },
    });
    void peer
      .connect()
      .then(() => {
        if (closed) return;
        setClient(peer);
        peer.subscribeOverview({
          onOverview: (overview) => {
            if (!closed) {
              setData(overview);
              setStatus('');
            }
          },
          onEvent: (event) => {
            if (closed) return;
            setData((prev) => applyOverviewEvent(prev, event));
            switch (event.type) {
              case 'run.started':
              case 'run.updated':
              case 'run.completed':
              case 'run.failed':
              case 'run.cancelled':
                setRuns((prev) => [
                  event.data.run,
                  ...prev.filter((r) => r.sessionId !== event.sessionId),
                ]);
                break;
            }
          },
          onError: fail,
        });
        if (operator)
          void peer
            .request('runs.list', { active: true })
            .then(({ runs }) => {
              if (!closed)
                setRuns((prev) => [
                  ...prev,
                  ...runs.filter((r) => !prev.some((p) => p.sessionId === r.sessionId)),
                ]);
            })
            .catch(() => undefined);
      })
      .catch(fail);
    return () => {
      closed = true;
      peer.close();
    };
  }, [enabled, operator, attempt]);
  const pending = [...data.approvals, ...data.questions, ...data.plans];
  const label = (s: ProtocolSession) =>
    safe(
      (pending.some((p) => p.sessionId === s.id) ? '! ' : '') +
        s.state +
        ' · ' +
        basename(s.cwd) +
        ' · ' +
        (s.title || s.id),
    );
  return {
    client,
    runs,
    data,
    status,
    label,
    retry: () => retry((a) => a + 1),
    content: {
      type: 'text' as const,
      text: status || data.sessions.map(label).join('\n') || 'Sin sesiones vivas',
    },
  };
}
type Live = ReturnType<typeof useLiveSessions>;

/** El canal de aprobación se crea solo tras una decisión explícita y dura una operación. */
export async function resolveLive(key: string, send: (client: StratumClient) => Promise<unknown>) {
  const auth: ClientIdentity = { ...identity(false), roles: ['approver'], approverKey: key };
  const client = new StratumClient({
    identity: auth,
    discovery: fileDiscovery(),
    reconnect: false,
    requestTimeoutMs: 15000,
  });
  try {
    try {
      await client.connect();
    } finally {
      delete auth.approverKey;
    }
    if (!client.capabilities.includes('approve'))
      throw new Error('El daemon no concedió permiso de aprobación.');
    await send(client);
  } finally {
    client.close();
  }
}

function Entry({
  title,
  secret,
  submit,
}: {
  title: string;
  secret?: boolean;
  submit: (v: string) => void;
}) {
  const [value, set] = useState('');
  return (
    <Box flexDirection="column">
      <Text color={theme.accent}>{title}</Text>
      <Box>
        <Text>› </Text>
        <TextInput
          value={value}
          mask={secret ? '*' : undefined}
          onChange={set}
          onSubmit={(v) => {
            if (v.trim()) submit(v);
          }}
        />
      </Box>
    </Box>
  );
}

function Pending({
  snapshot,
  back,
  run,
}: {
  snapshot: ProtocolSessionSnapshot;
  back: () => void;
  run: (task: () => Promise<string>) => void;
}) {
  const a = snapshot.approvals.find((p) => p.status === 'pending');
  const p = !a ? snapshot.plans[0] : undefined;
  const q = !a && !p ? snapshot.questions[0] : undefined;
  const [choice, choose] = useState<'approve' | 'deny'>();
  const [answers, answer] = useState<ProtocolQuestionAnswer[]>();
  const [phrase, typed] = useState<string>();
  const [error, warn] = useState('');
  const { stdout } = useStdout();
  const sessionId = snapshot.session.id;
  const origin = a?.resolvable === 'origin';
  const needPhrase = choice === 'approve' && a?.confirmPhrase !== undefined && phrase === undefined;
  const keyNeeded = !needPhrase && !!(choice || answers);
  useInput((input, key) => {
    if (key.escape) {
      back();
      return;
    }
    if (origin || q || choice || key.ctrl || key.meta) return;
    if (input.toLowerCase() === 's') choose('approve');
    if (input.toLowerCase() === 'n') choose('deny');
  });
  if (!a && !p && !q) return <Text>Sin solicitudes pendientes · Esc volver</Text>;
  const submit = (secret: string) => {
    const send = async (client: StratumClient) => {
      const common = { sessionId, operationId: randomUUID() };
      if (a && choice && !origin)
        await client.request('approvals.resolve', {
          ...common,
          approvalId: a.id,
          decision: choice,
          phrase,
        });
      else if (p && choice)
        await client.request('plans.decide', {
          ...common,
          requestId: p.id,
          decision: choice === 'approve' ? 'approve' : 'reject',
        });
      else if (q && answers)
        await client.request('questions.answer', { ...common, requestId: q.id, answers });
      else throw new Error('La solicitud ya no está disponible.');
    };
    back();
    run(async () => {
      await resolveLive(secret, send);
      return 'Solicitud resuelta';
    });
  };
  const detail = a
    ? [a.tool + ' · ' + (a.target ?? 'local'), a.reason ?? '', a.description]
    : p
      ? [p.plan.summary, ...p.plan.steps.map((s, i) => `${i + 1}. ${s.title} ${s.detail ?? ''}`)]
      : [];
  return (
    <Box flexDirection="column">
      <Text bold color={theme.warning}>
        {a ? 'Aprobación de herramienta' : p ? 'Decisión de plan' : 'Preguntas'} · {sessionId}
      </Text>
      {!!detail.length && (
        <ContentView
          content={{ type: 'text', text: detail.map((t) => cleanPluginText(t)).join('\n') }}
          width={Math.max(8, (stdout.columns ?? 80) - 6)}
          height={Math.max(2, (stdout.rows ?? 24) - 13)}
          interactive={!choice}
        />
      )}
      {origin ? (
        <Text>Solo se puede resolver en la terminal de origen.</Text>
      ) : q && !answers ? (
        <QuestionPrompt questions={q.questions} onCancel={back} onSubmit={answer} />
      ) : needPhrase ? (
        <Entry
          key="phrase"
          title={'Escribe exactamente «' + safe(a!.confirmPhrase!) + '»'}
          submit={(v) => {
            if (v === a!.confirmPhrase) {
              typed(v);
              warn('');
            } else warn('La frase no coincide.');
          }}
        />
      ) : keyNeeded ? (
        <Entry
          key="key"
          secret
          title={
            (choice === 'deny' ? 'Denegar' : q ? 'Responder' : 'Aprobar') + ' · Clave de aprobador'
          }
          submit={submit}
        />
      ) : (
        <Text>S aprobar · N denegar</Text>
      )}
      {!!error && <Text color={theme.error}>{error}</Text>}
      <Text dimColor>Esc volver sin resolver</Text>
    </Box>
  );
}

export function LiveSessions({ live, close }: { live: Live; close: () => void }) {
  const { client, data, status } = live;
  const [selected, select] = useState<string>();
  const [opened, open] = useState<string>();
  const [snapshot, update] = useState<ProtocolSessionSnapshot>();
  const [mode, show] = useState<'input' | 'approval' | 'jobs' | 'cancel'>();
  const [jobId, setJob] = useState<string>();
  const [notice, notify] = useState('');
  const [offset, scroll] = useState(0);
  const [now, tick] = useState(Date.now);
  const pending = useRef(false);
  const { stdout } = useStdout();
  const height = Math.max(2, (stdout.rows ?? 24) - 11);
  const sessions = data.sessions;
  const index = Math.max(
    0,
    sessions.findIndex((s) => s.id === selected),
  );
  const current = opened ? sessions.find((s) => s.id === opened) : sessions[index];
  const detail = snapshot?.session.id === opened ? snapshot : undefined;
  const jobs = detail?.jobs ?? [];
  const at = Math.max(
    0,
    jobs.findIndex((j) => j.id === jobId),
  );
  const job = jobs[at];
  const back = () => {
    show(undefined);
    notify('');
  };
  const run = (task: () => Promise<string>) => {
    if (pending.current) return;
    pending.current = true;
    notify('Enviando…');
    void task()
      .then(notify, (err) => notify(errorText(err)))
      .finally(() => {
        pending.current = false;
      });
  };
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    update(undefined);
    scroll(0);
    show(undefined);
    if (!client || !opened) return;
    let closed = false;
    const sub = client.subscribeSession(
      opened,
      {
        onSnapshot: (s) => {
          if (!closed) update(s);
        },
        onEvent: (event) => {
          if (!closed) update((prev) => (prev ? applySessionEvent(prev, event) : prev));
        },
        onError: (err) => {
          if (!closed) notify(errorText(err));
        },
      },
      { volatile: true },
    );
    return () => {
      closed = true;
      sub.close();
    };
  }, [client, opened]);
  const transcript = React.useMemo(
    () =>
      detail
        ? [...detail.messages.slice(-500).map(formatChatMessage), detail.partial.text]
            .filter(Boolean)
            .flatMap((t) =>
              wrapRows(
                cleanPluginText(t, undefined, 30000),
                Math.max(8, (stdout.columns ?? 80) - 6),
              ),
            )
        : [],
    [detail?.messages, detail?.partial.text, stdout.columns],
  );
  const end = Math.max(height, transcript.length - offset);
  useInput((input, key) => {
    // Ink puede marcar Esc como meta. El diálogo de aprobación consume sus propias teclas.
    if (
      key.ctrl ||
      (key.meta && !key.escape) ||
      (mode === 'approval' && detail && current && !status)
    )
      return;
    const k = input.toLowerCase();
    if (key.escape) {
      if (mode) {
        back();
        return;
      }
      if (opened) {
        open(undefined);
        notify('');
        return;
      }
      close();
      return;
    }
    if (mode === 'input') return;
    if (k === 't' && status) {
      live.retry();
      return;
    }
    if (!current || !client || status) return;
    const sessionId = current.id;
    const operationId = randomUUID();
    if (mode === 'jobs') {
      if (key.upArrow || key.downArrow) setJob(jobs[at + (key.upArrow ? -1 : 1)]?.id ?? job?.id);
      if (k === 'x' && job?.status === 'running') {
        setJob(job.id);
        show('cancel');
      }
      return;
    }
    if (mode === 'cancel') {
      if (k === 's' && jobId && job?.id === jobId) {
        show('jobs');
        run(async () => {
          await client.request('jobs.cancel', { sessionId, jobId, operationId });
          return 'Cancelación solicitada';
        });
      }
      return;
    }
    if (k === 'p' || k === 'r') {
      const runId = current.currentRunId;
      if (!runId) return notify('Sin turno en curso');
      run(async () => {
        const result = await client.request(k === 'p' ? 'runs.pause' : 'runs.resume', {
          sessionId,
          runId,
          operationId,
        });
        return result.status === 'requested'
          ? 'Pausa solicitada para el próximo punto seguro'
          : result.status;
      });
      return;
    }
    if (!opened) {
      if (key.upArrow || key.downArrow) {
        select(sessions[index + (key.upArrow ? -1 : 1)]?.id ?? sessionId);
        notify('');
      }
      if (key.return) {
        select(sessionId);
        open(sessionId);
        notify('');
      }
      return;
    }
    if (!detail) return;
    if (key.upArrow || key.pageUp)
      scroll(Math.max(0, Math.min(transcript.length - height, offset + (key.pageUp ? height : 1))));
    if (key.downArrow || key.pageDown) scroll(Math.max(0, offset - (key.pageDown ? height : 1)));
    if (k === 'i') {
      if (!current.currentRunId && current.host.kind === 'peer')
        notify('Esta sesión está en otra terminal. Usa /desktop allí para pasarla a stratumd.');
      else show('input');
    }
    if (k === 'a') show('approval');
    if (k === 'j') show('jobs');
    if (k === 'b')
      run(async () => {
        const r = await client.request('jobs.background', { sessionId, operationId });
        return (
          'En segundo plano · ' +
          r.moved +
          (r.errors.length ? ' · ' + safe(r.errors.join(', ')) : '')
        );
      });
  });
  const send = (text: string) => {
    if (!client || !current || !opened || pending.current) return;
    const args = { sessionId: opened, operationId: randomUUID() };
    back();
    scroll(0);
    run(async () => {
      if (current.currentRunId)
        return (await client.request('runs.steer', { ...args, text })).status;
      await client.request('runs.start', { ...args, input: text });
      return 'Turno enviado';
    });
  };
  const start = Math.max(0, index - height + 1);
  const running = sessions.filter((s) => s.state === 'running').length;
  const waiting = sessions.filter((s) => s.state === 'waiting').length;
  const id =
    detail?.approvals.find((a) => a.status === 'pending')?.id ??
    detail?.plans[0]?.id ??
    detail?.questions[0]?.id;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.borderAccent} paddingX={1}>
      <Text color={theme.accent} bold wrap="truncate-end">
        Sesiones en vivo · {running} trabajando · {waiting} pendientes · {sessions.length} en total
      </Text>
      {status ? (
        <Text color={theme.warning}>{status}</Text>
      ) : !opened ? (
        <>
          {!sessions.length && <Text>Sin sesiones vivas</Text>}
          {sessions.slice(start, start + height).map((s) => {
            const since = live.runs.find((r) => r.id === s.currentRunId)?.startedAt ?? s.updatedAt;
            return (
              <Text key={s.id} color={current === s ? theme.accent : undefined} wrap="truncate-end">
                {current === s ? '❯ ' : '  '}
                {Math.max(0, Math.floor((now - since) / 1000))}s · {live.label(s)}
              </Text>
            );
          })}
          {current && (
            <Text dimColor wrap="truncate-end">
              {current.host.kind} · {safe(current.cwd)} · {current.id}
            </Text>
          )}
        </>
      ) : !current ? (
        <Text>La sesión se cerró.</Text>
      ) : !detail ? (
        <Text>Cargando conversación…</Text>
      ) : (
        <>
          <Text wrap="truncate-end" bold>
            {safe(current.cwd)} · {current.state} · {safe(current.model)}{' '}
            {id ? '· ! pendiente' : ''}
          </Text>
          {mode === 'approval' ? (
            <Pending key={id ?? 'empty'} snapshot={detail} run={run} back={back} />
          ) : mode === 'jobs' || mode === 'cancel' ? (
            <>
              {!jobs.length && <Text>Sin tareas en segundo plano</Text>}
              {jobs.slice(Math.max(0, at - height + 1), Math.max(height, at + 1)).map((j) => (
                <Text key={j.id} color={job === j ? theme.accent : undefined} wrap="truncate-end">
                  {job === j ? '❯ ' : '  '}
                  {j.id} · {j.status} · {safe(j.command)}
                </Text>
              ))}
              <Text>
                {mode === 'jobs'
                  ? '↑↓ elegir · X cancelar tarea'
                  : '¿Cancelar la tarea ' + jobId + '? S confirmar'}
              </Text>
            </>
          ) : (
            <>
              {transcript.slice(Math.max(0, end - height), end).map((line, i) => (
                <Text key={i} wrap="truncate-end">
                  {line || ' '}
                </Text>
              ))}
              {mode === 'input' && (
                <Entry
                  title={current.currentRunId ? 'Añadir indicación' : 'Nuevo turno'}
                  submit={send}
                />
              )}
            </>
          )}
        </>
      )}
      {notice && (
        <Text color={theme.warning} wrap="truncate-end">
          {notice}
        </Text>
      )}
      {!mode && (
        <Text dimColor wrap="truncate-end">
          {opened
            ? 'I escribir · A solicitudes · J tareas · B segundo plano'
            : '↑↓ seleccionar · Enter abrir'}{' '}
          · P pausar · R reanudar
        </Text>
      )}
      {mode !== 'approval' && <Text dimColor>Esc volver</Text>}
    </Box>
  );
}
