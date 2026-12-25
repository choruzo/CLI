import { afterEach, describe, expect, it, vi } from 'vitest';
import { StratumConfigSchema } from '../config/schema.js';
import { providerClient } from './router.js';

const config = (models?: Record<string, unknown>): unknown => ({
  provider: {
    default: 'local',
    providers: {
      local: {
        type: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'qwen4',
        ...(models ? { models } : {}),
      },
    },
  },
});

/** El cuerpo que sale hacia el backend al pedirle algo a `model`. */
async function bodyFor(models: Record<string, unknown> | undefined, model: string) {
  const fetched = vi.fn(async (_url: string, _init: RequestInit) => {
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  vi.stubGlobal('fetch', fetched);
  const local = StratumConfigSchema.parse(config(models)).provider!.providers['local']!;
  const request = { messages: [{ role: 'user' as const, content: 'hola' }], stream: true, model };
  for await (const _ of providerClient(local).complete(request)) void _;
  return JSON.parse(String(fetched.mock.calls[0]![1].body)) as Record<string, unknown>;
}

describe('models.<id>.reasoningEffort', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('viaja como reasoning_effort, solo a ese modelo', async () => {
    const models = { qwen4: { reasoningEffort: 'medium' }, otro: { contextWindow: 8192 } };
    expect(await bodyFor(models, 'qwen4')).toMatchObject({ reasoning_effort: 'medium' });
    expect(await bodyFor(models, 'otro')).not.toHaveProperty('reasoning_effort');
  });

  it('sin declararlo no se manda: hay servidores que rechazan el campo', async () => {
    expect(await bodyFor(undefined, 'qwen4')).not.toHaveProperty('reasoning_effort');
  });

  it('un valor desconocido no se acepta', () => {
    const parsed = StratumConfigSchema.safeParse(config({ qwen4: { reasoningEffort: 'mucho' } }));
    expect(parsed.success).toBe(false);
  });
});
