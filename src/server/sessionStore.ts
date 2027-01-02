import { mkdirSync, readFileSync, appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './atomicWrite.js';
import { clearThreadBlocks } from './blockLedger.js';
import { dedupeById } from '../shared/messages.js';
import { PROVIDER_TURN } from '../shared/uiMessages.js';

const dir = (vault: string) => join(vault, '.harness', 'sessions');

/** Where a thread's messages live on disk. */
export function threadFile(vault: string, threadId: string): string {
  assertThreadId(threadId);
  return join(dir(vault), `${threadId}.json`);
}

// threadId is client-supplied and becomes a file name. Anything outside this
// allowlist (slashes, dots, empty, over-long) could escape .harness/sessions
// and violate the single-writer invariant — the harness may only write under
// vault/.harness/**.
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
export function assertThreadId(threadId: string) {
  if (!THREAD_ID.test(threadId)) {
    throw new Error(`invalid threadId ${JSON.stringify(threadId)}: must match ${THREAD_ID}`);
  }
}

/** asideRoute.ts persists a `data-aside` part on a message DIRECTLY (addPartToMessage below),
 *  outside the request that produced the message it anchors to. A later client save of that same
 *  message — built from a browser snapshot taken before the aside landed — carries no such part,
 *  and saveThread's ordinary "incoming replaces disk, same position" rule would silently drop it:
 *  the learner's aside answer would vanish the next time either tab saved. Parts are matched by
 *  their own `id`, not by position, so an aside added after the incoming copy was snapshotted is
 *  exactly the case this restores. */
function keepAsideParts(onDiskMsg: any, incomingMsg: any): any {
  const onDiskParts: any[] = Array.isArray(onDiskMsg?.parts) ? onDiskMsg.parts : [];
  const asideOnDisk = onDiskParts.filter((p) => p?.type === 'data-aside');
  if (asideOnDisk.length === 0) return incomingMsg;
  const incomingParts: any[] = Array.isArray(incomingMsg?.parts) ? incomingMsg.parts : [];
  const incomingAsideIds = new Set(
    incomingParts.filter((p) => p?.type === 'data-aside').map((p) => p?.id),
  );
  const missing = asideOnDisk.filter((p) => !incomingAsideIds.has(p?.id));
  if (missing.length === 0) return incomingMsg;
  return { ...incomingMsg, parts: [...incomingParts, ...missing] };
}

/** The server grades an answered block inside a turn and saves the grade with the thread; the
 *  client's copy of that message was snapshotted BEFORE the grade existed, and its post-turn PUT
 *  used to win the merge. A swept block (answered, ungraded, in an older message — the server
 *  cannot stream its grade to the client) then came back ungraded, so the next turn graded and
 *  credited the same answer again, one rung per day for as long as the client kept re-saving it.
 *  A tool part already graded on disk therefore stays the disk copy when the incoming copy of
 *  that part carries no grade. An `ungraded` verdict is not a grade: it is what the learner's
 *  retry deliberately clears. */
function keepGradedParts(onDiskMsg: any, incomingMsg: any): any {
  const onDiskParts: any[] = Array.isArray(onDiskMsg?.parts) ? onDiskMsg.parts : [];
  const graded = new Map<string, any>();
  for (const p of onDiskParts) {
    const v = p?.output?.grading?.verdict;
    if (typeof p?.toolCallId === 'string' && String(p.type).startsWith('tool-') && v && v !== 'ungraded') {
      graded.set(p.toolCallId, p);
    }
  }
  if (graded.size === 0 || !Array.isArray(incomingMsg?.parts)) return incomingMsg;
  let kept = false;
  const parts = incomingMsg.parts.map((p: any) => {
    const disk = typeof p?.toolCallId === 'string' ? graded.get(p.toolCallId) : undefined;
    if (!disk || p.output?.grading) return p;
    kept = true;
    return disk;
  });
  return kept ? { ...incomingMsg, parts } : incomingMsg;
}

// A deleted thread's message ids, kept after its file is gone. Without them a second tab still
// showing the conversation resurrects it: loadThread returns [] for the missing file, and that
// tab's next send or save writes the whole history back (unfiled, stance-less). Keyed by message
// id rather than thread id so a NEW conversation may reuse the id — 'default' is every fresh
// tab's thread, and tombstoning the id itself would refuse every send there for good.
const tombstonesPath = (vault: string) => join(vault, '.harness', 'deleted-threads.json');

function readTombstones(vault: string): Record<string, string[]> {
  const p = tombstonesPath(vault);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    // Losing the tombstones costs only the resurrection guard, never a conversation.
    console.error('[sessions] unreadable deleted-threads.json, treating as empty:', e instanceof Error ? e.message : e);
    return {};
  }
}

export class ThreadDeleted extends Error {
  constructor(threadId: string) {
    super(`conversation "${threadId}" was deleted — start a new one`);
    this.name = 'ThreadDeleted';
  }
}

/** Throws ThreadDeleted when `messages` carry any id from a deleted thread of the same id. */
export function assertNotDeleted(vault: string, threadId: string, messages: unknown[]): void {
  const dead = readTombstones(vault)[threadId];
  if (!Array.isArray(dead) || dead.length === 0) return;
  const deadIds = new Set(dead);
  if ((messages as any[]).some((m) => typeof m?.id === 'string' && deadIds.has(m.id))) throw new ThreadDeleted(threadId);
}

export function saveThread(vault: string, threadId: string, messages: unknown[]) {
  assertThreadId(threadId);
  assertNotDeleted(vault, threadId, messages);
  mkdirSync(dir(vault), { recursive: true });
  // Merge with what's on disk instead of replacing it. Two tabs on the same thread each write
  // their own view; a blind replace let the staler tab silently erase the other's entire
  // exchange (found by a live two-tab probe). Threads only grow — there is no message-edit or
  // branch UI — so union-by-id loses nothing.
  //
  // DISK ORDER WINS. This used to write [unseen, ...incoming], putting anything the writer had
  // not seen in FRONT, and that reorders a conversation whenever a writer lands late: a turn
  // holding only its own two messages saved after the learner had asked something else, and the
  // newer exchange jumped ahead of the older one — a transcript reading "what is a decorator?"
  // before the question asked minutes earlier. A merge that can reorder recorded history is worse
  // than one that occasionally appends in an odd place, so: keep the file's order, let the writer
  // refresh messages it also knows about IN PLACE, and append only genuinely new ones at the end.
  //
  // Only a STRING id identifies a message, exactly as dedupeById defines it. Both writers hand
  // this unvalidated client JSON (chatRoute's POST body and its PUT body), and shared/messages.ts
  // supports id-less messages, so `undefined` used to be a real map key here: every id-less
  // message in one write collapsed onto the last of them, and an id-less message already on disk
  // was overwritten by whichever id-less message the writer happened to send — the exact erasure
  // this merge exists to prevent, on the one artifact the learner cannot regenerate. An id-less
  // message is therefore never matched against anything; it is kept where it is and appended
  // unconditionally. That can duplicate one, which is visible in the transcript and recoverable.
  // Losing it is neither.
  const incoming = dedupeById(messages) as any[];
  const idOf = (m: any): string | undefined => (typeof m?.id === 'string' ? m.id : undefined);
  const byId = new Map<string, any>();
  for (const m of incoming) {
    const id = idOf(m);
    if (id !== undefined) byId.set(id, m);
  }
  const onDisk = loadThread(vault, threadId) as any[];
  const seen = new Set<string>();
  const merged: any[] = [];
  for (const m of onDisk) {
    const id = idOf(m);
    if (id === undefined) {
      merged.push(m);
      continue;
    }
    const incomingMsg = byId.get(id);
    // fresher version if the writer has one, same position — but never at the cost of a
    // `data-aside` part (keepAsideParts) or of a grade the server already saved (keepGradedParts).
    merged.push(incomingMsg ? keepAsideParts(m, keepGradedParts(m, incomingMsg)) : m);
    seen.add(id);
  }
  for (const m of incoming) {
    const id = idOf(m);
    if (id === undefined || !seen.has(id)) merged.push(m);
  }
  atomicWrite(join(dir(vault), `${threadId}.json`), JSON.stringify(pruneProviderTurns(merged)));
}

/** Drops `data-provider-turn` parts from every message before the last user message. They hold
 *  a step's exact provider content (thinking signatures, encrypted search results) and only the
 *  in-flight turn is ever resumed from them; kept everywhere they would roughly double a long
 *  thread on disk for blocks no request will send again. */
export function pruneProviderTurns(messages: any[]): any[] {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') { lastUser = i; break; }
  }
  const stale = `data-${PROVIDER_TURN}`;
  return messages.map((m, i) => (i < lastUser && Array.isArray(m?.parts) && m.parts.some((p: any) => p?.type === stale)
    ? { ...m, parts: m.parts.filter((p: any) => p?.type !== stale) }
    : m));
}
/** Restores a persisted thread. A corrupt file (invalid JSON, or JSON that isn't an array) must
 * never 500 the GET — it's treated as an empty thread instead. Deduped by id as a durable
 * backstop: a saved thread with a duplicate id would otherwise blank the entire app at mount
 * (assistant-ui's MessageRepository throws restoring two messages with the same id). */
export function loadThread(vault: string, threadId: string): unknown[] {
  assertThreadId(threadId);
  const p = join(dir(vault), `${threadId}.json`);
  if (!existsSync(p)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return dedupeById(parsed);
}

/** Persists one part (e.g. an aside's `data-aside` result) onto a specific message, outside the
 * normal chat-turn save. Writes straight to disk rather than through saveThread's merge: this is
 * the AUTHORITATIVE copy of the part, minted after the message it anchors to already exists, so
 * there is nothing to merge it against — a same-id part already on the message is replaced
 * (asking twice about the same aside updates it in place), everything else is kept. */
export function addPartToMessage<P extends { type: string; id?: unknown }>(
  vault: string, threadId: string, messageId: string, part: P,
): void {
  assertThreadId(threadId);
  const messages = loadThread(vault, threadId) as any[];
  const idx = messages.findIndex((m) => m?.id === messageId);
  if (idx === -1) {
    throw new Error(`no message "${messageId}" in thread "${threadId}"`);
  }
  const parts: any[] = Array.isArray(messages[idx].parts) ? messages[idx].parts : [];
  const kept = parts.filter((p) => !(part.id !== undefined && p?.id === part.id));
  messages[idx] = { ...messages[idx], parts: [...kept, part] };
  mkdirSync(dir(vault), { recursive: true });
  atomicWrite(join(dir(vault), `${threadId}.json`), JSON.stringify(messages));
}

export function deleteThread(vault: string, threadId: string) {
  assertThreadId(threadId);
  const p = join(dir(vault), `${threadId}.json`);
  const ids = (loadThread(vault, threadId) as any[])
    .map((m) => m?.id).filter((id): id is string => typeof id === 'string');
  // Files first, tombstones after: a failure while removing the thread must not leave tombstones
  // behind that make the still-live thread refuse its own next save (assertNotDeleted).
  if (existsSync(p)) unlinkSync(p);
  // A thread's compaction blocks are keyed by message id, and a new thread created under the
  // same id would hold none of those ids — historyCompaction drops stale blocks on its own, but
  // leaving the file behind would keep a deleted conversation's summary on disk.
  const c = join(vault, '.harness', 'compaction', `${threadId}.json`);
  if (existsSync(c)) unlinkSync(c);
  // The chat is gone, so are the blocks it staged: nothing in a new chat under this id may be
  // graded against them. Not fatal if it fails — the stale entries are inert without their
  // messages — but said out loud, since they would then outlive the chat they belonged to.
  try {
    clearThreadBlocks(vault, threadId);
  } catch (e) {
    console.error(`[block-ledger] could not clear the staged blocks of deleted thread "${threadId}":`, e);
  }
  if (ids.length > 0) {
    const tombstones = readTombstones(vault);
    tombstones[threadId] = [...new Set([...(tombstones[threadId] ?? []), ...ids])];
    mkdirSync(join(vault, '.harness'), { recursive: true });
    atomicWrite(tombstonesPath(vault), JSON.stringify(tombstones));
  }
}

export function logGuardrail(vault: string, entry: string) {
  mkdirSync(join(vault, '.harness'), { recursive: true });
  appendFileSync(join(vault, '.harness', 'guardrail.log'), `${new Date().toISOString()} ${entry}\n`);
}
