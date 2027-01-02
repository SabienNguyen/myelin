import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import cron from 'node-cron';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configSource, loadConfig } from './config.js';
import { applyCredentials, credentialsPath } from './credentials.js';
import { applySettings } from './settings.js';
import { buildSetupRoutes, needsApiKey } from './setupRoutes.js';
import { buildCodexRoutes } from './codexRoutes.js';
import { buildAsideRoute } from './asideRoute.js';
import { CodexConnection } from './codexConnection.js';
import { modelRouteFor } from './models.js';
import { buildStaticRoutes } from './staticRoutes.js';
import { Engram, EngramVaultLockedError, ENGRAM_VAULT_LOCKED_EXIT } from './mcp.js';
import { buildRestRoutes } from './restRoutes.js';
import { buildChatRoute } from './chatRoute.js';
import { buildIngestRoutes } from './ingestRoutes.js';
import { buildBuiltinGapRoutes } from './gap/service.js';
import { compileGenerate } from './gap/generateSeam.js';
import { buildGapHelpRoute } from './gapHelp.js';
import { seedPatternPages } from './seedPatternPages.js';
import { startScheduler } from './scheduler.js';
import { AnkiClient } from './anki/client.js';
import { syncInbound, backlogDays } from './anki/inbound.js';
import { ankiOutboundTick } from './anki/outbound.js';
import { ensureCompileDrain, sweepInterruptedConversions } from './ingest.js';
import { sendNotification } from './notify.js';
import { atomicWrite } from './atomicWrite.js';
import { localOnly } from './localOnly.js';
import type { HarnessConfig } from './config.js';

const cfg = loadConfig();
// Config merge order: defaults < harness.config.json (both inside loadConfig) < settings.json —
// what the app's own UI saved is the most recent intent, so it wins. Exception, for the provider
// env group only: a REAL environment variable set at process start beats the saved value, the same
// rule applyCredentials enforces for ANTHROPIC_API_KEY.
applySettings(cfg);

// preflight's explanation for a missing engram entry point, kept so a degraded boot can hand it to
// the UI: in the desktop packaging the terminal it was printed to belongs to nobody.
let engramEntryHelp: string | null = null;

/**
 * Boot preflight. Everything a first run needs that can be done without asking, done — and
 * everything it needs that CANNOT be defaulted, said out loud before the server starts serving.
 *
 * The old first-run experience was a zod error listing fifteen missing config fields. This prints
 * what it resolved and what is still missing, in the order a person would need to act on it.
 */
function preflight(): void {
  const src = configSource();
  console.log(src.found ? `config: ${src.path}` : `config: none found at ${src.path} — using defaults`);

  mkdirSync(join(cfg.vault, 'pages'), { recursive: true }); // a fresh vault is just an empty dir
  console.log(`vault:  ${cfg.vault}`);

  // The MCP server is spawned lazily by Engram.connect, and a missing entry point surfaces
  // there as an opaque transport error, so name it here where the fix is obvious.
  const entry = cfg.engram.args[cfg.engram.args.length - 1];
  if (!entry || !existsSync(entry)) {
    engramEntryHelp = `Cannot find the Engram MCP server at:\n  ${entry}\n`
      + 'Fix by any one of: installing it as a dependency, putting a `engram` checkout beside '
      + 'this one, setting ENGRAM_ENTRY, or setting `engram.command`/`args` in '
      + 'harness.config.json.';
    console.error(`\n${engramEntryHelp}\n`);
  } else {
    console.log(`memory: ${cfg.engram.command} ${cfg.engram.args.join(' ')}`);
  }

  const roles = needsApiKey(cfg);
  if (roles.length && !process.env.ANTHROPIC_API_KEY) {
    console.error(`\nNo ANTHROPIC_API_KEY. These roles need one: ${roles.join(', ')}.\n`
      + `Enter it in the app (it saves to ${credentialsPath()}) or export it before starting.\n`);
  }
  const routed = Object.entries(cfg.models).filter(([, r]) => modelRouteFor(r.model) === 'openrouter').map(([role]) => role);
  if (routed.length && !process.env.OPENROUTER_API_KEY) {
    console.error(`\nNo OPENROUTER_API_KEY. These roles need one: ${routed.join(', ')}.\n`
      + 'A free key from https://openrouter.ai/settings/keys is enough. Enter it in the app or '
      + 'export it before starting.\n');
  }
}

applyCredentials(); // saved key -> env, before anything constructs a model. The env always wins.
preflight();

// A connect failure used to throw right here — eighty lines before serve() — so the setup UI that
// exists to explain a missing engram never got a port to bind to, and the whole explanation went to
// a terminal the desktop packaging does not have. Boot degraded instead: bind, serve setup, and say
// why at every route that would need the client.
let connected: Engram | null = null;
let engramFailure: string | null = null;
try {
  connected = await Engram.connect(cfg);
} catch (e) {
  if (e instanceof EngramVaultLockedError) {
    // Not a degraded boot. The other Myelin holding this vault is a running, healthy app, and a
    // second server that serves a setup page beside it would only look like a broken twin of it.
    // Say who holds the vault and stop. In the desktop app this server runs inside the shell, where
    // process.exit would close the app with nothing on screen, so rethrow: electron/main.mjs shows
    // the message in its boot-failure window. As a plain process, exit with Engram's own status so
    // systemd (RestartPreventExitStatus) does not restart it into the same wall.
    console.error(`\n${e.message}\n`);
    if (process.versions.electron) throw e;
    process.exit(ENGRAM_VAULT_LOCKED_EXIT);
  }
  engramFailure = `The memory server (engram) did not start: ${e instanceof Error ? e.message : String(e)}`
    + (engramEntryHelp ? `\n\n${engramEntryHelp}` : '');
  console.error(`\n${engramFailure}\n`);
}
const lw = connected; // const, so `if (lw)` narrows it inside the closures below

const anki = new AnkiClient();
sweepInterruptedConversions(cfg.vault); // restarts orphan in-flight conversions — mark them honestly
if (lw) {
  // I3: seed the sandbox's ladder patterns as vault pages (idempotent, mechanical content — see
  // seedPatternPages.ts for the single-writer rationale). Unconditional now that the sandbox ships
  // built-in: there is always at least one ladder to give a page to.
  await seedPatternPages(lw, cfg);
  startScheduler(lw, cfg);
  // Drain any chapters left 'pending' from a previous run (e.g. converted but not yet compiled
  // before a restart) — no button press required.
  if (cfg.autoCompile !== false) ensureCompileDrain(lw, cfg);
}

// ISO 8601 week key (e.g. "2026-W28") — used to nudge about an Anki backlog at most once/week,
// sharing the same once-per-event ledger file the daily digest scheduler writes to.
function isoWeekKey(d: Date): string {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((date.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

const notifyLedgerPath = join(cfg.vault, '.harness', 'notify.json');
function loadNotifyLedger(): Record<string, true> {
  if (!existsSync(notifyLedgerPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(notifyLedgerPath, 'utf8'));
    // Shared notify.json (scheduler.ts writes it too): a crash mid-write truncates it, and this
    // dedup ledger is losslessly resettable — degrade rather than throw into the anki-backlog tick.
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function saveNotifyLedger(ledger: Record<string, true>): void {
  atomicWrite(notifyLedgerPath, JSON.stringify(ledger));
}

// Exported so a test can drive it with fake lw/anki/cfg instead of importing this whole boot
// script (which spawns Engram and binds a port as a side effect of module load).
export async function runAnkiTick(lw: Engram, anki: AnkiClient, cfg: HarnessConfig): Promise<void> {
  await syncInbound(lw, anki, cfg).catch(console.error);
  // `syncOutbound` had no production caller for months (H8 in the audit): nothing ever called it,
  // so `anki-map.json` was never written and the "two-way" sync never pushed a card. Both halves
  // go through `withAnkiLedger` internally, so calling this right after inbound resolves — same
  // tick, same mutex — is safe ordering, not a race.
  await ankiOutboundTick(lw, anki, cfg).catch(console.error);
  const up = await anki.isUp();
  const days = backlogDays(cfg.vault);
  // Never synced is Infinity, and a learner who has never used Anki has no backlog to nudge about —
  // the same rule /api/status applies to its badge.
  if (up || !Number.isFinite(days) || days <= cfg.schedule.ankiBacklogNudgeDays) return;
  const key = `anki|backlog|${isoWeekKey(new Date())}`;
  const ledger = loadNotifyLedger();
  if (ledger[key]) return;
  // Ledger only on delivery — a headless boot's failed notify-send must retry next tick.
  if (await sendNotification('Myelin', 'Anki reviews are piling up — open Anki to catch up.')) {
    ledger[key] = true;
    saveNotifyLedger(ledger);
  }
}

if (lw) {
  cron.schedule(`*/${cfg.schedule.ankiSyncMinutes} * * * *`, () => runAnkiTick(lw, anki, cfg), { noOverlap: true });
  runAnkiTick(lw, anki, cfg).catch(console.error); // once at boot
}

const app = new Hono();
// First, so nothing below is reachable from another site's page — see localOnly.ts.
app.use('*', localOnly());
// `tutor` is deliberately NOT in this snapshot — restRoutes reads it from cfg per request, so the
// status badge always names what the app is actually using.
if (lw) {
  app.route('/', buildRestRoutes(lw, cfg, {
    student: cfg.student, autoCompile: cfg.autoCompile,
  }, anki));
  app.route('/', buildChatRoute(lw, cfg));
  app.route('/', buildIngestRoutes(lw, cfg));
}
// The coding sandbox runs in-process — no external sidecar to route to (see docs/superpowers/
// plans/2026-07-20-gap-integration.md for the retired external design).
app.route('/', buildBuiltinGapRoutes({
  vault: cfg.vault,
  generate: compileGenerate(cfg),
  modelName: cfg.models.compile.model,
}));
if (lw) app.route('/', buildGapHelpRoute(lw, cfg));
// First-run readiness + the one thing a first run must supply. Mounted last so it is reachable
// even if a feature route above is disabled.
app.route('/', buildSetupRoutes(cfg));
// Codex/ChatGPT subscription sign-in (auth-only for now; no model routing yet).
const codexConnection = new CodexConnection();
app.route('/', buildCodexRoutes(codexConnection));
process.on('exit', () => { void codexConnection.close(); });
// Inline asides: a separate small model call, not a chat turn — mounted unconditionally (like
// the codex routes above) so it 502s with a clear reason on a degraded boot instead of falling
// through to the /api/* catch-all's generic engram-down message.
app.route('/', buildAsideRoute(lw, cfg));
// Whether the memory server came up, and if not, the same words the terminal got. 200 either way:
// a probe that cannot be read is no better than the console line this replaces.
app.get('/api/engram', (c) => c.json({ ok: !engramFailure, error: engramFailure }));
// Degraded boot: the engram-backed routes above were never mounted, so answer every one of them
// with the reason instead of the SPA fallback's index.html. Closes over the message only — there is
// no client here to be null.
if (engramFailure) app.all('/api/*', (c) => c.json({ error: engramFailure }, 503));
// Built client last of all, because its SPA fallback answers everything that did not match an API
// route above. Absent in dev (Vite owns the client then) — see staticRoutes.ts.
const staticFiles = buildStaticRoutes();
if (staticFiles.found) app.route('/', staticFiles.app);
// Loopback only. This app has no auth and /api/gap/run executes arbitrary code the model
// generates — binding 0.0.0.0 (the @hono/node-server default) put that RCE on every interface,
// reachable from anything else on the LAN or a shared network. Never widen this without adding
// auth first.
serve({ fetch: app.fetch, port: cfg.port, hostname: '127.0.0.1' });
console.log(staticFiles.found
  ? `Myelin is running — open http://127.0.0.1:${cfg.port}`
  : `myelin API on 127.0.0.1:${cfg.port} (no built client; run \`npm run dev:client\`)`);
if (engramFailure) console.error('Running without memory: setup is reachable, everything else answers 503.');
