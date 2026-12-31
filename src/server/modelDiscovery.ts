// Live model lists for the models popover's suggestions. A frozen list in the client went stale
// within a month of every release (claude-sonnet-5-6 shipped and the popover still offered 5), so
// the server asks each provider what it serves now. Discovery only ever FEEDS A DATALIST: a failure
// degrades to the client's static ids with one console line, and never blocks or breaks the popover.

export interface DiscoveredModel {
  id: string;
  /** The provider's own display name where it gives one (Anthropic display_name, OpenRouter name). */
  name?: string;
}
export type HostedProvider = 'anthropic' | 'oai' | 'openrouter' | 'groq';
export type HostedAvailable = Partial<Record<HostedProvider, DiscoveredModel[]>>;

export interface DiscoveryOptions {
  fetchImpl?: typeof fetch;
  /** Per-request limit; the fetch behind a slow provider is abandoned after this. */
  timeoutMs?: number;
  /** How long one popover request waits for lists that are not cached yet. A provider slower than
   *  this is left out of THIS response but keeps loading, so the next open already has it. */
  waitMs?: number;
  /** How long a good list is reused. */
  ttlMs?: number;
  /** How long a failure is remembered, so an offline machine pays the timeout once, not per open. */
  failureTtlMs?: number;
  now?: () => number;
}

const ANTHROPIC_PAGE = 1000;
const ANTHROPIC_MAX_PAGES = 5;

type Json = Record<string, unknown>;
type Raw = { id: string; name?: string; created: number; active?: boolean };

const asRaws = (list: unknown, name: (m: Json) => unknown, created: (m: Json) => number): Raw[] =>
  (Array.isArray(list) ? list : []).flatMap((m: Json) => {
    if (typeof m?.id !== 'string' || !m.id) return [];
    const n = name(m);
    return [{
      id: m.id, created: created(m), ...(typeof n === 'string' && n ? { name: n } : {}),
      ...(typeof m.active === 'boolean' ? { active: m.active } : {}),
    }];
  });

const unixSeconds = (m: Json): number => (typeof m.created === 'number' ? m.created : 0);

/** Chat-capable OpenAI ids for the Responses route. /v1/models lists everything the account can
 *  call, including embeddings, speech, image and moderation models that a tutor role can never
 *  use; the allow-list keeps the gpt / o-series / chatgpt families and the deny-list drops the
 *  members of those families that are not text chat (gpt-image, gpt-4o-transcribe, gpt-realtime). */
export function isOpenAiChatModel(id: string): boolean {
  if (!/^(gpt-|o\d|chatgpt-)/.test(id)) return false;
  return !/(embedding|tts|whisper|dall-e|moderation|image|transcribe|realtime|audio|search-preview|instruct)/.test(id);
}

/** Groq serves speech and safety models next to its chat models, and lists retired ones as
 *  `active: false`. */
export function isGroqChatModel(m: { id: string; active?: boolean }): boolean {
  return m.active !== false && !/(whisper|tts|orpheus|guard|embed|moderation)/.test(m.id);
}

/** Newest first; undated entries keep the provider's order after the dated ones. */
const newestFirst = (raws: Raw[]): DiscoveredModel[] =>
  raws.map((r, i) => ({ r, i }))
    .sort((a, b) => b.r.created - a.r.created || a.i - b.i)
    .map(({ r }) => ({ id: r.id, ...(r.name ? { name: r.name } : {}) }));

export function createModelDiscovery(opts: DiscoveryOptions = {}) {
  const f = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const waitMs = opts.waitMs ?? 2_000;
  const ttlMs = opts.ttlMs ?? 10 * 60_000;
  const failureTtlMs = opts.failureTtlMs ?? 60_000;
  const now = opts.now ?? Date.now;

  const getJson = async (url: string, headers: Record<string, string>): Promise<Json> => {
    const res = await f(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    // Status only: a provider's error body can echo the request, and the request carried a key.
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json() as Json;
  };

  async function anthropic(key: string): Promise<DiscoveredModel[]> {
    const raws: Raw[] = [];
    let after: string | undefined;
    for (let page = 0; page < ANTHROPIC_MAX_PAGES; page += 1) {
      const url = `https://api.anthropic.com/v1/models?limit=${ANTHROPIC_PAGE}${after ? `&after_id=${encodeURIComponent(after)}` : ''}`;
      const body = await getJson(url, { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
      raws.push(...asRaws(body.data, (m) => m.display_name, (m) => {
        const t = typeof m.created_at === 'string' ? Date.parse(m.created_at) : NaN;
        return Number.isFinite(t) ? t / 1000 : 0;
      }));
      if (body.has_more !== true || typeof body.last_id !== 'string') break;
      after = body.last_id;
    }
    return newestFirst(raws);
  }

  const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

  const sources: Record<HostedProvider, { key: () => string | undefined; load: (key: string) => Promise<DiscoveredModel[]> }> = {
    anthropic: { key: () => process.env.ANTHROPIC_API_KEY, load: anthropic },
    oai: {
      key: () => process.env.OPENAI_API_KEY,
      load: async (key) => newestFirst(asRaws(
        (await getJson('https://api.openai.com/v1/models', bearer(key))).data, () => undefined, unixSeconds,
      ).filter((m) => isOpenAiChatModel(m.id))),
    },
    groq: {
      key: () => process.env.GROQ_API_KEY,
      load: async (key) => newestFirst(asRaws(
        (await getJson('https://api.groq.com/openai/v1/models', bearer(key))).data, () => undefined, unixSeconds,
      ).filter(isGroqChatModel)),
    },
    // The catalog is public: no key, and the learner's key never goes near it.
    openrouter: {
      key: () => '',
      load: async () => newestFirst(asRaws(
        (await getJson('https://openrouter.ai/api/v1/models', {})).data, (m) => m.name, unixSeconds,
      )),
    },
  };

  // Keyed by provider and whether a key is present, never the key itself: a key must not become a
  // map key that a heap dump or a debug print could surface.
  const cache = new Map<string, { until: number; models?: DiscoveredModel[] }>();
  const inflight = new Map<string, Promise<DiscoveredModel[] | undefined>>();

  function load(provider: HostedProvider): Promise<DiscoveredModel[] | undefined> {
    const key = sources[provider].key();
    if (key === undefined || (provider !== 'openrouter' && !key)) return Promise.resolve(undefined);
    const slot = `${provider}:${key ? 'key' : 'public'}`;
    const hit = cache.get(slot);
    if (hit && hit.until > now()) return Promise.resolve(hit.models);
    const pending = inflight.get(slot);
    if (pending) return pending;
    const run = sources[provider].load(key).then(
      (models) => {
        cache.set(slot, { until: now() + ttlMs, models });
        return models.length ? models : undefined;
      },
      (e: unknown) => {
        console.error(`model discovery: ${provider} list unavailable (${e instanceof Error ? e.message : String(e)}) — suggesting the built-in ids`);
        cache.set(slot, { until: now() + failureTtlMs });
        return undefined;
      },
    ).finally(() => { inflight.delete(slot); });
    inflight.set(slot, run);
    return run;
  }

  /** Lists for every provider that has a key (OpenRouter's is public, so it is asked for only when
   *  `openrouter` is set — the popover wants it, the first-run card does not). A provider with no
   *  key, no answer yet or an empty list is absent from the result. */
  async function discover(want: { openrouter?: boolean } = {}): Promise<HostedAvailable> {
    const providers = (['anthropic', 'oai', 'groq', ...(want.openrouter ? ['openrouter'] : [])]) as HostedProvider[];
    const done = new AbortController();
    const deadline = new Promise<undefined>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      done.signal.addEventListener('abort', () => clearTimeout(timer));
    });
    try {
      const lists = await Promise.all(providers.map((p) => Promise.race([load(p), deadline])));
      const out: HostedAvailable = {};
      providers.forEach((p, i) => { const l = lists[i]; if (l?.length) out[p] = l; });
      return out;
    } finally {
      done.abort();
    }
  }

  return { discover };
}
