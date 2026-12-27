import { DeferredMarkdown } from './markdown/DeferredMarkdown';

/** Texto de la respuesta con cursor mientras sigue llegando. */
export function StreamingText({ text, streaming }: { text: string; streaming: boolean }) {
  return (
    <div className="streaming-text" data-streaming={streaming}>
      <DeferredMarkdown text={text} streaming={streaming} visuals />
      {streaming && <span className="streaming-text__cursor" aria-hidden="true" />}
    </div>
  );
}
