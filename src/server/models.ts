import { createRequire } from 'node:module';
import {
  anthropicModel, openaiCompatModel, openaiResponsesModel, type ChatModel, type ChatRequest,
} from './llm/index.js';
import { withForcedToolFallback } from './llm/forcedToolFallback.js';
import type { HarnessConfig, ModelRole } from './config.js';

// The three model routes resolved onto the first-party ChatModel. Env vars are read PER CALL, not
// at module load: the adapters take plain option values, and a cached instance would freeze
// whatever the env held at resolve time — the setup panel saves keys and base URLs at runtime and
// the next turn must see them without a restart.
const OLLAMA_PREFIX = 'ollama:';
const OPENAI_PREFIX = 'openai:';
// OpenRouter is its own first-class route, not a configured openai: endpoint: the endpoint is
// pinned (https://openrouter.ai/api/v1) so a free-model setup needs NO base URL anywhere, and the
// key rides OPENROUTER_API_KEY so one settings pane can hold both a compat key and an OpenRouter
// key without either clobbering the other.
const OPENROUTER_PREFIX = 'openrouter:';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
// Groq, first-class for the same reason: it rode openai: + OPENAI_COMPAT_BASE_URL, which is the
// ONE custom-endpoint slot — so Groq and a LiteLLM proxy (or Nous) could not be configured at once.
const GROQ_PREFIX = 'groq:';
const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
// oai: is its own route rather than a case of openai:, even though both eventually mean "OpenAI":
// openai: stays the free slot for a custom OpenAI-COMPATIBLE server (LM Studio, LiteLLM, a proxy),
// configured through OPENAI_COMPAT_BASE_URL — while oai: is OpenAI's own Responses API, pinned to
// api.openai.com, which is what gets a tutor OpenAI's built-in web_search and reasoning.effort
// sent alongside function tools (openaiCompat's chat-completions wire refuses that combination).
// Checked before openai: below even though 'oai:' and 'openai:' cannot collide as prefixes — the
// ordering is there so a reader never has to reason about it.
const OAI_PREFIX = 'oai:';

// One scripted instance per script path, so every role pops from the SAME turn sequence. Without
// this, the tutor session (which holds its model) advances the counter while each grading call
// (fresh chatModelFor per grade) restarts at turn 0 — and the grader replays the first tool-call
// turn forever instead of reaching its scripted verdict.
const scriptedChatCache = new Map<string, ChatModel>();

export type ModelRoute = 'anthropic' | 'ollama' | 'openai' | 'openrouter' | 'groq' | 'oai';

/** Which provider a model id resolves to, by the same prefix rule chatModelFor uses to pick an
 *  adapter. Exported so call sites that need to branch on the route (webTools' search backend,
 *  setupRoutes' needsApiKey) read it from here instead of re-parsing the prefix themselves. */
export function modelRouteFor(modelId: string): ModelRoute {
  if (modelId.startsWith(OLLAMA_PREFIX)) return 'ollama';
  if (modelId.startsWith(OAI_PREFIX)) return 'oai';
  if (modelId.startsWith(OPENAI_PREFIX)) return 'openai';
  if (modelId.startsWith(OPENROUTER_PREFIX)) return 'openrouter';
  if (modelId.startsWith(GROQ_PREFIX)) return 'groq';
  return 'anthropic';
}

/** The role's configured request defaults — effort, sampler — ride the resolved model, not the
 * call sites: every ChatRequest built through runLoop or the generate* helpers picks them up with
 * no signature changes anywhere between config and adapter. A value already on the request wins
 * over the role default, per field (no caller sets either today). The sampler block moves whole:
 * config wrote it as one object and the adapter reads it as one — no per-knob merging. */
export function withRequestDefaults(
  model: ChatModel,
  defaults: { effort?: ChatRequest['effort']; sampler?: ChatRequest['sampler'] },
): ChatModel {
  const apply = (req: ChatRequest): ChatRequest => ({
    ...req,
    ...(defaults.effort !== undefined ? { effort: req.effort ?? defaults.effort } : {}),
    ...(defaults.sampler !== undefined ? { sampler: req.sampler ?? defaults.sampler } : {}),
  });
  return {
    ...(model.supportsResponseFormat !== undefined
      ? { supportsResponseFormat: model.supportsResponseFormat } : {}),
    generate: (req) => model.generate(apply(req)),
    stream: (req) => model.stream(apply(req)),
  };
}

export function chatModelFor(role: ModelRole, cfg: HarnessConfig): ChatModel {
  if (process.env.LW_MOCK_MODEL) {
    // E2E hook: tests/e2e/scripted-model.cjs provides createChatModel(); lazily imported to keep
    // the prod path clean. createRequire because this package is ESM — bare `require` is
    // undefined at runtime.
    const scriptPath = process.env.LW_MOCK_MODEL;
    if (!scriptedChatCache.has(scriptPath)) {
      const require = createRequire(import.meta.url);
      const { createChatModel } = require('../../tests/e2e/scripted-model.cjs');
      scriptedChatCache.set(scriptPath, createChatModel(scriptPath) as ChatModel);
    }
    // Unwrapped on purpose: scripted models replay fixed turns and ignore effort and sampler
    // by design.
    return scriptedChatCache.get(scriptPath)!;
  }
  const { model: modelId, effort, sampler } = cfg.models[role];
  const wrap = (m: ChatModel) =>
    (effort !== undefined || sampler !== undefined ? withRequestDefaults(m, { effort, sampler }) : m);
  if (modelId.startsWith(OLLAMA_PREFIX)) {
    return wrap(openaiCompatModel({
      modelId: modelId.slice(OLLAMA_PREFIX.length),
      baseUrl: process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1',
      // Unset means no Authorization header — the common local case. Set it for a key-protected
      // Ollama reverse proxy.
      apiKey: process.env.OLLAMA_API_KEY,
    }));
  }
  if (modelId.startsWith(OPENROUTER_PREFIX)) {
    return wrap(openaiCompatModel({
      modelId: modelId.slice(OPENROUTER_PREFIX.length),
      baseUrl: OPENROUTER_BASE_URL,
      apiKey: process.env.OPENROUTER_API_KEY,
    }));
  }
  if (modelId.startsWith(GROQ_PREFIX)) {
    return wrap(openaiCompatModel({
      modelId: modelId.slice(GROQ_PREFIX.length),
      baseUrl: GROQ_BASE_URL,
      apiKey: process.env.GROQ_API_KEY,
    }));
  }
  if (modelId.startsWith(OAI_PREFIX)) {
    // No baseUrl override: oai: is pinned to api.openai.com, unlike openai: which exists
    // specifically to point somewhere else. Env read per call, same reasoning as every other
    // route here — a key saved through the setup panel takes effect on the next turn.
    return wrap(openaiResponsesModel({
      modelId: modelId.slice(OAI_PREFIX.length),
      apiKey: process.env.OPENAI_API_KEY,
    }));
  }
  if (modelId.startsWith(OPENAI_PREFIX)) {
    const id = modelId.slice(OPENAI_PREFIX.length);
    const baseUrl = process.env.OPENAI_COMPAT_BASE_URL;
    // No localhost fallback here: unlike Ollama there is no conventional default port, and a
    // guessed URL would surface as a confusing connection error mid-lesson instead of this
    // message at call time. A missing OPENAI_COMPAT_API_KEY is fine (keyless proxies exist);
    // a wrong one is the provider's 401 to report.
    if (!baseUrl) {
      throw new Error(
        `model "openai:${id}" needs OPENAI_COMPAT_BASE_URL set to the provider's `
        + `OpenAI-compatible endpoint, e.g. https://openrouter.ai/api/v1 `
        + `(and OPENAI_COMPAT_API_KEY if the provider requires a key)`,
      );
    }
    return wrap(openaiCompatModel({ modelId: id, baseUrl, apiKey: process.env.OPENAI_COMPAT_API_KEY }));
  }
  // No apiKey passed: the adapter resolves ANTHROPIC_API_KEY per request, so a key saved through
  // the setup panel at runtime takes effect on the next turn with no restart. Passing
  // `process.env.ANTHROPIC_API_KEY ?? 'unset'` here — as a predecessor of this code did — froze
  // whatever was set at module load, which made the first-run flow impossible to fix without one.
  //
  // ANTHROPIC_BASE_URL is the Anthropic SDK's own variable for pointing at a gateway or proxy. It is
  // read per call, like every other variable here, and the evals use it to aim the real server at
  // tests/evals/anthropicSim.ts. Empty counts as unset: the adapter's default applies only to
  // `undefined`, so a blank value would otherwise become a relative URL that fetch rejects.
  return wrap(withForcedToolFallback(
    anthropicModel({ modelId, baseUrl: process.env.ANTHROPIC_BASE_URL || undefined }), modelId,
  ));
}
