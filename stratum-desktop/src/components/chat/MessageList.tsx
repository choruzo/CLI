import { memo } from 'react';
import type { ChatMessage } from '../../view/model';
import { AgentMessage } from './AgentMessage';
import { UserMessage } from './UserMessage';
import { userMessageAnchor } from '../layout/OutlinePanel';

// Las fotos reconstruyen los objetos de turno. Solo se comparan por contenido
// los mensajes cerrados de texto puro, sin herramientas ni ficheros.
const UserRow = memo(UserMessage);
const AgentRow = memo(AgentMessage, (a, b) => {
  const x = a.turn;
  const y = b.turn;
  return (
    a.cwd === b.cwd && a.filesExpiredAt === b.filesExpiredAt &&
    a.onRetry === b.onRetry && a.canRetry === b.canRetry &&
    x.status === 'done' && y.status === 'done' && x.turnId === y.turnId &&
    !x.files && !y.files && x.stopReason === y.stopReason &&
    x.parts.length === y.parts.length &&
    x.parts.every((part, i) => {
      const next = y.parts[i];
      return part.kind === 'text' && next?.kind === 'text' && part.text === next.text;
    })
  );
});

export const MessageList = memo(function MessageList({
  messages,
  onRetry,
  cwd,
  filesExpiredAt,
  canRetry = false,
}: {
  messages: ChatMessage[];
  onRetry?: (turnId: string) => void;
  cwd?: string;
  filesExpiredAt?: string | null;
  /** No hay ningún turno en marcha: las respuestas se pueden reintentar. */
  canRetry?: boolean;
}) {
  return (
    <div className="message-list">
      {messages.map((m) =>
        m.role === 'user' ? (
          <UserRow
            key={`u-${m.turnId}`}
            id={userMessageAnchor(m.turnId)}
            turnId={m.turnId}
            text={m.text}
            attachments={m.attachments}
          />
        ) : (
          <AgentRow
            key={`a-${m.turnId}`}
            turn={m}
            cwd={cwd}
            filesExpiredAt={filesExpiredAt}
            onRetry={onRetry ? () => onRetry(m.turnId) : undefined}
            canRetry={canRetry}
          />
        ),
      )}
    </div>
  );
});
