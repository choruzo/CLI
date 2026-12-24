/** Lo que se puede comprobar sin abrir nada: `node --test scripts/pilot/pilot.test.mjs`. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fingerprint } from './build.mjs';
import { describeRequest, parseReply, replySteps, startModel } from './model.mjs';
import { stateFile } from './state.mjs';
import { parseChord, pickDriver } from './surfaces.mjs';
import { cellsToHtml, cssColor } from './term-image.mjs';

describe('huella de lo compilado', () => {
  let repo;
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  const put = (name, content) => writeFileSync(join(repo, name), content);
  before(() => {
    repo = mkdtempSync(join(tmpdir(), 'pilot-test-'));
    git('init', '-q');
    mkdirSync(join(repo, 'src'));
    put('src/a.ts', 'uno\n');
    put('src/a.test.ts', 'prueba\n');
    put('otro.txt', 'fuera\n');
    git('add', '-A');
    git('commit', '-qm', 'x');
  });
  after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const print = () => fingerprint(['src'], repo);

  it('cambia con el contenido, esté o no en un commit, y el commit no la cambia', () => {
    const clean = print();
    put('src/a.ts', 'dos\n');
    const edited = print();
    assert.notEqual(edited, clean);
    git('add', '-A');
    assert.equal(print(), edited);
    git('commit', '-qm', 'y');
    assert.equal(print(), edited);
    put('src/a.ts', 'uno\n');
    assert.equal(print(), clean);
    git('checkout', '-q', '--', 'src/a.ts');
  });

  it('ve ficheros nuevos y borrados', () => {
    const base = print();
    put('src/ñ b.ts', 'nuevo\n');
    assert.notEqual(print(), base);
    rmSync(join(repo, 'src/ñ b.ts'));
    assert.equal(print(), base);
    rmSync(join(repo, 'src/a.ts'));
    assert.notEqual(print(), base);
    git('checkout', '-q', '--', 'src/a.ts');
  });

  it('no mira los tests ni lo que no es fuente', () => {
    const base = print();
    put('src/a.test.ts', 'otra prueba\n');
    put('otro.txt', 'cambiado\n');
    assert.equal(print(), base);
  });
});

describe('modelo', () => {
  it('convierte respuestas y rechaza las que no entiende', () => {
    assert.equal(replySteps('hola que tal').length, 3);
    assert.equal(replySteps({ tool: 'exec', args: { command: 'dir' } })[0].delta.tool_calls[0].function.arguments, '{"command":"dir"}');
    assert.deepEqual(replySteps({ error: 500, message: 'x' }), { status: 500, message: 'x' });
    assert.throws(() => replySteps({ texto: 'x' }), /texto/);
    assert.throws(() => replySteps({}), /no dice nada/);
    assert.throws(() => replySteps(['x']), /texto o un objeto/);
    assert.equal(parseReply('hola'), 'hola');
    assert.deepEqual(parseReply('{"text":"x"}'), { text: 'x' });
  });

  it('la cola la gasta el agente, no una llamada auxiliar; vacía, contesta el guion', async () => {
    const model = await startModel(() => replySteps('guion'));
    const ask = async (body) => {
      const res = await fetch(`${model.baseUrl}/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }], ...body }),
      });
      return [...(await res.text()).matchAll(/"content":"([^"]*)"/g)].map((m) => m[1]).join('');
    };
    try {
      assert.throws(() => model.enqueue(['vale', { nada: 1 }]));
      assert.equal(model.queued(), 0, 'o entran todas o ninguna');
      model.enqueue(['encolada']);
      const tools = [{ type: 'function', function: { name: 'exec' } }];
      assert.equal(await ask({}), 'guion');
      assert.equal(await ask({ tools }), 'encolada');
      assert.equal(await ask({ tools }), 'guion');
    } finally {
      await model.close();
    }
  });

  it('describe una petición', () => {
    const out = describeRequest(
      {
        model: 'm',
        tools: [{ function: { name: 'exec' } }],
        messages: [
          { role: 'system', content: 'x'.repeat(50) },
          { role: 'assistant', content: null, tool_calls: [{ function: { name: 'exec', arguments: '{}' } }] },
        ],
      },
      3,
      10,
    );
    assert.match(out, /petición 3 · m · tools: exec/);
    assert.match(out, /system: x{10}… \(\+40\)/);
    assert.match(out, /assistant: → exec\(\{\}/);
  });
});

describe('manejo', () => {
  it('teclas con modificadores', () => {
    assert.deepEqual(parseChord('ctrl+a'), ['\uE009', 'a']);
    assert.deepEqual(parseChord('Enter'), ['\uE007']);
    assert.deepEqual(parseChord('A'), ['A']);
    assert.deepEqual(parseChord('+'), ['+']);
    assert.throws(() => parseChord('hyper+a'), /desconocida/);
    assert.throws(() => parseChord('nada'), /desconocida/);
  });

  it('elige el driver de la versión, o el más nuevo que no la pase', () => {
    assert.equal(pickDriver([154, 158, 157], 157), 157);
    assert.equal(pickDriver([154, 158], 159), 158);
    assert.equal(pickDriver([158], 157), 158);
    assert.equal(pickDriver([], 157), null);
  });

  it('un nombre de laboratorio no sale del directorio temporal', () => {
    assert.throws(() => stateFile('../x'));
    assert.match(stateFile('default'), /stratum-pilot\.default\.json$/);
  });

  it('pinta las celdas con su color y sin inyectar HTML', () => {
    assert.equal(cssColor('default', '#abc'), '#abc');
    assert.equal(cssColor(196), 'rgb(255,0,0)');
    assert.equal(cssColor(232), 'rgb(8,8,8)');
    const html = cellsToHtml([[{ char: '<', width: 1, fg: '#112233', bg: 'default', inverse: true }]]);
    assert.match(html, /color:#0c0c0c;background:#112233/);
    assert.match(html, /&lt;<\/i>/);
  });
});
