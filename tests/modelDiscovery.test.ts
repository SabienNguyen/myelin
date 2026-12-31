import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createModelDiscovery, isGroqChatModel, isOpenAiChatModel,
} from '../src/server/modelDiscovery.js';
import { buildSetupRoutes } from '../src/server/setupRoutes.js';
import { resetEnvShadow } from '../src/server/settings.js';

// A fake provider layer: every URL the discovery may call, answered from a table, with the headers
// that arrived recorded — so a test can assert what left the process, never a mock call count.
type Reply = Response | (() => Response | Promise<Response>);
function fakeNetwork(replies: Record<string, Reply>) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)) });
    const reply = Object.entries(replies).find(([prefix]) => url.startsWith(prefix))?.[1];
    if (!reply) throw new Error(`unexpected request to ${url}`);
    return typeof reply === 'function' ? reply() : reply.clone();
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const ANTHROPIC = 'https://api.anthropic.com/v1/models';
const OPENAI = 'https://api.openai.com/v1/models';
const GROQ = 'https://api.groq.com/openai/v1/models';
const OPENROUTER = 'https://openrouter.ai/api/v1/models';

beforeEach(() => {
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('Anthropic discovery', () => {
  it('follows every page, returns display names, and lists the newest model first', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-key');
    const net = fakeNetwork({
      [ANTHROPIC]: () => {
        const last = net.seen[net.seen.length - 1].url;
        return Response.json(last.includes('after_id=claude-sonnet-5-5')
          ? { data: [{ id: 'claude-haiku-4-5-20251001', display_name: 'Claude Haiku 4.5', created_at: '2025-10-01T00:00:00Z' }], has_more: false, last_id: 'claude-haiku-4-5-20251001' }
          : { data: [
            { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-09-28T00:00:00Z' },
            { id: 'claude-sonnet-5-6', display_name: 'Claude Sonnet 5.6', created_at: '2026-12-21T00:00:00Z' },
          ], has_more: true, last_id: 'claude-sonnet-5-5' });
      },
    });
    const { discover } = createModelDiscovery({ fetchImpl: net.fetchImpl });
    const { anthropic } = await discover();
    expect(anthropic).toEqual([
      { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' },
    ]);
    expect(net.seen).toHaveLength(2);
    expect(net.seen[0].headers['x-api-key']).toBe('sk-ant-test-key');
  });

  it('asks nobody when there is no key', async () => {
    const net = fakeNetwork({});
    expect(await createModelDiscovery({ fetchImpl: net.fetchImpl }).discover()).toEqual({});
    expect(net.seen).toEqual([]);
  });
});

describe('OpenAI and Groq discovery', () => {
  it('keeps chat families and drops embeddings, speech, image and moderation models', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const net = fakeNetwork({
      [OPENAI]: Response.json({ data: [
        { id: 'text-embedding-3-large', created: 5 }, { id: 'whisper-1', created: 4 }, { id: 'tts-1-hd', created: 4 },
        { id: 'dall-e-3', created: 3 }, { id: 'gpt-image-2', created: 9 }, { id: 'omni-moderation-latest', created: 9 },
        { id: 'gpt-4o-transcribe', created: 8 }, { id: 'gpt-realtime', created: 8 },
        { id: 'gpt-6-luna', created: 100 }, { id: 'o4-mini', created: 50 }, { id: 'gpt-6.3-astra', created: 200 },
      ] }),
    });
    const { oai } = await createModelDiscovery({ fetchImpl: net.fetchImpl }).discover();
    expect(oai?.map((m) => m.id)).toEqual(['gpt-6.3-astra', 'gpt-6-luna', 'o4-mini']);
    expect(net.seen[0].headers.authorization).toBe('Bearer sk-test');
  });

  it('drops Groq speech, safety and retired models', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk-test');
    const net = fakeNetwork({
      [GROQ]: Response.json({ data: [
        { id: 'whisper-large-v3', created: 3, active: true }, { id: 'llama-guard-4-12b', created: 3, active: true },
        { id: 'old-chat', created: 1, active: false }, { id: 'llama-3.3-70b-versatile', created: 10, active: true },
        { id: 'openai/gpt-oss-120b', created: 20, active: true },
      ] }),
    });
    const { groq } = await createModelDiscovery({ fetchImpl: net.fetchImpl }).discover();
    expect(groq?.map((m) => m.id)).toEqual(['openai/gpt-oss-120b', 'llama-3.3-70b-versatile']);
  });

  it('classifiers agree with the families they were written for', () => {
    expect(['gpt-6-luna', 'gpt-5.1', 'o3', 'chatgpt-4o-latest'].every(isOpenAiChatModel)).toBe(true);
    expect(['text-embedding-3-small', 'tts-1', 'whisper-1', 'dall-e-3', 'omni-moderation-latest', 'davinci-002']
      .some(isOpenAiChatModel)).toBe(false);
    expect(isGroqChatModel({ id: 'playai-tts' })).toBe(false);
    expect(isGroqChatModel({ id: 'qwen/qwen3-32b', active: true })).toBe(true);
  });
});

describe('OpenRouter discovery', () => {
  it('is public: no key sent, names kept, newest first, and only when asked for', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-must-not-leave');
    const net = fakeNetwork({
      [OPENROUTER]: Response.json({ data: [
        { id: 'openai/gpt-oss-120b', name: 'OpenAI: gpt-oss-120b', created: 10 },
        { id: 'anthropic/claude-sonnet-5.6', name: 'Anthropic: Claude Sonnet 5.6', created: 99 },
      ] }),
    });
    const d = createModelDiscovery({ fetchImpl: net.fetchImpl });
    expect(await d.discover()).toEqual({});
    expect(net.seen).toEqual([]);
    const { openrouter } = await d.discover({ openrouter: true });
    expect(openrouter).toEqual([
      { id: 'anthropic/claude-sonnet-5.6', name: 'Anthropic: Claude Sonnet 5.6' },
      { id: 'openai/gpt-oss-120b', name: 'OpenAI: gpt-oss-120b' },
    ]);
    expect(JSON.stringify(net.seen)).not.toContain('sk-or-must-not-leave');
  });
});

describe('caching and failure', () => {
  it('reuses a list for the TTL, then refetches', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk-test');
    let t = 0;
    const net = fakeNetwork({ [GROQ]: Response.json({ data: [{ id: 'm', created: 1 }] }) });
    const d = createModelDiscovery({ fetchImpl: net.fetchImpl, now: () => t, ttlMs: 600_000 });
    await d.discover(); await d.discover();
    expect(net.seen).toHaveLength(1);
    t = 600_001;
    await d.discover();
    expect(net.seen).toHaveLength(2);
  });

  it('a failure drops that provider with a console line that never carries the key, and is remembered briefly', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-super-secret-value');
    vi.stubEnv('GROQ_API_KEY', 'gsk-test');
    let t = 0;
    const net = fakeNetwork({
      [OPENAI]: new Response('{"error":"sk-super-secret-value rejected"}', { status: 401 }),
      [GROQ]: Response.json({ data: [{ id: 'llama-3.3-70b-versatile', created: 1 }] }),
    });
    const d = createModelDiscovery({ fetchImpl: net.fetchImpl, now: () => t, failureTtlMs: 60_000 });
    const out = await d.discover();
    expect(out.oai).toBeUndefined();
    expect(out.groq?.map((m) => m.id)).toEqual(['llama-3.3-70b-versatile']);
    const logged = (console.error as any).mock.calls.flat().join(' ');
    expect(logged).toMatch(/oai list unavailable \(HTTP 401\)/);
    expect(logged).not.toContain('sk-super-secret-value');
    await d.discover();
    expect(net.seen.filter((s) => s.url.startsWith(OPENAI))).toHaveLength(1); // not retried within the minute
    t = 60_001;
    await d.discover();
    expect(net.seen.filter((s) => s.url.startsWith(OPENAI))).toHaveLength(2);
  });

  it('a slow provider cannot hold the response: it is left out now and present on the next call', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk-test');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const net = fakeNetwork({
      [GROQ]: async () => { await gate; return Response.json({ data: [{ id: 'late-model', created: 1 }] }); },
    });
    const d = createModelDiscovery({ fetchImpl: net.fetchImpl, waitMs: 20 });
    expect(await d.discover()).toEqual({});
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect((await d.discover()).groq?.map((m) => m.id)).toEqual(['late-model']);
    expect(net.seen).toHaveLength(1);
  });

  it('abandons a request that outlives its own timeout', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk-test');
    const hang = ((_u: unknown, init?: RequestInit) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof fetch;
    const d = createModelDiscovery({ fetchImpl: hang, timeoutMs: 15, waitMs: 500 });
    expect(await d.discover()).toEqual({});
    expect((console.error as any).mock.calls.flat().join(' ')).toMatch(/groq list unavailable/);
  });
});

describe('GET /api/setup/models', () => {
  let dir: string;
  const cfg = () => ({ vault: dir, student: 't', models: Object.fromEntries(
    ['tutor', 'grader', 'quiz_gen', 'card_gen', 'compile'].map((r) => [r, { model: 'claude-sonnet-5-6' }]),
  ) }) as any;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'myelin-discovery-'));
    vi.stubEnv('MYELIN_CONFIG_DIR', dir);
    vi.stubEnv('LW_MOCK_MODEL', '');
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', '');
    resetEnvShadow();
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); resetEnvShadow(); });

  const probeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith(ANTHROPIC)) return Response.json({ data: [{ id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6', created_at: '2026-12-21T00:00:00Z' }], has_more: false });
    if (url.startsWith(OPENROUTER)) return Response.json({ data: [{ id: 'anthropic/claude-sonnet-5.6', name: 'Anthropic: Claude Sonnet 5.6', created: 1 }] });
    throw new Error('offline');
  }) as typeof fetch;

  it('adds the hosted lists to `available`, with OpenRouter only on request', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-key');
    const app = buildSetupRoutes(cfg(), { probeFetch });
    const plain = await (await app.request('/api/setup/models')).json();
    expect(plain.available.anthropic).toEqual([{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6' }]);
    expect(plain.available.openrouter).toBeUndefined();
    const popover = await (await app.request('/api/setup/models?openrouter=1')).json();
    expect(popover.available.openrouter).toEqual([{ id: 'anthropic/claude-sonnet-5.6', name: 'Anthropic: Claude Sonnet 5.6' }]);
    // The key is write-only on this route, discovery included.
    expect(JSON.stringify(popover)).not.toContain('sk-ant-test-key');
  });

  it('a failing provider leaves the rest of the response intact', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const res = await buildSetupRoutes(cfg(), { probeFetch }).request('/api/setup/models?openrouter=1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body.roles)).toContain('tutor');
    expect(body.available.oai).toBeUndefined();
    expect(body.available.openrouter).toHaveLength(1);
  });
});
