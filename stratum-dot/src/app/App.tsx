import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useNative } from '../bridge/context';
import { AboutDot } from '../components/AboutDot';
import { ConnectionBanner, connectionLabel, connectionTone } from '../components/ConnectionBanner';
import { SectionNav } from '../components/SectionNav';
import { Dot } from '../components/StatusBadge';
import { Layers } from '../components/icons';
import { UpdateBanner } from '../components/UpdateBanner';
import { collectPending } from '../protocol/interactions';
import { countByKind, countsLabel, pendingCount } from '../protocol/view';
import { Assistant } from '../screens/Assistant';
import { HumanInput } from '../screens/HumanInput';
import { Incompatible } from '../screens/Incompatible';
import { NewChat } from '../screens/NewChat';
import { Overview } from '../screens/Overview';
import { SessionDetail } from '../screens/SessionDetail';
import { canControl, useConnection } from '../stores/connectionStore';
import { useSessions } from '../stores/sessionStore';
import { OPENING_TTL_MS, useUi } from '../stores/uiStore';
import { ErrorBoundary } from './ErrorBoundary';
import { FIRST_TAB, sectionOf, type Section } from './sections';
import { useNow } from './useNow';
import { useUpdates } from './useUpdates';

/**
 * La navegación (cinco secciones, siempre a la vista), la cabecera (daemon,
 * sesiones, lo que espera a una persona) y la sección que se mira: el asistente
 * (M14) y sus paneles, las sesiones, o el centro de aprobaciones.
 */
export function App() {
  const native = useNative();
  const connection = useConnection((s) => s.state);
  const updates = useUpdates();
  const count = useSessions((s) => s.order.length);
  const listed = useSessions((s) => s.listed);
  const selectedId = useUi((s) => s.selectedId);
  // Solo la sesión que se mira: lo que le llega a otra no repinta esto.
  const selected = useSessions((s) => (selectedId ? s.sessions[selectedId] : undefined));
  const composingNew = useUi((s) => s.composingNew);
  const openedAt = useUi((s) => (selectedId ? s.opening[selectedId] : undefined));
  const select = useUi((s) => s.select);
  const setComposingNew = useUi((s) => s.setComposingNew);
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
  const assistantTab = useUi((s) => s.assistantTab);
  const setAssistantTab = useUi((s) => s.setAssistantTab);
  const goHome = useUi((s) => s.goHome);
  const centerFrom = useUi((s) => s.centerFrom);
  const openHumanInput = useUi((s) => s.openHumanInput);
  const companionId = useUi((s) => s.companionId);
  const companion = useSessions((s) => (companionId ? s.sessions[companionId]?.snapshot : null));
  const section = sectionOf(view, assistantTab);
  const order = useSessions((s) => s.order);
  const sessions = useSessions((s) => s.sessions);
  const now = useNow();
  const composerRef = useRef<HTMLTextAreaElement>(null);

  const connected = connection.kind === 'connected';
  const control = canControl(connection);

  const choose = useCallback(
    (id: string | null) => {
      select(id);
      void native.focusSession(id).catch(() => undefined);
    },
    [native, select],
  );
  const retry = useCallback(() => void native.retry().catch(() => undefined), [native]);
  // Un chat nuevo es de la cabina: desde el asistente (el inicio) también se va allí.
  const newChat = useCallback(() => {
    setComposingNew(true);
    setView('sessions');
  }, [setComposingNew, setView]);

  // Lo que espera a una persona, de todas las sesiones: sale de sus fotos.
  const counts = useMemo(() => {
    const snapshots: Record<string, (typeof sessions)[string]['snapshot']> = {};
    for (const id of order) snapshots[id] = sessions[id]?.snapshot ?? null;
    return countByKind(collectPending(order, snapshots));
  }, [order, sessions]);
  const waiting = counts.approvals + counts.questions + counts.plans;
  // La bandeja enseña lo mismo (y pide atención si aparece algo con la ventana sin foco).
  const { approvals, questions, plans } = counts;
  useEffect(() => {
    void native.setAttention({ approvals, questions, plans }).catch(() => undefined);
  }, [native, approvals, questions, plans]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = event.ctrlKey || event.metaKey;
      if (command && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        // Donde no hay campo, el del asistente: se enfoca en cuanto está pintado.
        if (!composerRef.current) goHome();
        requestAnimationFrame(() => composerRef.current?.focus());
        return;
      }
      if (command && event.shiftKey && event.key.toLowerCase() === 'a') {
        // Abre el centro. No hay atajo para aprobar.
        event.preventDefault();
        openHumanInput();
        return;
      }
      if (command && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        if (control) newChat();
        return;
      }
      if (event.key !== 'Escape') return;
      const active = document.activeElement;
      // Primero suelta el campo; un segundo Esc cierra el centro (sin decidir
      // nada: Esc nunca deniega) o, si no, oculta la ventana.
      if (active instanceof HTMLElement && active !== document.body) {
        active.blur();
        return;
      }
      // Fuera del inicio, Esc vuelve a él; en el inicio, oculta la ventana.
      const ui = useUi.getState();
      if (sectionOf(ui.view, ui.assistantTab) !== 'chat') {
        goHome();
        return;
      }
      void native.hideWindow().catch(() => undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [native, control, newChat, openHumanInput, goHome]);

  // Entrar en una sección; pulsar la que ya se mira no mueve de su pestaña.
  const goTo = (target: Section) => {
    if (target === section) return;
    if (target === 'sessions') setView('sessions');
    else setAssistantTab(FIRST_TAB[target]);
  };
  const leaveCenter = () => setView(centerFrom);

  const back = (
    <button type="button" className="btn ghost back" onClick={() => choose(null)} aria-label="Back to sessions">
      ← Sessions
    </button>
  );

  let detail;
  if (composingNew) {
    detail = <NewChat canOpen={control} onCancel={() => setComposingNew(false)} />;
  } else if (selectedId && selected) {
    detail = (
      <ErrorBoundary
        resetKey={`${selectedId}:${selected.snapshot?.seq ?? ''}`}
        fallback={() => (
          <section className="detail" role="alert">
            {back}
            <p>This session can&apos;t be displayed. The rest of Dot keeps working.</p>
          </section>
        )}
      >
        <SessionDetail
          sessionId={selectedId}
          entry={selected}
          now={now}
          canControl={control}
          connected={connected}
          composerRef={composerRef}
          onBack={() => choose(null)}
        />
      </ErrorBoundary>
    );
  } else if (selectedId && openedAt !== undefined && now - openedAt < OPENING_TTL_MS) {
    // Dot la acaba de pedir: aparece cuando el daemon la publica. No se inventa.
    detail = (
      <section className="detail" aria-label="Session detail">
        {back}
        <p className="muted" role="status">
          Opening session…
        </p>
      </section>
    );
  } else if (selectedId && connected && listed) {
    // La sesión que se miraba ya no está: no hay a quién escribirle.
    detail = (
      <section className="detail" aria-label="Session detail" data-session="gone">
        {back}
        <h2>Session ended or unavailable</h2>
        <p className="muted">
          The daemon no longer lists this session. A session hosted by the daemon ends when it is closed or when the
          daemon stops; one hosted in a terminal comes back if its process reconnects.
        </p>
        <p className="mono small muted">{selectedId}</p>
        <div className="controls">
          <button type="button" className="btn" onClick={() => choose(null)}>
            Back to sessions
          </button>
          <button type="button" className="btn primary" disabled={!control} onClick={newChat}>
            New chat
          </button>
        </div>
      </section>
    );
  } else {
    detail = (
      <section className="detail placeholder" aria-label="Session detail">
        <p className="muted">Select a session, or start a new chat.</p>
      </section>
    );
  }

  return (
    <div className="shell" data-detail={composingNew || selectedId || view === 'assistant' ? 'open' : 'closed'}>
      <SectionNav current={section} waiting={companion ? pendingCount(companion) : 0} onSelect={goTo} />
      <div className="stage">
        <header className="top">
          <span className="top-mark">
            <Layers width={24} />
          </span>
          <h1>Stratum Dot</h1>
          <span className="top-status" role="status" aria-live="polite" data-connection={connection.kind}>
            <Dot tone={connectionTone(connection)} />
            {connectionLabel(connection)}
            {connected ? <span className="muted"> · daemon {connection.serverVersion}</span> : null}
          </span>
          <span className="top-count" aria-label={`${count} live sessions`}>
            {count} {count === 1 ? 'session' : 'sessions'}
          </span>
          <button
            type="button"
            className={`btn small waiting-badge ${waiting > 0 ? 'has' : ''}`}
            aria-pressed={view === 'human-input'}
            aria-label={`Approval Center: ${countsLabel(counts)}`}
            title="Approval Center (Ctrl+Shift+A)"
            data-waiting={waiting}
            onClick={() => (view === 'human-input' ? leaveCenter() : openHumanInput())}
          >
            Approvals <span className="count">{waiting}</span>
          </button>
        </header>

        <ConnectionBanner state={connection} hasStaleSessions={count > 0} onRetry={retry} />
        <UpdateBanner updates={updates} />

        {connection.kind === 'incompatible' ? (
          <main className="body">
            <Incompatible state={connection} onRetry={retry} />
            <AboutDot updates={updates} />
          </main>
        ) : view === 'human-input' ? (
          <main className="body">
            <HumanInput
              now={now}
              connected={connected}
              backTo={centerFrom === 'sessions' ? 'sessions' : 'chat'}
              onBack={leaveCenter}
            />
          </main>
        ) : view === 'assistant' ? (
          <Assistant
            now={now}
            canControl={control}
            connected={connected}
            composerRef={composerRef}
            onBack={() => setView('sessions')}
            onOpenSession={(id) => choose(id)}
            waiting={waiting}
            updates={updates}
          />
        ) : (
          <main className="body split">
            <Overview
              selectedId={composingNew ? null : selectedId}
              now={now}
              stale={!connected}
              connected={connected}
              canOpen={control}
              onSelect={choose}
              onNewChat={newChat}
            />
            {detail}
          </main>
        )}
      </div>
    </div>
  );
}
