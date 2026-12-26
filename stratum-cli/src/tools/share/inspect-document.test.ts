import { describe, expect, it, vi } from 'vitest';
import { StratumConfigSchema } from '../../config/schema.js';
import { callEffects } from '../environments.js';
import { containerBackend } from '../exec/backends/container.js';
import { createInspectDocumentTool } from './inspect-document.js';

vi.mock('../exec/backends/container.js', () => ({ containerBackend: { run: vi.fn() } }));
const run = vi.mocked(containerBackend.run);
const box = { kind: 'container', name: 'scan' } as const;
const tool = createInspectDocumentTool(box);
const ctx = {
  cwd: '.',
  config: StratumConfigSchema.parse({ box: { enabled: true, name: 'scan' } }),
  signal: new AbortController().signal,
};
const path = '/exchange/doc.pdf';
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const output = {
  status: 'exited' as const,
  exitCode: 0,
  stderr: '',
  stdout: JSON.stringify({ text: 'Page 2/2. OCR', png }),
};

describe('inspect_document', () => {
  it('solo lee dentro de la caja configurada', () => {
    expect(callEffects(tool.name, { path }, ctx.config)).toEqual({
      known: true,
      mutating: false,
      targets: [{ target: 'container:scan', mutating: false }],
    });
    for (const bad of [
      '../doc.pdf',
      '/exchange/../doc.pdf',
      '/exchange/a;id.pdf',
      '/exchange/a.docx',
      "/exchange/a'.jpg",
    ]) {
      expect(tool.schema.safeParse({ path: bad }).success).toBe(false);
    }
    for (const page of [0, 1.5, 10001])
      expect(tool.schema.safeParse({ path, page }).success).toBe(false);
    expect(tool.schema.safeParse({ path: '/exchange/A-1.jpeg' }).success).toBe(true);
  });

  it('sin visión pide OCR y nunca pasa el PNG al contexto', async () => {
    run.mockResolvedValueOnce(output);
    const result = await tool.execute({ path, page: 2 }, ctx);
    expect(run).toHaveBeenCalledWith(
      box,
      expect.objectContaining({
        command: "/usr/local/bin/stratum-read '/exchange/doc.pdf' --inspect 2",
        signal: ctx.signal,
      }),
      ctx,
    );
    expect(result).toEqual({ ok: true, output: expect.stringContaining('OCR only') });
  });

  it('con visión separa imagen y texto y no acepta salidas incompletas', async () => {
    const visual = { ...ctx, vision: { coordinates: 'pixels' as const } };
    run.mockResolvedValueOnce(output);
    expect(await tool.execute({ path }, visual)).toMatchObject({
      ok: true,
      output: 'Page 2/2. OCR',
      image: { mime: 'image/png', data: png },
    });
    expect(run).toHaveBeenLastCalledWith(
      box,
      expect.objectContaining({ command: expect.stringContaining('--vision 1') }),
      visual,
    );
    for (const invalid of [
      { stdout: '{}' },
      { stdout: '{"text":"x","png":"AAAA"}' },
      { status: 'truncated' as const },
      { exitCode: 1 },
    ]) {
      run.mockResolvedValueOnce({ ...output, ...invalid });
      expect(await tool.execute({ path }, visual)).toMatchObject({ ok: false, recoverable: true });
    }
  });
});
