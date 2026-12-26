import { z } from 'zod';
import type { ToolDefinition, ToolResult } from '../../agent/types.js';
import { isHandedOver } from '../exec/backend.js';
import { containerBackend } from '../exec/backends/container.js';
import type { ExecutionTarget } from '../exec/target.js';
import { pngImage } from '../screen/geometry.js';

export const INSPECT_DOCUMENT_TOOL = 'inspect_document';
const schema = z.object({
  path: z.string().regex(/^\/exchange\/[A-Za-z0-9_-]{1,120}\.(pdf|jpg|jpeg|png)$/),
  page: z
    .number()
    .int()
    .min(1)
    .max(10000)
    .optional()
    .describe('PDF page, starting at 1. Images have one page.'),
});
const response = z.object({
  text: z.string().min(1).max(17000),
  png: z
    .string()
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .optional(),
});

function failure(error: string): ToolResult {
  return { ok: false, error, recoverable: true };
}

/** M26.3. La caja rasteriza una sola página. Los píxeles siguen el canal efímero de visión. */
export function createInspectDocumentTool(
  box: ExecutionTarget & { kind: 'container' },
): ToolDefinition {
  return {
    name: INSPECT_DOCUMENT_TOOL,
    description:
      'Inspect one PDF page or PNG/JPEG in /exchange. Returns local Spanish/English OCR with uncertain words marked, plus a page image only with vision. Use for scans, charts and complex tables.',
    schema,
    destructive: false,
    serialized: true,
    timeout: 45000,
    async execute(params, ctx) {
      const parsed = schema.safeParse(params);
      if (!parsed.success)
        return failure('Expected a PDF, PNG or JPEG in /exchange and a valid page.');
      const { path, page = 1 } = parsed.data;
      try {
        const run = await containerBackend.run(
          box,
          {
            command: `/usr/local/bin/stratum-read '${path}' ${ctx.vision ? '--vision' : '--inspect'} ${page}`,
            timeoutMs: 40000,
            maxBytes: 12 * 1024 * 1024,
            signal: ctx.signal,
          },
          ctx,
        );
        if (isHandedOver(run)) return failure('The page could not be inspected.');
        if (run.status === 'cancelled')
          return { ok: false, error: 'Cancelled.', recoverable: false };
        if (run.status === 'timeout') return failure('Page inspection timed out.');
        if (run.status !== 'exited' || run.exitCode !== 0)
          return failure(
            'Cannot inspect this page. Check page number, file format, size and box version (v20+).',
          );
        const result = response.parse(JSON.parse(run.stdout));
        if (!ctx.vision)
          return { ok: true, output: 'OCR only. No visual verification.\n' + result.text };
        if (!result.png) return failure('Missing page image.');
        const image = pngImage(result.png);
        if (image.width > 1600 || image.height > 1600)
          return failure('Page image exceeds the limit.');
        return { ok: true, output: result.text, image };
      } catch {
        return failure('Could not read the page from the assistant box.');
      }
    },
  };
}
