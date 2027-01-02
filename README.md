<div align="center">

# Myelin

**A learn-anything desktop tutor that refuses to lie about what you know.**

[![CI](https://github.com/SabienNguyen/myelin/actions/workflows/ci.yml/badge.svg)](https://github.com/SabienNguyen/myelin/actions/workflows/ci.yml)

*Repeated use myelinates a pathway — recall gets faster and more durable; leave it alone and it thins and fades. This app is built on that one fact.*

</div>

Myelin is a chat tutor that teaches through graded interactive blocks, a mastery graph that tracks
what you have actually **proven**, and an evidence guardrail that keeps the two honest: nothing
counts as learned without being graded and recorded, and a model's opinion can never mint the
evidence a machine check earns. Long-term memory lives in
**[Engram](https://github.com/SabienNguyen/engram)** — an MCP teaching-memory server that is the
*only* writer of your notes and student files, reached exclusively over stdio MCP.

## Download

No programming needed. Get the file for your computer from the
**[latest release](https://github.com/SabienNguyen/myelin/releases/latest)**:

| Your computer | Download |
|---|---|
| Windows 10 or 11 | `Myelin.Setup.<version>.exe` |
| Mac with Apple silicon (M1 or newer) | `Myelin-<version>-arm64.dmg` |
| Linux | `Myelin-<version>.AppImage` |

Intel Macs are not supported yet.

**Installing.** The app is not code-signed yet, so the first launch shows a warning. That is
expected, and you only get it once.

- **Windows:** run the `.exe`. If a blue "Windows protected your PC" box appears, click
  **More info**, then **Run anyway**.
- **Mac:** open the `.dmg` and drag Myelin into Applications, then open it. When macOS says it
  cannot verify the app, click **Done**, open **System Settings → Privacy & Security**, scroll down,
  and click **Open Anyway** next to Myelin. If macOS instead says the app "is damaged", open
  Terminal, paste `xattr -cr /Applications/Myelin.app`, press Return, and open Myelin again.
- **Linux:** right-click the `.AppImage` → Properties → allow running it as a program (or run
  `chmod +x Myelin-*.AppImage`), then double-click it.

**First run.** Myelin needs an AI model to teach you, and the free option takes about two
minutes. Make a free account at [openrouter.ai](https://openrouter.ai/settings/keys), create a key,
and paste it into the box Myelin shows you. No card needed. You can switch to Claude or to a
model running on your own computer later.

Your notes are saved as plain Markdown files in `Documents/Myelin`, so you can open them in any
editor, and they stay yours if you stop using the app.

## A guided tour

**Ask for anything.** No syllabus to choose, no deck to build — say what you want to learn, and the
tutor writes the pages as you go and links them into a graph.

![Cold start — “What do you want to learn?”](docs/screenshots/cold-start.png)

**Every answer is graded by a machine, not a vibe.** The step-aware math scratchpad (MathLive entry)
is checked by *numeric equivalence*, so any algebraically-correct form passes — and the verdict says
exactly why.

![A graded math derivation on the scratchpad](docs/screenshots/math-graded.png)

**A miss stays a miss.** Multiple-choice items are exact-matched; a short answer that doesn't match
its expected string goes to the grader model, and the card marks which items were checked and which
were judged. Neither path rounds up — a ✗ stays a ✗.

![A graded quiz with honest per-item verdicts](docs/screenshots/quiz.png)

**A map of what you’ve proven.** The mastery graph colours every page by the level you’ve *earned*
and decays it over time, so the picture moves down as well as up.

<p align="center">
  <img src="docs/screenshots/graph.png" alt="The mastery graph after a real sitting" width="520">
</p>

**One continuous chat.** There is a single conversation, centred on your learning path, and it picks
up where it left off every time you open the app. What you have learned lives in the knowledge graph
and the review queue, not in a list of chats, so there is nothing to file or switch between. Earlier
builds had notebooks and multiple conversations; both are gone from the app. Nothing on disk was
deleted: `.harness/notebooks.json` and any extra `.harness/sessions/<id>.json` files stay where they
were, unread. The one chat is `.harness/sessions/default.json`, the file every earlier build already
used for its default conversation, and old `#/t/<id>/…` and `#/notebooks` links open it.

**Start fresh, without losing the thread.** **Start fresh** (top bar, or the search box with
`Ctrl/Cmd+K`) archives the chat and opens an empty one. Nothing is deleted: the transcript is copied
byte for byte to `vault/.harness/archive/<timestamp>.json`, beside a `<timestamp>.md` that reads
well in Obsidian (the summary first, then the conversation with each question, your answer and its
grade) and the chat's stored compaction summaries. What you have proven stays in the knowledge graph;
what the graph cannot hold (what you asked for, where a lesson stopped) is summarized into
`vault/.harness/carryover.json`, and the tutor reads that summary at the top of the new chat. Each
reset folds the previous summary into the next, so it survives several. The summary comes from the
`compile` role, with a mechanical record of topics and open questions when no model is available. If
you refer to something from before the reset that neither the graph nor the summary covers, the
tutor can search the archived chats (`search_past_chats`, read-only). A reset is refused while a
turn is running, and if any step fails the chat stays exactly as it was.

## Why it's different

- **Every subject gets an applied check.** Mechanical checkers for science and structured answers
  (numeric/unit algebra, chemical equations, sets, sequences, matching, note arithmetic), a
  step-aware math scratchpad (MathLive entry, numeric-equivalence grading that understands
  equation chains), diagram labelling for picture subjects, microphone tone-pronunciation grading
  for spoken languages, writing drafts checked two ways — mechanical grammar/style linting in the
  browser via [Harper](https://writewithharper.com/) (WASM, no model, runs as you type with
  one-click fixes) *and* a model rubric on the argument — with a one-click revise round, and a
  built-in
  **code sandbox**: exercise ladders, generated exercises
  (verified by mechanical gates and served at once — there is no approval click), and
  whole-program judging in ten runtimes. node and python3 run in a built-in WebAssembly sandbox
  with nothing to install; bash, ruby, sqlite, TypeScript, C, Rust, CUDA, Go and Java run only in
  a hardened Docker container, and are reported unavailable (with the reason) when Docker or the
  image is missing. See [The coding sandbox](#the-coding-sandbox).
- **Your material is the curriculum.** One *Add material* control ingests books and papers
  (PDF/EPUB/DOCX/MD), git repos (functions mined into exercises, qualified and verified inside the sandbox), YouTube
  lectures (the video's own captions become a timestamped, deep-linked transcript — needs
  `yt-dlp`, no video download), and problem sets or past exams — banked and drilled **verbatim**,
  never paraphrased. A source reader opens any artifact beside the conversation; select a passage
  to ask about it.
- **The tutor is a librarian first.** Live literature search (newest and most-cited), citation
  chasing through an ingested paper's own references, and prompt rules that route learning through
  real human artifacts — research claims must match what was actually read.
- **Languages get to be heard, typed, and spoken back.** For tone languages especially
  (Vietnamese, Mandarin) the tutor attaches a *hear this* button to any word, spoken by the
  browser's own speech engine — no dependency, works offline, and degrades loudly (with no
  installed voice it says so and points to a native recording rather than faking the accent). The
  learner types the language from an ASCII keyboard through a built-in input method — Vietnamese
  Telex (`vieejt` → `việt`) and Mandarin Pinyin (`ni3` → `nǐ`) — set per-exercise so a later math
  answer never transliterates. And they get *graded on their own pronunciation*: the `pronounce`
  block records the mic, tracks the pitch (via the `pitchy` McLeod detector), and grades the tone
  contour against a reference shape mechanically — no model opinion, and the audio never leaves the
  browser. The learner sees their pitch drawn over the target, and it mints mastery only after
  several clean attempts. Both Vietnamese (six tones) and Mandarin (four) are wired end to end
  ([`docs/pronunciation-roadmap.md`](docs/pronunciation-roadmap.md)).
- **The loop closes visibly.** Spaced review with decay, an interleaved one-click session plan
  (rotated by kind *and* topic so no two adjacent items drill the same thing; review items carry a
  transfer directive and name how far a slipped page fell), an honest progress card at the top of
  the library — what you can do right now, what you earned this week, what's slipping — counted by
  *decayed* level so it moves down as well as up, misconception record → surface → repair → resolve
  (repair history kept), per-student profiles, and two-way Anki sync.

## Quick start

1. **Node ≥ 22**
2. `npm i`
3. `npm start`, open the app, and paste a free **[OpenRouter](https://openrouter.ai/settings/keys) key**
   when it asks (or point the model roles at Anthropic or a local `ollama:` model — see below).

That is the whole required setup. **There is no config file to write** — every field has a working
default (`src/server/config.ts`):

| | Default | Change it with |
|---|---|---|
| Vault | `~/Documents/Myelin` (created at boot) | `vault` |
| Student id | your OS username | `student` |
| Models | `openrouter:openrouter/free` for every role — free to try, and the weakest setup that works | click the model badge in the top bar, or `models.*.model` |
| Engram server | found automatically: installed dependency, then a sibling checkout | `ENGRAM_ENTRY`, or `engram.command`/`args` |
| Port | 4820 | `port` |

Anything you do want to change goes in `harness.config.json` — copy
`harness.config.example.json` and delete everything you are not overriding; partial files are fine
and untouched fields keep their defaults. The boot log names every path it resolved, so a wrong
path shows up immediately rather than as a broken feature later.

**One Myelin per vault.** A vault is held by one [Engram](https://github.com/SabienNguyen/engram)
process (`<vault>/.index/engram.lock`), because two of them silently overwrite each other's student
evidence. If you start a second Myelin on the same vault — a second desktop window, the desktop app
beside `npm run dev`, a service — it does not come up: the desktop app shows "Myelin could not
start" with the vault path and the pid holding it, and a plain server prints the same and exits with
status 75 (which the bundled systemd unit will not restart). Launching the desktop app a second time
just brings the first window forward. Engram's exit status 75 is the contract
(`ENGRAM_VAULT_LOCKED_EXIT` in `src/server/mcp.ts`); the message wording is not.

<details>
<summary><b>Where the API key lives (and why not in the vault)</b></summary>

Anthropic-routed model roles need a key. The app asks on first run, checks it against Anthropic
before saving (a wrong key fails at the prompt, not mid-lesson), and stores it in your OS config
directory — `~/.config/myelin/credentials.json`, `~/Library/Application Support/Myelin/`
on macOS, `%APPDATA%\Myelin\` on Windows — **not** in the vault, since vaults get synced and
pushed. `ANTHROPIC_API_KEY` in the environment always wins over the saved key. A fully `ollama:`
setup is never asked for a key.
</details>

### Optional extras

- **Anki** — install [AnkiConnect](https://ankiweb.net/shared/info/2055492159) (code
  `2055492159`); the harness treats "Anki closed" as a normal state and syncs when it's back.
- **Better search (embeddings)** — on by default and degrades quietly: without Ollama, semantic
  search falls back to lexical matching. For the real thing: `ollama pull nomic-embed-text`.
- **YouTube ingest** — `pipx install yt-dlp` (captions only; a caption-less video gets an honest
  error, not a fake transcript).

## ChatGPT subscription connection (preview)

Open the model badge in the top bar and scroll to **ChatGPT subscription · preview**.
**Sign in with ChatGPT** requests a device code; open the displayed OpenAI link and
complete authorization yourself. **Refresh status** checks the connection, and
**Disconnect ChatGPT** removes this app's login. These controls do not save or change
any model selections.

This preview is **sign-in only**: subscription-backed tutor/grader execution is not
available yet. Do not enter a subscription token in an API-key field. The official
`@openai/codex` app-server owns credentials and refresh, in a Myelin-specific `codex`
directory alongside Myelin's credentials store, outside the vault. Myelin does not
read or export those tokens. Account sign-in is not proof of model entitlement or
remaining quota.

The internal `src/server/codexTurn.ts` runner has protocol-fixture tests for text,
host-tool replies, cancellation and failures; it is not connected to the live tutor.
Live execution still needs transport integration, built-in tool isolation, Myelin's
exercise pause/resume semantics, and a user-authorized subscription test.

## Model routes: API key, local, or any OpenAI-compatible provider

Every `models.*.model` id is routed by prefix, so a config can freely mix routes per role:

| Prefix | Route | Auth |
|---|---|---|
| *plain id* (`claude-sonnet-5-6`) | Anthropic API | `ANTHROPIC_API_KEY`; `ANTHROPIC_BASE_URL` (the Anthropic SDK's variable) sends the requests to a gateway or proxy instead of `api.anthropic.com` — the harness evals use it to aim the app at a local simulator. Read per call, blank counts as unset |
| `ollama:qwen2.5-coder:14B` | local Ollama (OpenAI-compatible endpoint) | free, local; `OLLAMA_BASE_URL` to move it, `OLLAMA_API_KEY` only for a key-protected proxy |
| `openai:deepseek/deepseek-chat` | any OpenAI-compatible provider | `OPENAI_COMPAT_BASE_URL` (required) + `OPENAI_COMPAT_API_KEY` |
| `openrouter:openrouter/free` | OpenRouter, endpoint pinned — **the default** | `OPENROUTER_API_KEY` (a free key works) |
| `groq:openai/gpt-oss-120b` | Groq, endpoint pinned | `GROQ_API_KEY` — the free tier caps tokens per minute below one full tutor request, so a paid tier is needed for the tutor role |

All of this is editable in-app: click the model badge in the top bar to change any role or the
provider endpoints while the app runs — saves land in `settings.json` beside the credentials file
and take effect on the next call. Precedence: defaults < `harness.config.json` < what you save
in-app, except that a provider variable set in the real environment always beats a saved one.

Available models appear in the dialog automatically, newest first, instead of from a list that
goes stale: opening it asks Ollama for its tags and the OpenAI-compatible endpoint for its
`/models`, and, when the key is saved, Anthropic (`/v1/models`, with display names such as
"Claude Sonnet 5.6"), OpenAI (chat models only) and Groq. OpenRouter's public catalog is fetched
too, but only when the dialog opens. Each list is cached for ten minutes and times out after five
seconds; if a provider can't be reached the dialog falls back to a short built-in list and the
server logs one line. Typing any id by hand always works. Downloads run server-side: closing the dialog mid-pull costs nothing — keep using
the app, and reopening the dialog picks the running progress bar back up. A one-row local preset points the teaching roles (tutor, grader, quiz_gen, card_gen)
at an installed model in one click — compile stays where it is, because compile writes the vault
and belongs on the strongest model you have. Structured generations are
schema-constrained at the decoder on providers that support `response_format` (Ollama, LiteLLM,
OpenRouter); others fall back to forced tool calls automatically.

For OpenRouter, use the `openrouter:` prefix and put your key in `OPENROUTER_API_KEY`: `"grader":
{ "model": "openrouter:deepseek/deepseek-chat" }`. The endpoint is pinned, so there is no base URL
to set. Route it through `openai:` instead and three things stop recognising the setup — catalog
validation on save, the free-model chips in the models dialog, and the first-run presence check —
and it spends the single `OPENAI_COMPAT_BASE_URL` slot that a genuinely custom endpoint needs.
Groq is the same shape: `groq:` plus `GROQ_API_KEY`.

The `openai:` route is for an endpoint with no prefix of its own — Nous Portal
(`https://inference-api.nousresearch.com/v1`), a self-hosted server, anything whose base URL comes
from its own docs. Set `OPENAI_COMPAT_BASE_URL` and, if it wants one, `OPENAI_COMPAT_API_KEY`. An
`openai:` role with no `OPENAI_COMPAT_BASE_URL` fails at call time with a message naming the
variable — there is no localhost fallback to guess wrong.

**LiteLLM (100+ providers through one endpoint).** The `openai:` route is also how a
[LiteLLM proxy](https://docs.litellm.ai/docs/simple_proxy) plugs in — no dedicated prefix needed,
because the proxy speaks exactly the wire this route already speaks. Run it, point the base URL
at it, and every provider LiteLLM knows (Gemini, GPT, Groq, Bedrock, Mistral, …) becomes a model
id here:

```bash
pip install 'litellm[proxy]'
export GEMINI_API_KEY=...            # whatever providers your config names
litellm --model gemini/gemini-2.5-flash --port 4000
# then, for myelin:
export OPENAI_COMPAT_BASE_URL=http://localhost:4000/v1
```

**Prompt caching** is one of the Anthropic-route settings the models dialog does not carry
(`models.<role>.effort` is the other). `cacheTtl` (`"5m"`, the wire default, or `"1h"`) lives in
`harness.config.json` only and takes a restart; `"1h"` costs more per cache write and survives a
learner who reads for twenty minutes between turns. The dialog's usage lines report the cache read
and write tokens it moves. Local and compat routes have no explicit cache and ignore it.

with roles like `"grader": { "model": "openai:gemini/gemini-2.5-flash" }`. A
[config.yaml](https://docs.litellm.ai/docs/proxy/configs) serves several models from the one
port, so different roles can ride different upstream providers through the same base URL. If the
proxy sets a master key, put it in `OPENAI_COMPAT_API_KEY`. LiteLLM stays an external process you
run — it is not a dependency of this app.

<details>
<summary><b>Keeping a LiteLLM proxy running (docker compose)</b></summary>

```yaml
# litellm/compose.yaml
services:
  litellm:
    image: ghcr.io/berriai/litellm:main-stable
    ports: ["4000:4000"]
    volumes: ["./config.yaml:/app/config.yaml"]
    environment:
      GEMINI_API_KEY: ${GEMINI_API_KEY}
    command: ["--config", "/app/config.yaml", "--port", "4000"]
    restart: unless-stopped
```

```yaml
# litellm/config.yaml — one entry per model id you want to expose
model_list:
  - model_name: gemini/gemini-2.5-flash
    litellm_params:
      model: gemini/gemini-2.5-flash
```

`docker compose up -d`, then `OPENAI_COMPAT_BASE_URL=http://localhost:4000/v1`.
</details>

Recommended split for mixing: keep `tutor` and `compile` on Claude (they need the strongest
reasoning and tool use); route `grader`, `quiz_gen`, `card_gen` to a cheap OpenAI-compatible or
local model — higher-volume, lower-stakes calls a good small model handles fine.

### Per-role sampling (local models)

Any role can carry a `sampler` block — decoding knobs sent to OpenAI-compatible endpoints
(`ollama:` and `openai:` routes) as `top_p` / `top_k` / `min_p` / `seed` / `stop` /
`repetition_penalty` / `frequency_penalty` / `presence_penalty`. Endpoints ignore knobs they
don't support, and Anthropic-routed roles ignore the whole block — it exists because a 7-9B
local model often needs taming that a hosted Claude does not. For a qwen-style model, `topK`
and `minP` are the levers that cut rambling and choice-list loops:

```json
"grader": {
  "model": "ollama:qwen3:8b",
  "sampler": { "topP": 0.95, "topK": 20, "minP": 0.05, "repetitionPenalty": 1.05 }
}
```

The block applies to every request that role makes; requests keep their existing `temperature`
and `effort` handling unchanged.

### How small a model can go

The tutor runs one loop: the model picks the next topic, drives the tools, stages the block and
records the evidence. That asks a lot, and an 8-14B model will struggle with it — expect dropped
`record_evidence` calls, blocks written as prose instead of staged as tools, and tool arguments
that truncate mid-JSON. None of that kills the turn (a malformed call is answered and retried, and
a turn that fails still says what happened), but it does make for a worse lesson. Put the tutor
role on the strongest model you can reach and keep the small ones for `grader` and `card_gen`,
whose calls are single schema-constrained generations.

To see how the app behaves against a bad model without a GPU, `npm run weak:model` starts a
deliberately weak fake on the same wire — fenced-JSON, truncation, and prose-refusal cycles, plus
a `WEAK_MODE=reject-rf` variant that refuses `response_format` so the forced-tool fallback
engages. Point the app at it with `OPENAI_COMPAT_BASE_URL=http://127.0.0.1:4901/v1` and the model
id `openai:weak-7b`.

### When a conversation outgrows the context window

Two layers keep a long thread inside the model's window, and both apply to the **model's view
only** — the saved transcript, the client, and grading always see every word.

**The history diet** shrinks what each turn costs: a graded block's submission collapses to a
verdict line once the turn moves on, a page body or search result older than two turns becomes a
one-line stub, and an attachment from an earlier message becomes `[image attached earlier: …]`.

**Compaction** bounds how many turns there are. Once the estimated history crosses its budget, the
oldest turns are replaced by a summary written by the `compile` role — what was taught, what the
student did and how it graded, what was left unfinished. The last six turns are never summarized,
cuts only happen at turn boundaries, and the summary tells the tutor to trust `get_student_state`
and the pages over its own precis.

Summaries are written **once and stored** under `vault/.harness/compaction/<thread>.json`, then
replayed byte-for-byte on every later turn. That is not an optimization detail — the prompt cache
is a prefix match, so a summary recomputed each turn would invalidate the cache on every request
and cost more than the overflow it prevents. Blocks are append-only for the same reason: adding a
second one leaves the first one's bytes alone.

The budget is `models.tutor.contextTokens` minus 16k of headroom for the system prompt and the
answer, or 48k tokens when no window is declared — roughly fifty turns, so an ordinary sitting
never reaches it. Declare the tutor's window if your model's is smaller than 64k — in the models
dialog beside the model id, or as `contextTokens` on the role in `harness.config.json`. Compaction
logs one line when it fires (`[compaction] thread …`); if the summarizing call fails, a mechanical
summary naming the topics and verdicts is stored instead, because a thread being saved from
overflow is the wrong moment to fail the turn.

<details>
<summary><b>Ollama caveats: context length and leaked chat-template tokens</b></summary>

Ollama's runtime default context window is 4096 tokens regardless of what the model supports —
too small for this harness's prompts. Raise it on the Ollama service:
`OLLAMA_CONTEXT_LENGTH=32768` (systemd: `systemctl --user edit ollama`, add
`Environment=OLLAMA_CONTEXT_LENGTH=32768` under `[Service]`, restart). `OLLAMA_BASE_URL`
overrides the default `http://localhost:11434/v1`.

A degenerate local model can echo raw ChatML control tokens (`<|im_start|>assistant`, …) as
literal chat text; the harness scrubs these at render (`scrubModelArtifacts` in
`src/client/lib/panelBus.ts`).
</details>

## Desktop app

`npm run dist` produces a single downloadable file — an AppImage on Linux, a dmg on macOS, an NSIS
installer on Windows — that runs with nothing installed and no config to write. It bundles both
repos: the harness serves its own built client, and Engram rides along as an unpacked resource
spawned over stdio exactly as in development.

```bash
npm run dist            # build:all + bundle:engram + electron-builder
npm run desktop         # same shell against the dev tree, no packaging
```

The renderer is a plain web client — no preload, no node integration, `sandbox: true` — because it
talks to the local server over HTTP like any browser would.

<details>
<summary><b>Packaging decisions that were each a bug before they were a comment</b></summary>

- **One app instance** (`electron/singleInstance.mjs`): `app.requestSingleInstanceLock()`, and the
  second launch quits before it starts a server. Its only visible effect is the first window
  coming forward. Without it the second copy booted its own server and its own Engram against the
  same vault.

- **`ELECTRON_RUN_AS_NODE=1` on the Engram child** (`src/server/mcp.ts`): inside the packaged
  app, `process.execPath` is the Electron binary — spawning it plainly opens a second app window.
- **Engram is copied in an `afterPack` hook**, not `extraResources`: electron-builder strips
  `node_modules` from extra resources, and the shipped server imports
  `@modelcontextprotocol/sdk` at runtime — the extraResources version packaged cleanly, launched,
  and died with `ERR_MODULE_NOT_FOUND`. It also lives outside the asar archive because Node
  cannot spawn a script from inside one.
- **`scripts/bundle-engram.mjs` installs runtime deps from the lockfile** rather than copying
  the dev checkout's `node_modules` — copy-then-prune left typescript, vitest and rollup in the
  download.

`tests/packaging.test.ts` pins all three as static checks, so a config edit that would
reintroduce one fails in seconds instead of at the end of a 230MB build.

**Not yet done:** no code signing or notarization, no auto-update channel. The icon lives in
`build/` (`icon.svg` is the source; re-render `icon.png` with
`rsvg-convert -w 1024 -h 1024 build/icon.svg -o build/icon.png`). Only the Linux AppImage has been
built and launched here; the mac and win installers are built by CI and have not been launched.
</details>

## Running from source

**Dev** (two processes, hot reload):
```bash
npm run dev:server   # Backend on :4820; restarts automatically when imported source files change
npm run dev:client   # Vite on :5173; browser updates automatically when client files change
```
Open **http://localhost:5173** while developing. Vite proxies `/api` to the backend on :4820.
The :4820 page serves the last production build and does not hot-reload.
Backend edits restart the server and can interrupt an in-flight request; resend it after restart.

**Production-ish** (single machine, no reload):
```bash
npm run build                       # vite build -> dist/
npm start                           # the backend, :4820
npx vite preview --port 4173        # serves dist/; inherits the /api proxy
```

**As a systemd user service:**
```bash
cp systemd/myelin.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now myelin
```

### The coding sandbox

**Code exercises work out of the box.** The harness ships a built-in sandbox (`src/server/gap/`):
an exercise ladder plus a grader. The starter pattern page is seeded at boot, and the Library's
*Practice* section lists each pattern you've touched with an owned/rented/new badge derived from
the student model — the factory demo stays out of sight until the tutor assigns it or you ask
for it.

**Untrusted code never runs on your machine directly.** The code a learner writes, a model authors
as a "reference solution", or a repo you add contains is all treated as hostile. It runs behind one
of two boundaries (`src/server/gap/sandbox/`), and nothing runs when neither is available:

| Runtimes | Where they run | Needs |
|---|---|---|
| JavaScript exercises, `node` programs | QuickJS compiled to WebAssembly, in a throwaway child process | nothing |
| `python3` programs, repo-mining qualification of Python functions | CPython compiled to WASI, on an in-memory filesystem | `npm run bundle:python-wasi` (runs automatically before tests and `npm run dist`; downloads a pinned, SHA-256-checked 40 MB build) |
| `bash`, `ruby`, `sqlite`, `typescript`, `c`, `rust`, `cuda`, `go`, `java` | A hardened Docker container: no network, read-only filesystem, no capabilities, memory/process caps | Docker running, and the image pulled (the runtime's status names the exact `docker pull`) |

Inside the WebAssembly sandboxes the code has no network, no files outside its own in-memory
scratch space, no environment variables (so no API keys), and cannot start a process; memory and
time are capped, and a runaway program is killed. Two limits come with that: **Python is the
standard library only** (no numpy, ctypes, zlib, sqlite3 or asyncio — an exercise that needs them
fails verification rather than running somewhere less safe) and `node` programs get `fs`
(stdin/stdout), `readline`, `util` and `os`, not the full module set; JavaScript runs on an
interpreter (QuickJS), so it is slower than node and recursion stops at roughly 2,000 frames. A runtime whose boundary is
missing — bash without Docker, on any OS — is shown as unavailable with the reason; it is never
run directly instead. An OS-level sandbox that would let those runtimes run without Docker is
planned, not shipped. Live-service environments (redis, postgres) are unavailable for now: the
sandbox has no network for the program to reach them.

The boundary is the sandbox, not a click. Exercises the tutor generates and functions mined from a
repo ("Add repo" in Library; `src/server/gap/mineRepo.ts`) are verified by mechanical gates inside
the sandbox and, if they pass, served immediately — there is no approval step. The tutor UI is the
one place to learn — the sandbox only serves ladders and runs tests for it.

## Tests

```bash
npx tsc --noEmit    # typecheck
npx vitest run      # 900+ unit + integration tests (incl. seeded fuzz suites)
npm run e2e         # Playwright, 8 specs against a scripted model
npm run eval        # only the harness evals (also part of `npx vitest run`)
```

The e2e suite spins up the real backend and a real Engram server (fake embeddings, disposable
fixture vaults) with the tutor replaced by a scripted model, then drives the built SPA with a real
browser: the full tutor loop (quick_check → grade → evidence on disk), the whole coding flow
(predict gate → editor → real tests → evidence), the exercise Help tab, the contextual graph,
diagram labelling (an entity-escaped
SVG, coincident pins, and a duplicate label — the three shapes a live tutor actually produced),
and video ingest (a fake `yt-dlp` serves captions with no network). On a machine that ships a pinned Chromium:
`PLAYWRIGHT_CHROMIUM_PATH=/opt/pw-browsers/chromium npm run e2e`.

### Harness evals

`npx vitest run` includes `tests/evals/`, a suite that drives the real server (chat route, session,
grading, evidence guard, tool loop, Anthropic adapter and a real Engram child on a temp vault)
against `tests/evals/anthropicSim.ts`, a local stand-in for the Anthropic Messages API that
validates every request the way the provider does and answers 400 with the provider's wording.
Scenarios assert on outcomes: the stream, the persisted thread, Engram's student file. They run
offline, in a few seconds, with no secrets. `npm run eval` runs only that directory.

| Scenario | Guards |
|---|---|
| E1 | three chat turns with thinking replay the persisted thread; replies keep their signatures |
| E2, E2b | one response interleaving thinking and programmatic web search, then a client tool or a block, continues the loop and the resubmit (bug d) |
| E3 | a graded quick_check: the guard refuses an unearned evidence kind, Engram's student file moves |
| E4 | legacy ai@6 threads (nested signatures, `dynamic-tool` parts, failed-note turns) and a reasoning part with no signature replay cleanly (bugs a, b) |
| E5 | an openai-compat turn's unsigned reasoning, then a Claude turn, then a block answered after the switch |
| E6 | grader, card_gen and compaction on models that refuse a forced `tool_choice` succeed through the fallback (bug c) |
| E7 | Start fresh: archive, carry-over, and a fresh transcript whose system prompt carries it |
| E8 | a long thread compacts once, stays under budget, and replays the stored block unchanged |
| E9 | consecutive turns send identical tools and system with `cache_control` on the expected blocks, and the second reads the first's prefix |
| E10 | a block left unanswered when the learner moves on: the next turns are answered, and the tutor is told the block was skipped |
| E11 | a block staged on a near-miss `pageSlug` (`arith-basics` for `arith`): the evidence the HARNESS note asks for is accepted and the page moves |
| E12 | evidence verified by result: a refused-only `record_evidence` is nudged with the exact slug and kind; still unspent after the nudge, it is logged and the learner is told the answer wasn't recorded |
| E13 | one step mixing `read_page` with a `quick_check`: the read runs before the halt, and the learner's answer resubmit is legal and recorded |
| E14 | the client's post-turn PUT after a turn that swept a stranded block keeps the server's grade, so the next turn does not grade and credit it again |
| E15 | grading reads a block's input from the server's staged-block ledger: a block it never staged is not graded, and a rewritten `expected` answer is graded against the staged one |

**What the simulator refuses.** An unknown field or an empty content array or text block; a first
message that is not the user's; a `tool_use` without a `tool_result` first in the next user message
(and the reverse); a `thinking` block whose signature the simulator did not issue for that text and
model, or a forged `redacted_thinking` payload; any assistant message of the in-flight tool loop
(after the last user message that holds more than tool results) that is not the provider's response
block for block — thinking, `server_tool_use`, `web_search_tool_result`, `code_execution_tool_result`
and `caller` fields included — and a last assistant message that sends altered thinking; more than
four `cache_control` breakpoints, or one on thinking; `tool_use` history with no `tools` declared; a
final assistant message (prefill); and, for the models configured as refusing, a forced
`tool_choice`. Earlier turns may omit their thinking, as the real API allows. A request the script
does not cover is answered 400 and logged, and `sim.assertClean()` fails the scenario.

**Known failures.** When a scenario reproduces a bug nobody has fixed yet, mark it `it.fails` and put a
pin test next to it that fails if the scenario breaks for any reason other than that exact
provider 400, so a typo in a script cannot hide behind `it.fails`. When the fix lands, change
`it.fails` to `it` and delete the pin. (E2, E2b and E10 started this way; all three pass now.)

**Adding a scenario.** Create `tests/evals/<name>.eval.test.ts`. In `beforeAll`, `createWorld()` (one
Engram child and temp vault per file); in a test, `const s = await world.scenario({ models: {...} }).start()`,
script the provider with `s.sim.script(reply([thinking('…'), text('…'), toolUse(…)]), …)` (also
`webSearch`, `programmaticSearch`, `redacted`; `when: forcing(tool)` / `offering(tool)` routes a
turn to a structured call), drive it with `s.send(text)` and `s.answer(toolCallId, output)`, assert
on the result and `s.thread()`, `s.student()`, `s.sim.served`, and finish with `s.sim.assertClean()`.
To reproduce a stored shape, run real turns and rewrite what they persisted (see E4), so signatures
and ids are ones the simulator issued.

**Live tier (opt-in).** `ANTHROPIC_API_KEY=… npm run eval:live` runs the shapes of E1, E2 and E3
against the real API for `EVAL_LIVE_MODELS` (default `claude-sonnet-5,claude-sonnet-5-6`), with the
tutor at `low` effort. It is skipped without a key and is not part of `npx vitest run` or CI. A
scheduled run would need an `ANTHROPIC_API_KEY` repository secret, which is not set up.

**CI** runs on every push: typecheck and the client component suite unconditionally; the
integration and e2e suites run whenever the engram repo can be checked out beside this one —
automatic when it's public (forks included), or via a `ENGRAM_CI_TOKEN` fine-grained PAT
secret if it's private. When neither works, CI stays green on the ungated steps and prints a
warning saying why.

## The evidence model, in six lines

1. Mastery levels: `unseen → exposed → practicing → mastered` — they change **only** through
   `record_evidence`, never by presenting material, never promoted from mere recall.
2. Mastery **decays**: `mastered` needs reinforcement within 45 days, `practicing` within 21,
   rubric evidence within 14, or the *effective* level drops a rung (raw level kept for history).
3. Evidence kinds: `exposed`, `explained-correctly`, `applied-correctly`, `rubric-passed` (a
   model's rubric judgment on produced work — its own kind, so it never launders into applied
   evidence), `struggled`, `misconception` (with a note) — and a machine check outranks a
   model's opinion. The tutor cannot record `explained-correctly`, `applied-correctly` or
   `rubric-passed` for a page unless this turn's grading for that page earned exactly that kind
   (a model-grader's verdict counts for `explained-correctly`; each grade pays for one record).
   An explanation typed in chat is not graded: the tutor stages a `quick_check` so it can be.
4. Anki reviews have a ceiling: a review maps to `exposed`, which never promotes — and, because an
   `exposed` that raises no level counts as an encounter rather than a confirmation, never resets
   the decay clock either, so a flashcard streak buys a `practicing` page no extra days. A lapse
   maps to `struggled`. Flashcards alone can never mint `applied-correctly`.
5. The guardrail checks what *landed*, not what was called. Each grade earns credits (page and
   kind), and a credit is spent only when Engram accepts the matching `record_evidence`. Credits
   still unspent when the tutor finishes (a refused call, a failed one, none) get one nudge naming
   the exact page and kind; if they are still unspent the turn says so to the learner, in the
   transcript, and logs to `vault/.harness/guardrail.log`. Grades are keyed by the *repaired* page
   slug (a near-miss like `arith-basics` becomes `arith`), the same repair `record_evidence` gets.
   Grading never reads a block's input from the client: the server records every block it stages
   in `vault/.harness/staged-blocks.json` and grades from that record, taking only the learner's
   answer from the request. A block the ledger doesn't hold is not graded (and is logged), and a
   block already graded is not graded again. On first boot after upgrading, blocks already in
   saved threads are seeded into the ledger once, so they are trusted exactly as before; a block
   added to a thread file afterwards is not.
6. A page climbs **at most one rung per UTC day**, enforced by Engram for every writer. Further
   positive evidence the same day is recorded but leaves the level alone, and the tool result says
   so (`promotionDeferred`), so the tutor never announces a level change that did not happen.
   The background compile agent holds no evidence tool at all: reads, `link_pages` and a
   `write_page` that can only create new pages.
