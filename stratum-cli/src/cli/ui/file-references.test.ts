import { applyKey } from './components/text-input-edit.js';
import { it, expect, describe } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  referenceAtEnd,
  referenceMatches,
  withFileReferences,
  listReferenceFiles,
  completeReference,
} from './file-references.js';

describe('referencias de proyecto', () => {
  it('Retroceso retira una referencia completada y conserva el resto del borrador', () => {
    for (const ref of ['@./src/a.ts ', '@"mi archivo.ts" ']) {
      const input = { value: 'mira ' + ref + 'aquí', cursor: 5 + ref.length };
      expect(applyKey(input, '', { backspace: true }, true, true)).toEqual({
        value: 'mira aquí',
        cursor: 5,
      });
      expect(applyKey(input, '', { backspace: true })?.cursor).toBe(input.cursor - 1);
    }
  });
  it('completa solo el último token, también en /plan y tras un perfil', () => {
    expect(referenceAtEnd('@general revisa @src/fo')).toBe('src/fo');
    expect(referenceAtEnd('user@company.test')).toBeNull();
    expect(referenceAtEnd('mira @"mis arch')).toBe('"mis arch');
    expect(referenceAtEnd('mira @"mis archivos.md"')).toBeNull();
    const files = ['src/hello.ts', 'src/mi archivo.ts'];
    expect(referenceMatches(files, 'src\\hel')[0]?.name).toBe('@./src/hello.ts');
    expect(completeReference('/plan mira @arch', referenceMatches(files, 'arch')[0]!.name)).toBe(
      '/plan mira @"src/mi archivo.ts" ',
    );
  });
  it('limita el recorrido al proyecto y referencia cada ruta una vez, sin copiar contenido', async () => {
    const base = mkdtempSync(join(tmpdir(), 'stratum-ref-'));
    try {
      const cwd = join(base, 'project');
      mkdirSync(cwd);
      for (const dir of ['src', 'node_modules', '.git']) mkdirSync(join(cwd, dir));
      for (const file of [
        'src/a.ts',
        'mi ruta.md',
        '.env',
        'node_modules/x',
        '.git/x',
        '../outside',
      ])
        writeFileSync(join(cwd, file), 'privateText');
      symlinkSync(base, join(cwd, 'out'), 'junction');
      const names = await listReferenceFiles(cwd, new AbortController().signal);
      expect(names.sort()).toEqual(['mi ruta.md', 'src/a.ts']);
      const msg = 'Lee @./src/a.ts y @"mi ruta.md", además @src/a.ts.';
      const resolved = withFileReferences(msg, cwd);
      expect(resolved).toContain('["src/a.ts","mi ruta.md"]');
      expect(resolved).not.toContain('privateText');
      for (const text of [
        'hola@src/a.ts',
        '@../outside',
        '@.env',
        '@out/outside',
        '@.git/x',
        '@no-existe',
        '@scope/lib',
      ]) {
        expect(withFileReferences(text, cwd)).toBe(text);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
