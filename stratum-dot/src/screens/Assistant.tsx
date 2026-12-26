import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { describeCommandError, useRunActions } from '../app/actions';
import { ErrorBoundary } from '../app/ErrorBoundary';
import { SECTION_TABS, sectionOf } from '../app/sections';
import { CONTEXT_QUERY, useMedia } from '../app/useMedia';
import type { Updates } from '../app/useUpdates';
import { AboutDot } from '../components/AboutDot';
import { Agenda, useAgendaRefresh } from '../components/Agenda';
import { BoxPanel } from '../components/BoxPanel';
import { Icon } from '../components/icons';
import { Rest, isQuiet } from '../components/Rest';
import { MemoryPanel } from '../components/MemoryPanel';
import { HealthPanel } from '../components/HealthPanel';
import { RemindersPanel } from '../components/RemindersPanel';
import { WatchesPanel } from '../components/WatchesPanel';
import { RoutinesPanel } from '../components/RoutinesPanel';
import { ConnectorsPanel } from '../components/ConnectorsPanel';
import { TelegramPanel } from '../components/TelegramPanel';
import { useNative } from '../bridge/context';
import { toCommandError } from '../bridge/native';
import type { ProtocolSessionSnapshot } from '../protocol';
import { parseFreshConversation, parseOpenedSession } from '../protocol/results';
import { activeRun, pendingCount } from '../protocol/view';
import { useSessions } from '../stores/sessionStore';
import { OPENING_TTL_MS, useUi, type AssistantTab } from '../stores/uiStore';
import { SessionDetail } from './SessionDetail';

/** El agente embebido de Dot (M14, `docs/protocol.md` §22). */
export const COMPANION_AGENT = 'companion';

interface Props {
  now: number;
  /** Hay conexión con el daemon y este Dot puede conducir runs. */
  canControl: boolean;
  connected: boolean;
  composerRef: RefObject<HTMLTextAreaElement>;
  /** Vuelve a la cabina (las sesiones). El asistente sigue vivo en el daemon. */
  onBack(): void;
  /** M16 — abre la sesión de una rutina en el detalle de la cabina, como cualquier otra. */
  onOpenSession(sessionId: string): void;
  /** Lo que espera a una persona, de **todas** las sesiones que Dot sigue. */
  waiting: number;
  updates: Updates;
}

/**
 * La vista *Asistente* (M14, PRD de Dot §23.8): la conversación con el
 * `companion` y su caja. La sesión la abre el daemon, que devuelve la misma si
 * ya existe; Dot solo la pide y la pinta como cualquier otra (sale de su foto).
 * Un panel a la vez, a cualquier ancho (`app/sections.ts`): lo que no se ve no se
 * monta. Con sitio de sobra, al lado del chat van la agenda y la pantalla de la caja.
 */
export function Assistant({ now, canControl, connected, composerRef, onBack, onOpenSession, waiting, updates }: Props) {
  const native = useNative();
  const companionId = useUi((s) => s.companionId);
  const tab = useUi((s) => s.assistantTab);
  const section = sectionOf('assistant', tab);
  const withContext = useMedia(CONTEXT_QUERY);
  useAgendaRefresh(connected && (section === 'chat' || tab === 'agenda'));
  const openedAt = useUi((s) => (s.companionId ? s.opening[s.companionId] : undefined));
  const entry = useSessions((s) => (companionId ? s.sessions[companionId] : undefined));
  const listed = useSessions((s) => s.listed);
  const snapshot = entry?.snapshot ?? null;
  useCompactAsk(companionId, snapshot, canControl && connected);
  // En reposo, la conversación se abre a mano; un run nuevo la trae de vuelta y
  // deja el reposo listo para la próxima vez que se quede callada.
  const [showChat, setShowChat] = useState(false);
  const document = useUi((s) => s.document);
  const [sharing, setSharing] = useState(false);
  async function shareDocument(accept: boolean) {
    if (!document || sharing) return;
    if ('error' in document) {
      useUi.setState({ document: null });
      return;
    }
    if (accept && !companionId) return;
    setSharing(true);
    try {
      const paths = await native.shareDocument(document.nonce, accept);
      const ui = useUi.getState();
      if (paths?.length && companionId && accept) {
        const draft = ui.drafts[companionId] ?? '';
        const previous = draft.match(/\[Document: \/exchange\/[^\]\n]+\]/g)?.length ?? 0;
        const refs = paths.map((path, i) =>
          (previous + paths.length > 1 ? '#' + (previous + i + 1) + ' ' : '') + '[Document: ' + path + ']',
        );
        const prefix = draft && !draft.endsWith('\n') ? draft + '\n' : draft;
        ui.setDraft(companionId, prefix + refs.join('\n') + '\n');
        setShowChat(true);
      }
      if (ui.document === document) useUi.setState({ document: null });
    } catch (error) {
      if (useUi.getState().document === document) {
        useUi.setState({ document: accept ? { error: toCommandError(error).message } : null });
      }
    } finally {
      setSharing(false);
    }
  }
  const runId = snapshot ? (activeRun(snapshot)?.id ?? null) : null;
  useEffect(() => {
    if (runId) setShowChat(false);
  }, [runId]);
  const [openError, setOpenError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const opening = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Abrir (o retomar) la sesión del asistente. Una vez por intento: si falla,
  // se dice y se reintenta solo si la persona lo pide.
  useEffect(() => {
    if (!connected || !canControl || companionId || opening.current || openError) return;
    opening.current = true;
    void native
      .openSession({ agent: COMPANION_AGENT })
      .then((raw) => {
        if (!alive.current) return;
        const session = parseOpenedSession(raw);
        if (!session) {
          setOpenError('The daemon answered in a way this version of Dot cannot read.');
          return;
        }
        const ui = useUi.getState();
        ui.setOpening(session.id, Date.now());
        ui.setCompanionId(session.id);
        void native.focusSession(session.id).catch(() => undefined);
      })
      .catch((err: unknown) => {
        if (!alive.current) return;
        const error = toCommandError(err);
        setOpenError(
          error.kind === 'unknown'
            ? 'Result unknown: the daemon did not answer in time. Retry: if the assistant was opened, you get the same one.'
            : describeCommandError(error),
        );
      })
      .finally(() => {
        opening.current = false;
      });
  }, [native, connected, canControl, companionId, openError, attempt]);

  // Lo que se mira recibe el texto según se genera.
  useEffect(() => {
    if (companionId) void native.focusSession(companionId).catch(() => undefined);
  }, [native, companionId]);

  const retry = () => {
    setOpenError(null);
    setAttempt((n) => n + 1);
  };
  /** La sesión ya no existe (se cerró en otro sitio): pedir otra es explícito. */
  const startOver = () => {
    useUi.getState().setCompanionId(null);
    retry();
  };

  const fresh = useNewConversation({
    offered: companionId !== null,
    canControl: canControl && connected,
    // Sin la foto de la sesión (recién abierta) no se sabe si está en reposo.
    busy: snapshot ? runId !== null : true,
    onOpened: (id) => {
      const ui = useUi.getState();
      ui.setOpening(id, Date.now());
      ui.setCompanionId(id);
    },
    onUnknown: startOver,
  });
  const resting =
    connected && !showChat && snapshot !== null && pendingCount(snapshot) === 0 && isQuiet(snapshot.messages, now);

  let conversation;
  if (companionId && entry) {
    conversation = (
      <ErrorBoundary
        resetKey={`${companionId}:${entry.snapshot?.seq ?? ''}`}
        fallback={() => (
          <section className="detail" role="alert">
            <p>The assistant&apos;s conversation can&apos;t be displayed. The rest of Dot keeps working.</p>
          </section>
        )}
      >
        <SessionDetail
          sessionId={companionId}
          entry={entry}
          now={now}
          canControl={canControl}
          connected={connected}
          composerRef={composerRef}
          onBack={onBack}
          assistant={{
            // Trabajando no se puede archivar: su sitio en la barra es de Pause y Cancel.
            action: runId ? null : fresh.action,
            rest: resting ? (
              <Rest now={now} waiting={waiting} messages={snapshot.messages} onShow={() => setShowChat(true)} />
            ) : null,
          }}
        />
      </ErrorBoundary>
    );
  } else if (openError) {
    conversation = (
      <section className="detail" aria-label="Assistant">
        <p className="note bad" role="alert">
          The assistant could not be opened: {openError}
        </p>
        <div className="controls">
          <button type="button" className="btn primary" disabled={!canControl} onClick={retry}>
            Retry
          </button>
        </div>
      </section>
    );
  } else if (companionId && listed && connected && (openedAt === undefined || now - openedAt >= OPENING_TTL_MS)) {
    conversation = (
      <section className="detail" aria-label="Assistant" data-session="gone">
        <h2>The assistant&apos;s conversation ended</h2>
        <p className="muted">
          The daemon no longer has it (it was closed somewhere else). What the assistant remembers is kept: it is not
          part of the conversation.
        </p>
        <div className="controls">
          <button type="button" className="btn primary" disabled={!canControl} onClick={startOver}>
            New conversation
          </button>
        </div>
      </section>
    );
  } else {
    conversation = (
      <section className="detail" aria-label="Assistant">
        <p className="muted" role="status">
          {connected ? (canControl ? 'Opening the assistant…' : 'This client cannot talk to the assistant.') : 'Not connected to the Stratum daemon.'}
        </p>
      </section>
    );
  }

  if (section !== 'chat') {
    return (
      <main className="body assistant panels" data-tab={tab}>
        {section === 'today' || section === 'system' ? <PanelTabs section={section} tab={tab} /> : null}
        <div className="assistant-pane">
          {tab === 'agenda' ? (
            <Agenda connected={connected} now={now} />
          ) : tab === 'reminders' ? (
            <RemindersPanel connected={connected} canControl={canControl} now={now} />
          ) : tab === 'routines' ? (
            <RoutinesPanel connected={connected} canControl={canControl} onOpenSession={onOpenSession} />
          ) : tab === 'watches' ? (
            <WatchesPanel connected={connected} canControl={canControl} />
          ) : tab === 'box' ? (
            <BoxPanel connected={connected} canControl={canControl} sessionId={companionId} snapshot={snapshot} />
          ) : tab === 'connectors' ? (
            <ConnectorsPanel connected={connected} canControl={canControl} />
          ) : tab === 'telegram' ? (
            <TelegramPanel connected={connected} canControl={canControl} />
          ) : tab === 'health' ? (
            <HealthPanel connected={connected} />
          ) : (
            <MemoryPanel
              connected={connected}
              canControl={canControl}
              companionId={companionId}
              snapshot={snapshot}
              onOpenSession={onOpenSession}
            />
          )}
          {section === 'system' ? <AboutDot updates={updates} /> : null}
        </div>
      </main>
    );
  }
  return (
    <main className={`body assistant chat ${withContext ? 'with-context' : ''}`} data-tab={tab}>
      <div className="assistant-chat">
        {document ? (
          <section className="note document-drop" aria-label="Dropped document">
            {'error' in document ? <p role="alert">{document.error}</p> : (
              <>
                {document.names.length === 1 ? <strong><bdi>{document.names[0]}</bdi></strong> : (
                  <ol>{document.names.map((name, i) => <li key={i}><bdi>{name}</bdi></li>)}</ol>
                )}
                <p className="small">Copy to the shared box folder and add to your draft? Copies stay there even if you discard the draft.</p>
              </>
            )}
            <div className="controls">
              {'nonce' in document ? (
                <button type="button" className="btn primary" disabled={!companionId || !connected || !canControl || sharing} onClick={() => void shareDocument(true)}>
                  {sharing ? 'Copying…' : 'Share with box'}
                </button>
              ) : null}
              <button type="button" className="btn" disabled={sharing} onClick={() => void shareDocument(false)}>
                {'error' in document ? 'Dismiss' : 'Cancel'}
              </button>
            </div>
          </section>
        ) : null}
        {fresh.panel}
        {snapshot ? null : fresh.action}
        {conversation}
      </div>
      {withContext ? (
        <aside className="context" aria-label="At a glance">
          <Agenda connected={connected} now={now} compact />
          <BoxPanel
            connected={connected}
            canControl={canControl}
            sessionId={companionId}
            snapshot={snapshot}
            glance
          />
        </aside>
      ) : null}
    </main>
  );
}

/**
 * Lo escrito en el Dot compacto (PRD §8.2): en cuanto hay sesión del asistente
 * y su foto, se le envía una vez —un run nuevo o, si está trabajando,
 * steering—. Si no sale, se queda en su campo para que no se pierda.
 */
function useCompactAsk(companionId: string | null, snapshot: ProtocolSessionSnapshot | null, canControl: boolean) {
  const pending = useUi((s) => s.pendingAsk);
  const { steer, send } = useRunActions(companionId ?? '');
  useEffect(() => {
    if (pending === null || !companionId || !snapshot || !canControl) return;
    const ui = useUi.getState();
    ui.setPendingAsk(null);
    const run = activeRun(snapshot);
    const sent = run ? steer(pending, run.status === 'paused') : send(pending, snapshot.run?.id ?? null);
    void sent.then((ok) => {
      if (!ok) useUi.getState().setDraft(companionId, pending);
    });
  }, [pending, companionId, snapshot, canControl, steer, send]);
}

/** Los paneles hermanos de una sección (*Today*, *System*): cuatro como mucho, caben a 360 px. */
function PanelTabs({ section, tab }: { section: 'today' | 'system'; tab: AssistantTab }) {
  return (
    <div className="tabs panel-tabs" role="tablist" aria-label={section === 'today' ? 'Today' : 'System'}>
      {SECTION_TABS[section].map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={tab === t.id}
          className="tab"
          onClick={() => useUi.getState().setAssistantTab(t.id)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Cierre de M14 — empezar una conversación nueva con el asistente (§22.1 del
 * protocolo). Explícito y confirmado en la página: el daemon compacta la actual
 * a su memoria, la archiva y abre otra que hereda lo que recordaba. Solo en
 * reposo. Sin estado optimista: lo que se pinta es lo que contesta el daemon.
 */
function useNewConversation({
  offered,
  canControl,
  busy,
  onOpened,
  onUnknown,
}: {
  /** Hay una conversación que archivar. */
  offered: boolean;
  canControl: boolean;
  /** Hay un run en curso: el daemon lo rechazaría. */
  busy: boolean;
  onOpened(sessionId: string): void;
  /** Sin respuesta: se vuelve a pedir la del asistente, que es la que haya. */
  onUnknown(): void;
}): { action: ReactNode; panel: ReactNode } {
  const native = useNative();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const start = async () => {
    setSending(true);
    setMessage(null);
    try {
      const result = parseFreshConversation(await native.newCompanionConversation());
      if (!alive.current) return;
      if (!result) {
        setMessage({ text: 'The daemon answered in a way this version of Dot cannot read.', tone: 'error' });
        return;
      }
      setConfirming(false);
      setMessage({
        text: result.archived
          ? result.archived.memoryCarried
            ? 'New conversation. The previous one was archived, and what it remembered was carried over.'
            : 'New conversation. The previous one was archived; there was nothing to carry over.'
          : 'New conversation.',
        tone: 'info',
      });
      onOpened(result.session.id);
    } catch (err) {
      if (!alive.current) return;
      const error = toCommandError(err);
      if (error.kind === 'unknown') {
        setConfirming(false);
        setMessage({
          text: 'Result unknown: the daemon did not answer in time. Showing whichever conversation is current.',
          tone: 'error',
        });
        onUnknown();
        return;
      }
      setMessage({ text: describeCommandError(error), tone: 'error' });
    } finally {
      if (alive.current) setSending(false);
    }
  };

  if (!offered) return { action: null, panel: null };
  return {
    action: (
      <button
        type="button"
        className="btn ghost small new-conversation"
        data-e2e="new-conversation"
        aria-label="New conversation"
        disabled={!canControl || busy || confirming}
        title={
          busy ? 'New conversation: wait until the assistant finishes' : 'New conversation: archives this one and starts another'
        }
        onClick={() => {
          setMessage(null);
          setConfirming(true);
        }}
      >
        <Icon name="plus" />
      </button>
    ),
    panel:
      confirming || message ? (
        <div className="new-conversation-panel">
          {confirming ? (
            <div role="group" aria-label="Start a new conversation">
              <p className="small">
                Start a new conversation? This one is summarized into the assistant&apos;s memory and archived; the new
                one starts with what it remembered. What the assistant remembers for good is not affected.
              </p>
              <div className="controls">
                <button
                  type="button"
                  className="btn primary small"
                  disabled={!canControl || busy || sending}
                  onClick={() => void start()}
                >
                  {sending ? 'Summarizing…' : 'Start new conversation'}
                </button>
                <button
                  type="button"
                  className="btn ghost small"
                  disabled={sending}
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
          {sending ? (
            <p className="pending small" role="status">
              Summarizing this conversation… This calls the memory model and can take a minute.
            </p>
          ) : null}
          {message ? (
            <p
              className={`note small ${message.tone === 'error' ? 'bad' : ''}`}
              role={message.tone === 'error' ? 'alert' : 'status'}
            >
              {message.text}
            </p>
          ) : null}
        </div>
      ) : null,
  };
}
