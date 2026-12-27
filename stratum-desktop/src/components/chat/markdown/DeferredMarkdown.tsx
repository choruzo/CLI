import { lazy, Suspense, type ComponentProps } from 'react';

const Renderer = lazy(async () => ({
  default: (await import('./MarkdownRenderer')).MarkdownRenderer,
}));

/** Mientras se carga el módulo, el texto sigue siendo legible y React lo escapa. */
export function DeferredMarkdown(props: ComponentProps<typeof Renderer>) {
  return (
    <Suspense fallback={<div className="markdown" style={{ whiteSpace: 'pre-wrap' }}>{props.text}</div>}>
      <Renderer {...props} />
    </Suspense>
  );
}
