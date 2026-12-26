import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import type { Attachments } from '../../hooks/useAttachments';
import type { SentAttachment } from '../../view/model';
import { DraftChips } from './files/AttachmentChips';
import type { AppMode } from '../../view/mode';
import { commandLabel, matchCommands, parseCommand, type CommandName, type SlashCommand } from './commands';

/** Trazos de los botones del composer (misma rejilla 24×24 que el sidebar). */
const PLUS = 'M12 5v14M5 12h14';
const SEND = 'M9 5l7 7-7 7';

const ComposerIcon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
    <path d={d} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** El botón «provider · modelo» del composer: abre el selector. */
export interface ComposerModel {
  /** Lo que se enseña: `provider · modelo`, o un texto si aún no se sabe. */
  label: string;
  onOpen: () => void;
  /** Con un run en marcha no se cambia (el daemon lo rechaza). */
  disabled?: boolean;
}

/** Alto máximo del textarea antes de hacer scroll (px). */
const MAX_HEIGHT = 240;

export interface InputAreaHandle {
  focus: () => void;
  /** Devuelve un texto al campo (un envío que seguro no salió), si está vacío. */
  restore: (text: string) => void;
  /** Sustituye el texto del campo (una sugerencia del estado vacío). */
  fill: (text: string) => void;
}

/**
 * Entrada del chat (D1 + adjuntos de D2 + D4): Enter envía, Shift+Enter salta
 * de línea y el textarea crece con el texto. Escribir `/` abre el menú de
 * comandos (↑↓ para elegir, Enter o Tab para completar, Escape para cerrar).
 * Mientras el asistente responde, el botón pasa a Detener (`cancel`) y, con
 * `steer`, lo que se escribe **redirige** el run en marcha (M12: `runs.steer`)
 * en vez de esperar. Los botones son iconos (`+` adjuntar, `>` enviar,
 * ■ detener) con `aria-label`.
 */
export const InputArea = forwardRef<
  InputAreaHandle,
  {
    /** Sin conexión o conversación sin abrir: no se puede enviar. */
    disabled: boolean;
    generating: boolean;
    /** Con un run en marcha, escribir lo redirige (sin adjuntos). */
    steer?: boolean;
    onSend: (text: string, attachments: SentAttachment[]) => void;
    onCancel: () => void;
    /** Un slash-command válido; sin él, no hay menú de comandos. */
    extensionCommands?: SlashCommand[];
    onCommand?: (name: CommandName, arg: string) => string | void;
    /** Sin él (tests, sidecar sin workspaces), no hay botón de adjuntar. */
    attachments?: Attachments;
    placeholder?: string;
    /** Sin él, no hay botón de modelo. */
    model?: ComposerModel;
    /** De qué modo son los slash-commands que se ofrecen. */
    mode?: AppMode;
  }
>(function InputArea(
  {
    disabled,
    generating,
    steer = false,
    onSend,
    onCancel,
    onCommand,
    extensionCommands,
    attachments,
    placeholder = 'Escribe un mensaje…',
    model,
    mode = 'chat',
  },
  ref,
) {
  const [text, setText] = useState('');
  const [selected, setSelected] = useState(0);
  const [menuClosed, setMenuClosed] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => textareaRef.current?.focus(),
      restore: (previous) => setText((current) => (current.trim() ? current : previous)),
      fill: setText,
    }),
    [],
  );

  // Autoexpansión: el alto sigue al contenido hasta MAX_HEIGHT.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // `scrollHeight` no incluye el borde, y con `border-box` sí cuenta en la altura.
    const border = el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(el.scrollHeight + border, MAX_HEIGHT)}px`;
  }, [text]);

  const matches = onCommand && !menuClosed ? matchCommands(text, mode, extensionCommands) : null;
  const menu = matches && matches.length > 0 ? matches : null;
  useEffect(() => setSelected(0), [menu?.length]);

  const steering = generating && steer;
  // Redirigir lleva solo texto: los adjuntos esperan al siguiente mensaje.
  const ready = steering ? [] : (attachments?.items.filter((a) => a.status === 'ready' && a.path) ?? []);
  const hasContent = text.trim().length > 0 || ready.length > 0;
  const isCommand = onCommand !== undefined && parseCommand(text, mode, extensionCommands) !== null;
  const canSend =
    !disabled &&
    (isCommand || ((!generating || steering) && !attachments?.busy && hasContent));

  const runCommand = (name: CommandName, arg: string) => {
    // Un comando que no puede ejecutarse deja lo escrito en el campo.
    const error = onCommand?.(name, arg);
    if (typeof error === 'string') {
      setCommandError(error);
      return;
    }
    setText('');
    setCommandError(null);
  };

  const submit = () => {
    if (!canSend) return;
    const parsed = onCommand ? parseCommand(text, mode, extensionCommands) : null;
    if (parsed) {
      if (!parsed.ok) {
        setCommandError(parsed.error);
        return;
      }
      runCommand(parsed.name, parsed.arg);
      return;
    }
    onSend(
      text,
      ready.map((a) => ({ path: a.path!, name: a.name, size: a.size, ...(a.pasted ? { pasted: true } : {}) })),
    );
    setText('');
    if (!steering) attachments?.clear();
  };

  const choose = (cmd: SlashCommand) => {
    if (cmd.args) {
      setText(`/${commandLabel(cmd)} `);
      setMenuClosed(true);
      textareaRef.current?.focus();
    } else {
      runCommand(cmd.name, '');
    }
  };

  // Ctrl+V con una imagen en el portapapeles: se guarda y queda como adjunto.
  // El texto pegado normal no se toca.
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!attachments) return;
    const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (!file) return;
    e.preventDefault();
    attachments.paste(file);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (menu) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        setSelected((i) => (i + delta + menu.length) % menu.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        const cmd = menu[Math.min(selected, menu.length - 1)]!;
        // Enter sobre un comando ya escrito entero lo ejecuta tal cual (`/model`
        // sin argumento abre el selector); Tab siempre completa. Uno que exige
        // argumento (`/imagen`) pasa por `parseCommand`, que avisa.
        const whole = text.trim().toLowerCase() === `/${commandLabel(cmd).toLowerCase()}`;
        if (e.key === 'Enter' && whole && cmd.argRequired) {
          const parsed = parseCommand(text, mode, extensionCommands);
          if (parsed && !parsed.ok) setCommandError(parsed.error);
        } else if (e.key === 'Enter' && whole) runCommand(cmd.name, '');
        else choose(cmd);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenuClosed(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape' && generating) {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  return (
    <form
      className="input-area"
      data-dragging={attachments?.dragging || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {attachments?.dragging && !disabled && (
        <div className="input-area__drop" aria-hidden="true">
          Suelta los ficheros para adjuntarlos
        </div>
      )}
      {menu && (
        <ul className="slash-menu" role="listbox" aria-label="Comandos">
          {menu.map((cmd, i) => (
            <li
              key={cmd.name}
              role="option"
              aria-selected={i === selected}
              className="slash-menu__item"
              onMouseDown={(e) => {
                e.preventDefault();
                choose(cmd);
              }}
              onMouseEnter={() => setSelected(i)}
            >
              <span className="slash-menu__name">
                /{commandLabel(cmd)}
                {cmd.args && <span className="slash-menu__args"> {cmd.args}</span>}
              </span>
              <span className="slash-menu__description">{cmd.description}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="input-area__box">
        {attachments && <DraftChips items={attachments.items} onRemove={attachments.remove} />}
        {attachments?.error && (
          <p className="notice" data-tone="error" role="alert">
            {attachments.error}
          </p>
        )}
        {commandError && (
          <p className="notice" data-tone="warning" role="alert">
            {commandError}
          </p>
        )}
        <div className="input-area__row">
          {attachments && (
            <button
              type="button"
              className="composer-button"
              onClick={attachments.pick}
              disabled={disabled}
              aria-label="Adjuntar ficheros"
              title="Adjuntar ficheros"
            >
              <ComposerIcon d={PLUS} />
            </button>
          )}
          <textarea
            ref={textareaRef}
            id="chat-input"
            className="input-area__text"
            aria-label="Mensaje para el asistente"
            rows={1}
            value={text}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(e) => {
              setText(e.target.value);
              setMenuClosed(false);
              setCommandError(null);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          {model && (
            <button
              type="button"
              className="composer-model"
              onClick={model.onOpen}
              disabled={model.disabled}
              aria-label={`Modelo: ${model.label}. Cambiar`}
              title={model.disabled ? 'Se cambia cuando acabe la respuesta' : 'Elegir provider y modelo'}
            >
              <span className="composer-model__label">{model.label}</span>
              <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" focusable="false">
                <path
                  d="M7 10l5 5 5-5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {generating && !isCommand && !(steering && hasContent) ? (
            <button
              type="button"
              className="composer-button composer-button--stop"
              onClick={onCancel}
              aria-label="Detener"
              title="Detener (Esc)"
            >
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false">
                <rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor" />
              </svg>
            </button>
          ) : (
            <button
              type="submit"
              className="composer-button composer-button--send"
              disabled={!canSend}
              aria-label={steering ? 'Redirigir' : 'Enviar'}
              title={steering ? 'Redirigir el trabajo en marcha (Enter)' : 'Enviar (Enter)'}
            >
              <ComposerIcon d={SEND} />
            </button>
          )}
        </div>
      </div>
    </form>
  );
});
