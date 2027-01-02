import { readFileSync } from 'node:fs';
import { glob } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  spawnMcpServer, type LoopTool, type McpConnection, type McpToolResult,
} from './llm/index.js';
import type { HarnessConfig } from './config.js';
import { invalidateGraphCache } from './graphCache.js';

// Thrown by Engram.call() when engram's own tool handler reports isError — a page-not-found, a
// bad slug, any ordinary tool-level failure. INCIDENT: TRANSPORT_ERROR used to match on 'closed'
// alone, and an error like `engram read_page: page not found: closed-loop-control` contains
// "closed" as part of the SLUG, not the transport. withRespawn treated every such vault miss as a
// dead child, respawned engram, and clobbered `this.client` with the fresh process without closing
// the live one — a leaked child process per ordinary miss. Tagging tool-result errors with this
// class, and checking `instanceof` before the regex, keeps a miss from ever reading as a transport
// death regardless of what words the miss happens to contain.
export class EngramToolError extends Error {}

// Matches only the client's OWN transport-shaped rejections (mcpClient.ts): every real rejection
// it produces is prefixed "mcp transport closed: …" (see the `^mcp transport` branch), plus the
// raw EPIPE/ECONNRESET a dying child's stdio can surface. Deliberately narrow — see the
// EngramToolError comment above for why a broad substring match here is unsafe.
const TRANSPORT_ERROR = /^mcp transport|EPIPE|ECONNRESET/i;

export function isTransportError(e: unknown): boolean {
  if (e instanceof EngramToolError) return false;
  const msg = e instanceof Error ? e.message : String(e);
  return TRANSPORT_ERROR.test(msg);
}

// Engram tools whose handlers only READ (ctx.snapshot()/store.read*/listRaw — verified against
// engram's graphTools.ts/teachTools.ts registrations), marked `parallel` so a step that fans out
// several of them runs them concurrently (loop.ts). The invariant: read-only ⇒ no vault or
// student-file mutation ⇒ safe to interleave over the stdio client's concurrent request map.
// Everything that writes — write_page, link_pages, unlink_pages, create_path (writePathDoc),
// record_evidence (mastery/evidence log) — stays OFF this list and keeps strict sequencing:
// interleaved vault writes could corrupt each other. A new engram tool defaults to sequential
// until someone reads its handler and adds it here.
const READ_ONLY_ENGRAM_TOOLS = new Set([
  'list_pages', 'search', 'read_page',            // graph queries: snapshot only
  'compile_source',                               // reads a raw file + snapshot; the writes happen via write_page later
  'list_paths', 'read_path',                      // path docs: listPathDocs/readPathDoc
  'get_student_state', 'next_lessons', 'find_analogies', 'working_set', // student reads: readStudent + snapshot
  'author_affinity',                               // reads snapshot + student state only, no writes
]);

export interface SearchHit { slug: string; title: string; status?: string; score: number }

// Engram's `search` tool used to return a bare SearchHit[]. It now returns
// `{ results: SearchHit[], note?: string }`, with `note` set when embeddings were unavailable and
// the results fell back to a weaker match (engram graphTools.ts). Older sibling checkouts —
// config.ts accepts any checkout on the sibling path, not a pinned version — still return the bare
// array, so both consumers here must accept either shape rather than assume the newer one.
export function searchHits(res: unknown): SearchHit[] {
  if (Array.isArray(res)) return res as SearchHit[];
  if (res && typeof res === 'object' && Array.isArray((res as { results?: unknown }).results)) {
    return (res as { results: SearchHit[] }).results;
  }
  return [];
}

export function searchNote(res: unknown): string | undefined {
  if (res && typeof res === 'object' && typeof (res as { note?: unknown }).note === 'string') {
    return (res as { note: string }).note;
  }
  return undefined;
}

// Engram's exit status when another Engram already holds the vault (VAULT_LOCKED_EXIT_CODE in
// engram's src/vault/vaultLock.ts; documented in engram's README, "One Engram per vault"). A number,
// not a message, because the wording is Engram's to change and this match must survive it.
export const ENGRAM_VAULT_LOCKED_EXIT = 75;

// Two Engrams on one vault overwrite each other's student evidence, so Engram refuses to be the
// second one and exits ENGRAM_VAULT_LOCKED_EXIT. Without this the only thing that reached the
// learner was the client's `mcp transport closed: server exited (code 75)`, which names neither the
// vault nor who holds it. Carries the holder's pid when the lockfile is readable (engram writes
// `<vault>/.index/engram.lock` as JSON; reading it is harness-side read-only, the vault's
// pages/ and students/ stay Engram's alone). `code` lets a caller in another module — the Electron
// shell, which cannot import this class — recognise it without `instanceof`.
export class EngramVaultLockedError extends Error {
  readonly code = 'ENGRAM_VAULT_LOCKED';
  constructor(readonly vault: string, readonly holderPid: number | null, readonly lockfile: string) {
    super(
      `The vault ${vault} is already in use by another Engram${holderPid ? ` (pid ${holderPid})` : ''}. `
      + 'Only one Myelin can use a vault at a time: two of them overwrite each other\'s student evidence. '
      + 'Close the other Myelin (the desktop app, a dev server, or the service) and start this one again. '
      + `If nothing else is running, delete ${lockfile}.`,
    );
    this.name = 'EngramVaultLockedError';
  }
}

function asVaultLocked(vault: string, spawnError: unknown): EngramVaultLockedError | null {
  const msg = spawnError instanceof Error ? spawnError.message : String(spawnError);
  // mcpClient.ts's own wording for a child that died before answering `initialize`.
  const exited = /server exited \(code (\d+)\)/.exec(msg);
  if (!exited || Number(exited[1]) !== ENGRAM_VAULT_LOCKED_EXIT) return null;
  const lockfile = join(vault, '.index', 'engram.lock');
  let holderPid: number | null = null;
  try {
    const pid = (JSON.parse(readFileSync(lockfile, 'utf8')) as { pid?: unknown }).pid;
    if (Number.isInteger(pid)) holderPid = pid as number;
  } catch {
    // The holder may have released between its refusal and this read, or the file's format may have
    // moved on. The exit status already says what happened; the pid is a courtesy.
  }
  return new EngramVaultLockedError(vault, holderPid, lockfile);
}

export class Engram {
  // A respawn in flight, shared by every caller that hits the dead client at once. null when none.
  private respawning: Promise<McpConnection> | null = null;

  private constructor(private client: McpConnection, private cfg: HarnessConfig) {}

  static async connect(cfg: HarnessConfig): Promise<Engram> {
    return new Engram(await Engram.spawn(cfg), cfg);
  }

  private static async spawn(cfg: HarnessConfig): Promise<McpConnection> {
    try {
      return await Engram.launch(cfg);
    } catch (e) {
      throw asVaultLocked(cfg.vault, e) ?? e;
    }
  }

  private static launch(cfg: HarnessConfig): Promise<McpConnection> {
    return spawnMcpServer({
      command: cfg.engram.command,
      args: cfg.engram.args,
      env: {
        ...process.env as Record<string, string>,
        ENGRAM_VAULT: cfg.vault,
        ENGRAM_EMBEDDINGS: cfg.engram.embeddings,
        // Inside the desktop app, `process.execPath` — which config.ts's runnerFor uses to run a
        // compiled entry — is the Electron binary, and launching it plainly would open a second
        // app window instead of a Node process. This makes it behave as Node. A no-op for a real
        // node binary, so it costs nothing to set unconditionally.
        ELECTRON_RUN_AS_NODE: '1',
      },
      onUncaughtError: (e) => console.error('[engram-mcp]', e),
    });
  }

  // ONE respawn policy shared by every client use (call(), tools(), and each tool's execute() —
  // see tools() below): try against the current client; on a transport-shaped error, respawn once
  // with a short backoff and retry against the fresh client. A second failure propagates — we
  // never loop respawning.
  private async withRespawn<T>(fn: (client: McpConnection) => Promise<T>): Promise<T> {
    try {
      return await fn(this.client);
    } catch (e) {
      if (!isTransportError(e)) throw e;
      return fn(await this.respawn());
    }
  }

  // Respawn the child, deduped: when the child dies mid-compile, all `concurrency` in-flight tool
  // calls hit the transport error at once. Without sharing, each one ran `this.client = await
  // spawn()` — spawning a fresh engram process per failed call and orphaning every one but the
  // last (never closed, a leaked child). A shared in-flight promise means one death → one respawn,
  // and every waiter retries against that same fresh client.
  private respawn(): Promise<McpConnection> {
    if (!this.respawning) {
      this.respawning = (async () => {
        await new Promise((r) => setTimeout(r, 100)); // short backoff
        // Close the dying client before swapping it out — otherwise its process leaks: nothing
        // else holds a reference to it once `this.client` is overwritten below.
        await this.client.close().catch(() => {});
        this.client = await Engram.spawn(this.cfg);
        return this.client;
      })().finally(() => { this.respawning = null; });
    }
    return this.respawning;
  }

  // Each tool's execute() goes through execTool, which resolves `this.client` at INVOCATION time
  // (not at fetch time) via withRespawn — so a toolset fetched once per compile/turn and handed
  // out widely (ingest.ts/session.ts do exactly that) keeps working across a mid-flight respawn
  // instead of calling into the dead child it was fetched from.
  async tools(): Promise<LoopTool[]> {
    const decls = await this.withRespawn((client) => client.listTools());
    return decls.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
      ...(READ_ONLY_ENGRAM_TOOLS.has(name) ? { parallel: true } : {}),
      execute: (args: unknown) => this.execTool(name, args),
    }));
  }

  // Graph-cache invalidation seam: every write_page call the harness itself makes reaches the
  // vault through exactly one of the two methods below (call() or execTool()) — both live on
  // this wrapper and both already know the tool name, so this is the single, least-invasive
  // place to hook invalidateGraphCache() rather than sprinkling it across every write_page call
  // site (seedPatternPages.ts calls lw.call('write_page', ...) directly; the
  // tutor-session and compile agent loops in session.ts/ingest.ts instead hand out the tools
  // from tools(), whose execute() is execTool() below — the model triggers write_page through
  // THAT path, not call()). Only invalidate on success: a rejected/erroring write never touched
  // the vault. External vault edits (e.g. a user editing Obsidian directly) aren't covered here
  // and fall through to the cache's own TTL — see graphCache.ts.
  private static invalidateIfWrite(name: string): void {
    // record_evidence invalidates too: graph nodes carry mastery (color, decay ring, ⚠
    // misconception marker) baked into the cached payload, so with write_page-only invalidation a
    // freshly recorded or freshly resolved misconception kept the stale marker for up to a TTL
    // plus a client poll (~90s measured in the lifecycle audit) — long enough for a learner to
    // repair a confusion and watch the graph keep accusing them of it.
    if (name === 'write_page' || name === 'record_evidence') invalidateGraphCache();
  }

  // Returns the FULL tools/call result object ({content, isError?}), which the loop serializes
  // whole into the model's tool_result — the same view the model had before the harness owned
  // this bridge, and the shape mcp.test.ts pins (raw.content[0].text).
  private execTool(name: string, args: unknown): Promise<McpToolResult> {
    return this.withRespawn(async (client) => {
      const result = await client.callTool(name, (args ?? {}) as Record<string, unknown>);
      Engram.invalidateIfWrite(name);
      return result;
    });
  }

  async call(name: string, args: Record<string, unknown>): Promise<any> {
    return this.withRespawn(async (client) => {
      const res = await client.callTool(name, args);
      const text = res.content[0]?.text ?? '';
      if (res.isError) throw new EngramToolError(`engram ${name}: ${text}`);
      const parsed = JSON.parse(text);
      Engram.invalidateIfWrite(name);
      return parsed;
    });
  }

  async listSlugs(): Promise<string[]> {
    const slugs: string[] = [];
    for await (const f of glob(join(this.cfg.vault, 'pages', '**/*.md'))) {
      slugs.push(basename(f, '.md')); // filenames only — never parse vault markdown here
    }
    return slugs.sort();
  }

  async close() { await this.client.close(); }
}
