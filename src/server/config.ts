import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Per-role decoding knobs, the same shape as ChatRequest.sampler — the whole block rides the
// resolved model opaquely (models.ts withRequestDefaults) and only the openai-compat wire
// serializes it; Anthropic-routed roles ignore it. topK/minP/repetitionPenalty are the levers
// that tame a 7-9B local model, which is why sampling is configurable per role at all.
const samplerSchema = z.object({
  topP: z.number().optional(),
  topK: z.number().int().optional(),
  minP: z.number().optional(),
  seed: z.number().int().optional(),
  stop: z.array(z.string()).optional(),
  repetitionPenalty: z.number().optional(),
  frequencyPenalty: z.number().optional(),
  presencePenalty: z.number().optional(),
}).optional();

// Exported so settings.ts can validate a hand-edited role OBJECT in settings.json (not just a bare
// model id) against these exact rules — one schema, so a saved override can never accept something
// harness.config.json itself would reject.
export const roleSchema = z.object({
  model: z.string(),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  sampler: samplerSchema,
  // Both serve the small-model pipeline (spec 2026-07-31 §6): contextTokens caps what one call
  // may carry (budgetChars), concurrency caps the parallel map — VRAM respect, not a speed knob.
  contextTokens: z.number().int().positive().optional(),
  concurrency: z.number().int().positive().optional(),
});

export const DEFAULT_MODEL = 'openrouter:openrouter/free';

// `~` for the home dir, and `${VAR}` for an environment variable — the latter so a config that
// must be portable across checkouts (the e2e fixtures, chiefly) can point at a path computed at
// launch rather than baking one machine's absolute layout into the file. An unset `${VAR}` expands
// to empty, the same as a shell would; no existing config uses `$`, so this is purely additive.
export const expand = (p: string) => p
  .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, v) => process.env[v] ?? '')
  .replace(/^~(?=$|\/)/, homedir());

/**
 * Where a fresh install puts the vault.
 *
 * A vault is Obsidian-compatible markdown the learner is *meant* to open, edit and back up — so it
 * belongs where they keep documents, not in an application-support directory where they would never
 * find it. `~/Documents` when that exists (macOS and Windows always, most Linux desktops), and a
 * plain `~/myelin-vault` when it does not, which is the common case on a server or a minimal
 * Linux install.
 */
export function defaultVaultPath(home = homedir()): string {
  const docs = join(home, 'Documents');
  return existsSync(docs) ? join(docs, 'Myelin') : join(home, 'myelin-vault');
}

/**
 * Find the Engram MCP server without being told where it is.
 *
 * This used to be mandatory config, and the example pointed at one particular person's checkout
 * (`~/Dev/personal/engram`) — which meant a fresh clone could not start at all until someone
 * edited a path by hand. The ladder below covers the three ways the server can actually be present:
 * installed as a dependency (how a packaged app ships it), a sibling checkout (how this repo is
 * developed), or explicitly named by env for anything unusual.
 *
 * The runner follows from the file: compiled `.js` runs on this very Node binary, which matters for
 * a packaged app that has no `npx` on PATH; `.ts` needs tsx, which only a dev checkout would hit.
 */
export function resolveEngram(from = dirname(fileURLToPath(import.meta.url))): {
  command: string; args: string[];
} {
  // ENGRAM_ENTRY is the current name; LOREWEAVER_ENTRY is honoured as a fallback so a machine set
  // up before the Engram rename (or an existing packaged app) keeps starting unchanged.
  const explicit = process.env.ENGRAM_ENTRY ?? process.env.LOREWEAVER_ENTRY;
  if (explicit) return runnerFor(expand(explicit));

  // Every rung tries the current name first, then the pre-rename `loreweaver` name — a checkout or
  // install that predates the rename still resolves without anyone editing a path.
  const names = ['engram', 'loreweaver'];

  // Bundled by scripts/bundle-engram.mjs. A packaged desktop app sets ENGRAM_ENTRY
  // explicitly (electron/main.mjs), so this rung is for running the assembled tree locally.
  for (const up of ['..', '../..']) {
    for (const name of names) {
      const vendored = resolve(from, up, `vendor/${name}/dist/server.js`);
      if (existsSync(vendored)) return runnerFor(vendored);
    }
  }

  // Installed as a dependency, for a tree that chose `npm i file:../engram` instead.
  for (const name of names) {
    try {
      return runnerFor(createRequire(import.meta.url).resolve(`${name}/dist/server.js`));
    } catch { /* not installed under this name; keep looking */ }
  }

  // Sibling checkout, or a child checkout (CI uses `actions/checkout` with `path: engram`, which
  // lands the core INSIDE the harness workspace). `from` is src/server/ in dev and dist/server/
  // once built; `../..` reaches the repo root (finds a child `engram/`), and the deeper rungs reach
  // a true sibling. Prefer the build over the source at each level.
  for (const up of ['../..', '../../..', '../../../..']) {
    for (const name of names) {
      for (const rel of [`${name}/dist/server.js`, `${name}/src/server.ts`]) {
        const candidate = resolve(from, up, rel);
        if (existsSync(candidate)) return runnerFor(candidate);
      }
    }
  }

  // Nothing found. Return the dependency path anyway rather than throwing here: the failure the
  // learner should see is a startup message naming what is missing (index.ts), not a config parse
  // error from a module they never edited.
  return runnerFor(resolve(from, '../../node_modules/engram/dist/server.js'));
}

// A source entry runs through tsx's CLI under this same node, not `npx tsx`: on Windows `npx` is
// npx.cmd, which spawn() with shell:false (llm/mcpClient.ts) cannot start, so a dev checkout's
// Engram died with ENOENT. tsx is resolved only here, never at import — the packaged app has no
// devDependencies and only ever takes the dist/.js branch.
function runnerFor(entry: string): { command: string; args: string[] } {
  return entry.endsWith('.ts')
    ? { command: process.execPath, args: [createRequire(import.meta.url).resolve('tsx/cli'), entry] }
    : { command: process.execPath, args: [entry] };
}

/**
 * Every field has a default, and the config file itself is optional.
 *
 * The point is that `npm start` works on a fresh clone with nothing but an API key. Before this,
 * fifteen fields were mandatory — vault path, student id, five model roles, the Engram command,
 * four schedule numbers — so the first thing a new user met was a zod error listing all of them.
 * Anything they do want to change still overrides, and unknown keys are stripped (which is what
 * lets the example file carry a `_modelRoutes` note).
 */
const configSchema = z.object({
  vault: z.string().default(defaultVaultPath()),
  // The vault records evidence per student id, so this only matters if two people share a vault.
  student: z.string().default(userInfo().username || 'student'),
  // Free-text teaching-style preference, injected into every session's context: "high school,
  // no jargon, gentle pace" and "brisk, expert, skip the analogies" are different tutors. One
  // line, because tone is a preference, not a curriculum.
  voice: z.string().optional(),
  // Prompt-cache entry lifetime on the Anthropic wire. '1h' costs more to write but survives a
  // learner who reads a page for twenty minutes between turns — the 5m default expires inside a
  // single thoughtful pause. Compat/local routes have no explicit cache and ignore it.
  cacheTtl: z.enum(['5m', '1h']).optional(),
  models: z.object({
    // Every role defaults to OpenRouter's free router, so a fresh install costs nothing to try: one
    // free key, no card, no local model to pull. That router picks among free models, which are
    // small, and the tutor now always runs the full agentic loop — so a free-router tutor is the
    // weakest supported setup, not a recommended one. Anyone with an Anthropic key or a strong
    // local model overrides per role in the models dialog or harness.config.json.
    tutor: roleSchema.default({ model: DEFAULT_MODEL }),
    grader: roleSchema.default({ model: DEFAULT_MODEL }),
    // Retained so existing settings files still load, but nothing calls it: quiz blocks are staged
    // by the tutor as a block tool, and there is no separate quiz model. Not offered in the model
    // picker for that reason — a setting that cannot change behaviour should not ask to be set.
    quiz_gen: roleSchema.default({ model: DEFAULT_MODEL }),
    card_gen: roleSchema.default({ model: DEFAULT_MODEL }),
    compile: roleSchema.default({ model: DEFAULT_MODEL }),
    // prefault, not default: in zod 4 `.default()` takes the OUTPUT type (so it would have to
    // restate all five roles), while `.prefault()` feeds `{}` through the schema and lets each
    // role's own default apply. Same intent — "an absent `models` block means all defaults".
  }).prefault({}),
  engram: z.object({
    command: z.string(),
    args: z.array(z.string()),
    // 'ollama' gives semantic search and find_analogies; without Ollama running it degrades to
    // lexical-only search (engram's context.ts catches the failure and reports
    // `embeddingsError`), so it is safe as a default rather than a prerequisite.
    embeddings: z.enum(['ollama', 'fake', 'none']).default('ollama'),
  }),
  // Optional SEARCH FALLBACK for local models. An Anthropic-routed tutor gets research for free
  // via Anthropic's server-side web search (webTools.ts), so this only matters for an `ollama:`
  // tutor, which cannot use a provider-executed tool. Absent -> a local tutor has read_url but no
  // search, and instruction 13 tells it to mark what it writes as unverified.
  search: z.object({ searxng: z.string() }).optional(),
  schedule: z.object({
    digestHour: z.number().int().min(0).max(23).default(9),
    quietHours: z.tuple([z.number(), z.number()]).default([22, 8]),
    ankiSyncMinutes: z.number().int().positive().default(30),
    ankiBacklogNudgeDays: z.number().int().positive().default(3),
  }).prefault({}),
  // HARNESS_PORT lets the desktop shell hand over a port it has already confirmed is free, without
  // writing a config file to do it (electron/main.mjs).
  port: z.number().int().default(Number(process.env.HARNESS_PORT) || 4820),
  // When true (default), newly-queued chapters/papers compile automatically in the background
  // (ensureCompileDrain) as soon as conversion finishes — no manual "Compile now" click needed.
  autoCompile: z.boolean().default(true),
});
export type HarnessConfig = z.infer<typeof configSchema>;
export type ModelRole = keyof HarnessConfig['models'];

/** One wording for the removed `claude-sdk:` route, wherever such an id turns up — the boot guard
 *  above, the models PUT route, and a hand-edited settings.json all point at the same fix. */
export function removedRouteMessage(entries: string[], where: string): string {
  return `model route 'claude-sdk:' has been removed (subscription auth is not permitted for `
    + `third-party apps) — use an Anthropic API key (plain model id), 'ollama:', or `
    + `'openai:' (any OpenAI-compatible provider, via OPENAI_COMPAT_BASE_URL). Update these `
    + `roles in ${where}: ` + entries.join(', ');
}

/** Whether a config file was found, and where. index.ts reports this at boot so a typo'd
 *  HARNESS_CONFIG shows up as a message rather than as silently-default behaviour. */
export interface ConfigSource { path: string; found: boolean }
let lastSource: ConfigSource = { path: '', found: false };
export const configSource = (): ConfigSource => lastSource;

export function loadConfig(path = process.env.HARNESS_CONFIG ?? './harness.config.json'): HarnessConfig {
  const file = expand(path);
  const found = existsSync(file);
  lastSource = { path: file, found };
  // An EXPLICIT HARNESS_CONFIG that does not exist is an error, not "use the defaults": the
  // defaults point at the learner's real vault, so a typo'd probe or test config silently booted a
  // second server (and a second Engram writer) on their data. Only the implicit
  // ./harness.config.json may be absent.
  if (!found && process.env.HARNESS_CONFIG !== undefined && path === process.env.HARNESS_CONFIG) {
    throw new Error(`HARNESS_CONFIG points at ${file}, which does not exist. Refusing to fall back to `
      + 'the default vault. Fix the path, or unset HARNESS_CONFIG to use the defaults on purpose.');
  }
  // A MISSING implicit file is not an error — it means "use the defaults". A file that exists but is
  // malformed still throws a precise zod/JSON error at boot, by design: the user wrote it, so they
  // want to know it is wrong rather than have it quietly ignored.
  const raw = found ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const cfg = configSchema.parse({
    ...raw,
    // Resolved here rather than as a schema default so the filesystem probe only runs when it is
    // actually needed — importing this module stays side-effect-free.
    engram: raw.engram ?? resolveEngram(),
  });
  // The `claude-sdk:` subscription route no longer exists. Failing here, at boot, is deliberate:
  // models.ts would otherwise hand the id to the Anthropic API provider, and a machine with a key
  // configured would silently bill it for calls the user believed rode their subscription.
  const removedRoute = Object.entries(cfg.models)
    .filter(([, r]) => r.model.startsWith('claude-sdk:'))
    .map(([role, r]) => `${role}: "${r.model}"`);
  if (removedRoute.length) {
    throw new Error(removedRouteMessage(removedRoute, found ? file : 'your config'));
  }
  return {
    ...cfg,
    vault: expand(cfg.vault),
    engram: { ...cfg.engram, args: cfg.engram.args.map(expand) },
  };
}
