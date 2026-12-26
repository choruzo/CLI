import { useEffect, useRef, useState } from 'react';
import { exchange, failure, type Catalog, type CommandState, type useExtensions } from '../../client/extensions';
import type { ExtensionContent, ExtensionDialog } from '../../protocol';
import type { NativeBridge } from '../../ipc/native';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import './extensions.css';

export function PluginContent({ content }: { content: ExtensionContent }) {
  switch (content.type) {
    case 'progress':
      return (
        <div className="extension-progress">
          <span>{content.label ?? 'Progreso'}</span>
          <strong>{Math.round(content.value * 100)}%</strong>
          <progress value={content.value} max={1} aria-label={content.label || 'Progreso'} />
        </div>
      );
    case 'table':
      return (
        <div className="extension-data" role="region" aria-label="Tabla del plugin" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {content.columns.map((title, i) => (
                  <th key={i} scope="col">
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {content.rows.map((row, i) => (
                <tr key={i}>
                  {content.columns.map((_, j) => (
                    <td key={j}>{row[j]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {!content.rows.length && <p>Sin filas.</p>}
        </div>
      );
    case 'text':
      return (
        <div className="extension-data extension-text" tabIndex={0}>
          {content.text || 'Sin datos.'}
        </div>
      );
    case 'log':
    case 'diff':
      return (
        <pre
          className="extension-data extension-lines"
          tabIndex={0}
          aria-label={content.type === 'diff' ? 'Diferencias' : 'Registro'}
        >
          {content.lines.map((line, i) => (
            <span key={i} data-sign={content.type === 'diff' ? line.charAt(0) : undefined}>
              {line}
              {'\n'}
            </span>
          ))}
        </pre>
      );
  }
}

type Panel = Catalog['panels'][number];
function PanelBody({ native, session, panel }: { native: NativeBridge; session: string; panel: Panel }) {
  const [content, update] = useState<ExtensionContent>();
  const [error, warn] = useState('');
  const [round, refresh] = useState(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const view = await exchange(native, session, { kind: 'panel', id: panel.id });
        if (stopped) return;
        if (view.kind !== 'panel' || view.id !== panel.id) throw new Error('El panel ha cambiado.');
        update(view.content);
        warn('');
        timer = setTimeout(() => void read(), panel.refreshInterval);
      } catch (e) {
        if (!stopped) warn(failure(e));
      }
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [native, session, panel.id, panel.refreshInterval, round]);
  if (error)
    return (
      <div role="alert">
        {error}{' '}
        <button
          type="button"
          className="button button--small"
          onClick={() => {
            warn('');
            refresh((n) => n + 1);
          }}
        >
          Reintentar
        </button>
      </div>
    );
  return content ? (
    <PluginContent content={content} />
  ) : (
    <p className="side-panel__empty" role="status">
      Cargando panel…
    </p>
  );
}

type Extensions = ReturnType<typeof useExtensions>;
export function ExtensionsPanel({
  native,
  extensions,
  reason,
  locked,
  pinned,
  toggle,
}: {
  native: NativeBridge;
  extensions: Extensions;
  reason: string | null;
  locked: string | null;
  pinned: string[];
  toggle: (id: string) => void;
}) {
  const { catalog, session, error, refresh, start } = extensions;
  const [args, setArgs] = useState<Record<string, string>>({});
  return (
    <section className="side-panel" aria-label="Paneles y comandos de plugins">
      <div className="side-panel__header">
        <h2 className="side-panel__title">Extensiones</h2>
        <button
          type="button"
          className="button button--small"
          disabled={!session || (!catalog && !error)}
          onClick={refresh}
        >
          Actualizar
        </button>
      </div>
      <div className="side-panel__body extension-list">
        {reason || error ? (
          <p role="status" className="side-panel__empty">
            {reason || error}
          </p>
        ) : !catalog || !session ? (
          <p role="status">Consultando plugins…</p>
        ) : !catalog.commands.length && !catalog.panels.length ? (
          <p className="side-panel__empty">
            Los plugins de esta sesión no ofrecen paneles ni comandos. Puedes instalarlos desde la CLI y abrir otra
            sesión de código.
          </p>
        ) : (
          <>
            {!!catalog.panels.length && (
              <section aria-label="Paneles disponibles">
                <h3 className="conv-group__title">Paneles · {catalog.panels.length}</h3>
                {catalog.panels.map((panel) => {
                  const visible = pinned.includes(panel.id);
                  return (
                    <div key={panel.id} className="extension-block">
                      <button
                        className="extension-toggle"
                        type="button"
                        aria-label={panel.title + ' · ' + panel.plugin}
                        aria-expanded={visible}
                        onClick={() => toggle(panel.id)}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M5 3l5 5-5 5" stroke="currentColor" fill="none" strokeWidth="1.7" />
                        </svg>
                        <span>{panel.title}</span>
                        <small>{panel.plugin}</small>
                      </button>
                      {visible && <PanelBody native={native} session={session} panel={panel} />}
                    </div>
                  );
                })}
              </section>
            )}
            {!!catalog.commands.length && (
              <section aria-label="Comandos disponibles">
                <h3 className="conv-group__title">Comandos · {catalog.commands.length}</h3>
                {locked && <p className="side-panel__empty">{locked}</p>}
                {catalog.commands.map((cmd) => (
                  <form
                    key={cmd.name}
                    className="extension-block extension-command"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!locked) start(cmd.name, args[cmd.name] ?? '');
                    }}
                  >
                    <strong>
                      <code>{cmd.name}</code>
                      <small>{cmd.plugin}</small>
                    </strong>
                    <p>{cmd.description}</p>
                    <div>
                      <input
                        className="side-panel__search"
                        aria-label={'Argumentos de ' + cmd.name}
                        placeholder="Argumentos opcionales"
                        maxLength={8000}
                        value={args[cmd.name] ?? ''}
                        onChange={(e) => setArgs({ ...args, [cmd.name]: e.target.value })}
                      />
                      <button
                        className="button button--small"
                        disabled={!!locked || !!extensions.state}
                        type="submit"
                        aria-label={'Ejecutar ' + cmd.name}
                      >
                        Ejecutar
                      </button>
                    </div>
                  </form>
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </section>
  );
}

type Respond = (values: string[]) => void;
function Fields({ d, answer, disabled }: { d: ExtensionDialog; answer: Respond; disabled: boolean }) {
  const [values, set] = useState<string[]>(() => (d.kind === 'form' ? d.fields.map((f) => f.value) : []));
  const [search, filter] = useState('');
  const submit = (label: string) => (
    <button type="submit" className="button button--primary" disabled={disabled}>
      {label}
    </button>
  );
  if (d.kind === 'confirm')
    return (
      <div className="extension-actions">
        <button type="button" className="button" onClick={() => answer(['no'])} disabled={disabled}>
          No
        </button>
        <button type="button" className="button button--primary" onClick={() => answer(['yes'])} disabled={disabled}>
          Sí
        </button>
      </div>
    );
  if (d.kind === 'show')
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          answer([]);
        }}
      >
        <PluginContent content={d.content} />
        <div className="extension-actions">{submit('Continuar')}</div>
      </form>
    );
  if (d.kind === 'form')
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          answer(values);
        }}
      >
        {d.fields.map((field, i) => (
          <label className="extension-field" key={i}>
            <span>
              {field.label}
              {field.required ? ' *' : ''}
            </span>
            <input
              className="side-panel__search"
              required={field.required}
              maxLength={4000}
              disabled={disabled}
              aria-invalid={!!field.error}
              aria-describedby={field.error ? 'issue-' + i : undefined}
              value={values[i] ?? ''}
              onChange={(e) => set(values.map((v, j) => (j === i ? e.target.value : v)))}
            />
            {field.error && (
              <span role="alert" id={'issue-' + i}>
                {field.error}
              </span>
            )}
          </label>
        ))}
        <div className="extension-actions">{submit('Continuar')}</div>
      </form>
    );
  const options = d.options.filter((v) => v.toLowerCase().includes(search.toLowerCase()));
  const multi = d.kind === 'multiSelect';
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (multi) answer(values);
        else if (options.length) answer([options[0]!]);
      }}
    >
      <input
        type="search"
        className="side-panel__search"
        placeholder="Filtrar opciones…"
        aria-label="Filtrar opciones"
        disabled={disabled}
        value={search}
        onChange={(e) => filter(e.target.value)}
      />
      <div className="extension-options">
        {!options.length && <p>Sin coincidencias.</p>}
        {options.map((option, i) =>
          multi ? (
            <label key={i}>
              <input
                type="checkbox"
                checked={values.includes(option)}
                disabled={disabled}
                onChange={(e) => set(e.target.checked ? [...values, option] : values.filter((v) => v !== option))}
              />
              {option}
            </label>
          ) : (
            <button key={i} type="button" disabled={disabled} onClick={() => answer([option])}>
              {option}
            </button>
          ),
        )}
      </div>
      {multi && <div className="extension-actions">{submit('Continuar · ' + values.length)}</div>}
    </form>
  );
}

export function ExtensionDialogView({
  state,
  answer,
  cancel,
  send,
  locked,
}: {
  state: CommandState;
  answer: Respond;
  cancel: () => void;
  send: (text: string) => void;
  locked: string | null;
}) {
  const root = useRef<HTMLElement>(null);
  useFocusTrap(root);
  const status = state.status;
  const step = status?.kind === 'dialog' ? status.step : 0;
  const done = status?.kind === 'done' || !!state.error;
  useEffect(() => {
    const target = root.current;
    if (target && !target.contains(document.activeElement)) target.focus();
    // Un segundo Enter al terminar el formulario nunca debe enviar una propuesta al agente.
    if (done) target?.querySelector<HTMLElement>('header button')?.focus();
    else if (step)
      (
        target?.querySelector<HTMLElement>('input[aria-invalid="true"]:not(:disabled)') ??
        target?.querySelector<HTMLElement>('input:not(:disabled), .extension-actions button:not(:disabled)') ??
        target
      )?.focus();
  }, [step, done, state.submitting]);
  return (
    <div className="settings-layer extension-layer">
      <div className="settings-layer__scrim" aria-hidden="true" />
      <section
        className="extension-dialog"
        ref={root}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugin-heading"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancel();
          } else if (e.ctrlKey || e.metaKey) e.stopPropagation();
        }}
      >
        <header>
          <span>Plugin · {state.plugin}</span>
          <button className="button button--small" type="button" onClick={cancel}>
            {done ? 'Cerrar' : 'Cancelar'} · Esc
          </button>
        </header>
        <h2 id="plugin-heading">{status?.kind === 'dialog' ? status.dialog.title : state.name}</h2>
        {state.error ? (
          <p role="alert">{state.error}</p>
        ) : status?.kind === 'dialog' ? (
          <Fields key={step} d={status.dialog} answer={answer} disabled={!!state.submitting} />
        ) : status?.kind === 'done' ? (
          <>
            {status.text && <PluginContent content={{ type: 'text', text: status.text }} />}
            {status.prompt && (
              <>
                <p>El plugin propone enviar este mensaje al agente.</p>
                <PluginContent content={{ type: 'text', text: status.prompt }} />
                <div className="extension-actions">
                  <button
                    disabled={!!locked}
                    title={locked ?? undefined}
                    type="button"
                    className="button button--primary"
                    onClick={() => send(status.prompt!)}
                  >
                    Enviar al agente
                  </button>
                </div>
              </>
            )}
          </>
        ) : (
          <div role="status">
            {status?.progress ? (
              <PluginContent content={{ type: 'progress', ...status.progress }} />
            ) : (
              'Ejecutando comando…'
            )}
          </div>
        )}
      </section>
    </div>
  );
}
