/**
 * Cierre de M14 — conversación nueva del `companion` (`docs/protocol.md` §22.1),
 * sobre un daemon real con clientes reales:
 *
 *  - `sessions.open { agent: 'companion', fresh: true }` archiva la conversación
 *    actual (en disco, no se borra ni se recupera al arrancar) y abre otra **sin
 *    esperar al modelo**, con sus últimos mensajes;
 *  - la nueva la compacta en segundo plano: lo heredado llega al modelo y a
 *    `sessions.memory`, y siembra el resumen;
 *  - un turno, un fallo o un reinicio no pierden lo que quedaba por heredar;
 *  - con un run en curso, `BUSY`; `fresh` sin `companion`, `INVALID_PARAMS`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { StratumClient } from '../client/client.js';
import { ProtocolError } from '../ipc/codec.js';
import type { ProtocolInheritedMemory } from '../protocol/index.js';
import { makeTextRound } from '../providers/mock.js';
import {
  idleAgain,
  startTestDaemon,
  watch,
  type Round,
  type TestDaemon,
} from './daemon.fixtures.js';

const daemons: TestDaemon[] = [];
const bases: string[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop().catch(() => undefined);
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});

function newBase(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stratumd-fresh-')));
  bases.push(base);
  return base;
}

const sessionsDir = (base: string): string => join(base, 'daemon', 'sessions');

async function daemonAt(
  base: string,
  options: Parameters<typeof startTestDaemon>[0] = {},
): Promise<TestDaemon> {
  const t = await startTestDaemon({
    base,
    sessionsDir: sessionsDir(base),
    carryOver: { idleMs: 20, retryMs: [20, 20] },
    ...options,
  });
  daemons.push(t);
  return t;
}

function companionProject(t: TestDaemon, rounds: Round[]): string {
  return t.project(join('companion', 'workspace'), rounds, { box: { enabled: true } });
}

const failure = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'OK',
    (err: unknown) => (err instanceof ProtocolError ? err.code : `threw ${String(err)}`),
  );

const inheritedOf = async (
  c: StratumClient,
  sessionId: string,
): Promise<ProtocolInheritedMemory | null> =>
  (await c.request('sessions.memory', { sessionId })).memory.inherited ?? null;

/** Lo heredado, cuando ya no queda nada por compactar. */
async function carried(c: StratumClient, sessionId: string): Promise<ProtocolInheritedMemory> {
  return vi.waitFor(
    async () => {
      const inherited = await inheritedOf(c, sessionId);
      expect(inherited?.pending).toBeUndefined();
      return inherited!;
    },
    { timeout: 8_000, interval: 20 },
  );
}

async function say(c: StratumClient, sessionId: string, input: string): Promise<void> {
  const w = watch(c, sessionId);
  await w.untilSnapshot();
  await c.request('runs.start', { sessionId, input });
  await w.until(idleAgain);
}

/** El extractor apunta un hecho con la primera entrada que vea; el resumen, fijo. */
function rememberingModel(t: TestDaemon, cwd: string, fact: string, summary: string): void {
  t.provider(cwd).memory = {
    extractor: (prompt) => {
      const id = /\[(e\d+) /.exec(prompt.slice(prompt.indexOf('<conversation>')))?.[1];
      return JSON.stringify({
        items: [{ kind: 'fact', key: 'pet-name', text: fact, sources: [id] }],
      });
    },
    summarizer: () => summary,
  };
}

describe('cierre de M14 — conversación nueva del companion', () => {
  it('compacta y archiva la actual; la nueva hereda su memoria, también tras un reinicio', async () => {
    const base = newBase();
    const t = await daemonAt(base);
    const cwd = companionProject(t, [
      makeTextRound('Apuntado: Toby.'),
      makeTextRound('Hola de nuevo.'),
    ]);
    const dot = await t.connect(['operator'], 'stratum-dot', { kind: 'dot' });
    const { session: old } = await dot.request('sessions.open', { agent: 'companion' });
    rememberingModel(t, cwd, 'The user dog is called Toby.', 'The user told the agent about Toby.');
    const live = watch(dot, old.id);
    await live.untilSnapshot();
    await dot.request('runs.start', { sessionId: old.id, input: 'mi perro se llama Toby' });
    await live.until(idleAgain);

    const opened = await dot.request('sessions.open', { agent: 'companion', fresh: true });
    expect(opened.session.id).not.toBe(old.id);
    expect(opened.session).toMatchObject({ agent: 'companion', cwd });
    expect(opened.archived).toEqual({ sessionId: old.id, memoryCarried: true });

    // La anterior: fuera de la lista y archivada en disco, con su conversación.
    const listed = (await dot.request('sessions.list', {})).sessions;
    expect(listed.filter((s) => s.agent === 'companion').map((s) => s.id)).toEqual([
      opened.session.id,
    ]);
    expect(existsSync(join(sessionsDir(base), old.id))).toBe(false);
    expect(existsSync(join(sessionsDir(base), 'archived', old.id, 'conversation.jsonl'))).toBe(
      true,
    );

    // Abrir sin `fresh` devuelve la nueva.
    const again = await dot.request('sessions.open', { agent: 'companion' });
    expect(again.session.id).toBe(opened.session.id);

    // Lo heredado, con procedencia, en `sessions.memory`; la memoria propia, vacía.
    await carried(dot, opened.session.id);
    const { memory } = await dot.request('sessions.memory', { sessionId: opened.session.id });
    expect(memory.items).toEqual([]);
    expect(memory.inherited).toMatchObject({
      fromSessionId: old.id,
      summary: 'The user told the agent about Toby.',
      items: [
        {
          kind: 'fact',
          key: 'pet-name',
          text: 'The user dog is called Toby.',
          origin: { sessionId: old.id, sourceCount: 1 },
        },
      ],
    });

    // Y llega al modelo en el system prompt, sin la conversación vieja literal.
    const w = watch(dot, opened.session.id);
    await w.untilSnapshot();
    await dot.request('runs.start', { sessionId: opened.session.id, input: 'hola' });
    await w.until(idleAgain);
    const provider = t.provider(cwd);
    expect(provider.systemPrompts.at(-1)).toContain('From the previous conversation');
    expect(provider.systemPrompts.at(-1)).toContain('The user dog is called Toby.');
    expect(provider.userInputs.at(-1)).toEqual(['hola']);

    // Tras un reinicio: la nueva sigue siendo la suya, con lo heredado; la archivada no vuelve.
    await t.stop();
    daemons.splice(daemons.indexOf(t), 1);
    const second = await daemonAt(base);
    companionProject(second, []);
    const dot2 = await second.connect(['operator'], 'stratum-dot', { kind: 'dot' });
    const after = (await dot2.request('sessions.list', {})).sessions;
    expect(after.some((s) => s.id === old.id)).toBe(false);
    const reopened = await dot2.request('sessions.open', { agent: 'companion' });
    expect(reopened.session.id).toBe(opened.session.id);
    const restored = await dot2.request('sessions.memory', { sessionId: opened.session.id });
    expect(restored.memory.inherited?.fromSessionId).toBe(old.id);
  });

  it('lo heredado siembra el resumen de la nueva y pasa a la siguiente', async () => {
    const t = await daemonAt(newBase());
    const cwd = companionProject(t, [makeTextRound('Vale.'), makeTextRound('Vale otra vez.')]);
    const dot = await t.connect(['operator'], 'stratum-dot', { kind: 'dot' });
    const { session: first } = await dot.request('sessions.open', { agent: 'companion' });
    rememberingModel(t, cwd, 'The user dog is called Toby.', 'First summary.');
    let w = watch(dot, first.id);
    await w.untilSnapshot();
    await dot.request('runs.start', { sessionId: first.id, input: 'mi perro es Toby' });
    await w.until(idleAgain);
    const { session: second } = await dot.request('sessions.open', {
      agent: 'companion',
      fresh: true,
    });

    // La segunda: otro hecho; su resumen parte del heredado.
    await carried(dot, second.id);
    const provider = t.provider(cwd);
    provider.memory = {
      extractor: (prompt) => {
        const id = /\[(e\d+) /.exec(prompt.slice(prompt.indexOf('<conversation>')))?.[1];
        return JSON.stringify({
          items: [{ kind: 'fact', key: 'city', text: 'The user lives in Bilbao.', sources: [id] }],
        });
      },
      summarizer: () => 'Second summary.',
    };
    w = watch(dot, second.id);
    await w.untilSnapshot();
    await dot.request('runs.start', { sessionId: second.id, input: 'vivo en Bilbao' });
    await w.until(idleAgain);
    const third = await dot.request('sessions.open', { agent: 'companion', fresh: true });

    await carried(dot, third.session.id);
    const summarizer = t
      .provider(cwd)
      .memoryPrompts.filter((p) => p.role === 'summarizer')
      .at(-1);
    expect(summarizer?.prompt).toContain('(from the previous conversation)\nFirst summary.');
    const { memory } = await dot.request('sessions.memory', { sessionId: third.session.id });
    expect(memory.inherited?.fromSessionId).toBe(second.id);
    expect(memory.inherited?.summary).toBe('Second summary.');
    // Lo de la primera sigue, con su procedencia; lo propio de la segunda va primero.
    expect(memory.inherited?.items.map((i) => [i.key, i.origin.sessionId])).toEqual([
      ['city', second.id],
      ['pet-name', first.id],
    ]);
  });

  it('no espera al modelo: se abre con los últimos mensajes, y un turno corta el resumen', async () => {
    const t = await daemonAt(newBase());
    const cwd = companionProject(t, [makeTextRound('Apuntado: Toby.'), makeTextRound('Toby.')]);
    const dot = await t.connect(['operator'], 'stratum-dot', { kind: 'dot' });
    const { session: old } = await dot.request('sessions.open', { agent: 'companion' });
    await say(dot, old.id, 'mi perro se llama Toby; la clave es sk-abcdefghijklmnopqrstuvwx1234');
    // Un modelo de memoria que no contesta nunca.
    t.provider(cwd).memory.extractor = () => new Promise<string>(() => undefined);

    const { session, archived } = await dot.request('sessions.open', {
      agent: 'companion',
      fresh: true,
    });
    expect(archived).toEqual({ sessionId: old.id, memoryCarried: true });
    expect(await inheritedOf(dot, session.id)).toMatchObject({ pending: true, summary: null });
    const provider = t.provider(cwd);
    await vi.waitFor(() => expect(provider.memoryPrompts).toHaveLength(1));

    // Lo que retome después del turno sí contesta.
    rememberingModel(t, cwd, 'The user dog is called Toby.', 'About Toby.');
    // El turno sale ya, con la conversación anterior a la vista y sin sus secretos.
    await say(dot, session.id, '¿cómo se llama mi perro?');
    expect(provider.systemPrompts.at(-1)).toContain('user: mi perro se llama Toby');
    expect(provider.systemPrompts.at(-1)).toContain('assistant: Apuntado: Toby.');
    expect(provider.systemPrompts.at(-1)).not.toContain('sk-abcdefghijklmnopqrstuvwx1234');

    // En reposo se retoma, y lo provisional deja paso a la memoria.
    expect(await carried(dot, session.id)).toMatchObject({
      summary: 'About Toby.',
      items: [{ key: 'pet-name' }],
    });
  });

  it('si la compactación falla se reintenta; agotada, avisa, y un reinicio la retoma', async () => {
    const base = newBase();
    const t = await daemonAt(base);
    const cwd = companionProject(t, [makeTextRound('Apuntado.')]);
    const dot = await t.connect(['operator'], 'stratum-dot', { kind: 'dot' });
    const { session: old } = await dot.request('sessions.open', { agent: 'companion' });
    await say(dot, old.id, 'mi perro se llama Toby');
    t.provider(cwd).memory.extractor = () => new Error('memory model down');

    const { session } = await dot.request('sessions.open', { agent: 'companion', fresh: true });
    const w = watch(dot, session.id);
    await w.until((e) => e.type === 'warning' && /could not be summarized/.test(e.data.message));
    // El primer intento y los dos reintentos.
    expect(t.provider(cwd).memoryPrompts).toHaveLength(3);
    expect(await inheritedOf(dot, session.id)).toMatchObject({ pending: true });

    await t.stop();
    daemons.splice(daemons.indexOf(t), 1);
    const second = await daemonAt(base);
    companionProject(second, []);
    const dot2 = await second.connect(['operator'], 'stratum-dot', { kind: 'dot' });
    const reopened = await dot2.request('sessions.open', { agent: 'companion' });
    expect(reopened.session.id).toBe(session.id);
    expect(await carried(dot2, session.id)).toMatchObject({
      fromSessionId: old.id,
      summary: 'Resumen de la conversación.',
    });
  });

  it.each([true, false])(
    'otra conversación nueva antes de heredar: no se pierde la primera (en disco: %s)',
    async (onDisk) => {
      const base = newBase();
      const t = await daemonAt(base, onDisk ? {} : { sessionsDir: null });
      const cwd = companionProject(t, [makeTextRound('Vale.'), makeTextRound('Vale.')]);
      const dot = await t.connect(['operator'], 'stratum-dot', { kind: 'dot' });
      const { session: a } = await dot.request('sessions.open', { agent: 'companion' });
      await say(dot, a.id, 'mi perro se llama Toby');
      // Nadie termina de resumir hasta que están las cuatro.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      t.provider(cwd).memory = {
        extractor: async (prompt) => {
          await gate;
          const chunk = prompt.slice(prompt.indexOf('<conversation>'));
          const id = /\[(e\d+) /.exec(chunk)?.[1];
          const [key, text] = chunk.includes('Toby') ? ['pet', 'Dog: Toby.'] : ['city', 'Bilbao.'];
          return JSON.stringify({ items: [{ kind: 'fact', key, text, sources: [id] }] });
        },
        summarizer: (prompt) => (prompt.includes('Bilbao') ? 'Then Bilbao.' : 'First Toby.'),
      };
      const fresh = async (): Promise<string> =>
        (await dot.request('sessions.open', { agent: 'companion', fresh: true })).session.id;

      const b = await fresh();
      await say(dot, b, 'vivo en Bilbao');
      // `c` se queda vacía: no aporta nada, pero sigue arrastrando las otras dos.
      const c = await fresh();
      const d = await fresh();
      release();
      const inherited = await carried(dot, d);
      expect(inherited.items.map((i) => [i.key, i.origin.sessionId])).toEqual([
        ['city', b],
        ['pet', a.id],
      ]);
      expect(inherited).toMatchObject({ fromSessionId: c, summary: 'Then Bilbao.' });
      const seeds = t.provider(cwd).memoryPrompts.filter((p) => p.role === 'summarizer');
      expect(seeds.at(-1)?.prompt).toContain('(from the previous conversation)\nFirst Toby.');
    },
  );

  it('con un run en curso, BUSY; sin companion o con cwd, INVALID_PARAMS; sin conversación, abre una', async () => {
    const t = await daemonAt(newBase());
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    companionProject(t, [{ wait, then: makeTextRound('Hecho.') }]);
    const dot = await t.connect(['operator'], 'stratum-dot', { kind: 'dot' });

    expect(await failure(dot.request('sessions.open', { fresh: true }))).toBe('INVALID_PARAMS');
    expect(
      await failure(dot.request('sessions.open', { agent: 'companion', fresh: true, cwd: t.base })),
    ).toBe('INVALID_PARAMS');

    // Sin conversación todavía: es como abrirla.
    const first = await dot.request('sessions.open', { agent: 'companion', fresh: true });
    expect(first.archived).toBeUndefined();

    const w = watch(dot, first.session.id);
    await w.untilSnapshot();
    await dot.request('runs.start', { sessionId: first.session.id, input: 'tarda' });
    expect(await failure(dot.request('sessions.open', { agent: 'companion', fresh: true }))).toBe(
      'BUSY',
    );
    release();
    await w.until(idleAgain);
    const still = await dot.request('sessions.open', { agent: 'companion' });
    expect(still.session.id).toBe(first.session.id);
  });
});
