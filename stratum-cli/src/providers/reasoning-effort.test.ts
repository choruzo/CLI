import { afterEach, describe, expect, it, vi } from 'vitest';
import { StratumConfigSchema } from '../config/schema.js';
import { effortSupport } from './reasoning.js';
import { providerClient, ProviderRouter } from './router.js';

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

  it('distingue la posibilidad de graduar el esfuerzo de la de mostrar el razonamiento', () => {
    expect(
      effortSupport({ supported_parameters: ['reasoning', 'include_reasoning'] }),
    ).toBeUndefined();
    expect(effortSupport({ supported_parameters: ['reasoning_effort'] })).toMatchObject({
      explicit: false,
      levels: expect.arrayContaining(['medium']),
    });
    expect(
      effortSupport({ supported_reasoning_efforts: ['high', 'low', 'high', 'other'] }),
    ).toEqual({ explicit: true, levels: ['low', 'high'] });
    expect(effortSupport({ reasoning_effort: { enum: ['unknown'] } })?.levels).toEqual([]);
  });
  it('el ajuste sigue al modelo y al alias, default restaura la config sin compartir estado', async () => {
    const fetched = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }),
    );
    vi.stubGlobal('fetch', fetched);
    const cfg = StratumConfigSchema.parse(config({ qwen4: { reasoningEffort: 'low' } }));
    cfg.provider!.providers.second = { ...cfg.provider!.providers.local!, models: {} };
    const router = new ProviderRouter(cfg);
    const send = async () => {
      for await (const _ of router.getActive().complete({
        messages: [{ role: 'user', content: 'hola' }],
        stream: true,
        model: router.model,
      }))
        void _;
      return JSON.parse(String(fetched.mock.calls.at(-1)![1].body)).reasoning_effort;
    };
    router.setReasoningEffort('high');
    expect(await send()).toBe('high');
    router.switchModel('otro');
    expect(await send()).toBeUndefined();
    router.switchProvider('second');
    expect(await send()).toBeUndefined();
    router.switchProvider('local');
    expect(await send()).toBe('high');
    expect(new ProviderRouter(cfg).reasoningOverride).toBeUndefined();
    router.setReasoningEffort(undefined);
    expect(await send()).toBe('low');
  });

  it('un valor desconocido no se acepta', () => {
    const parsed = StratumConfigSchema.safeParse(config({ qwen4: { reasoningEffort: 'mucho' } }));
    expect(parsed.success).toBe(false);
  });
});
