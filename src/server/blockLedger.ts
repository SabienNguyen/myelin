// The server's own record of every block it staged: thread, toolCallId, tool, and the input as it
// went to the learner (slug repaired, `expected` and all).
//
// Why it exists: grading used to read the block's input from the client's copy of the history, so
// a forged or edited history (`expected` rewritten to the wrong answer, a whole block the server
// never staged) minted `applied-correctly`, and the evidence guard then accepted it because the
// credit came from that same grade. Grading now takes the input from HERE and only the learner's
// answer from the client; a block that is not in the ledger is not graded.
//
// Lives under `.harness/` (the harness's own territory, never `pages/` or `students/`). Every
// access is a synchronous read-modify-write, so within this one process two turns cannot
// interleave a lost update; a second Myelin process on the same vault is not handled here.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BLOCK_TOOL_NAMES, type BlockToolName } from '../shared/blocks.js';
import { atomicWrite } from './atomicWrite.js';

export interface StagedBlock {
  tool: BlockToolName;
  input: unknown;
  stagedAt: string;
  /** Set once a real grade was produced. A graded block is never graded again, whatever copy of
   *  the thread the client sends back: that is what keeps one answer from being credited twice. */
  gradedAt?: string;
  /** Seeded from a thread saved before the ledger existed, so its input is the client-era copy. */
  migrated?: true;
}

interface LedgerFile { version: 1; threads: Record<string, Record<string, StagedBlock>> }

/** Graded entries only serve to refuse a second grade; a fortnight outlasts any stale tab. */
export const GRADED_KEEP_DAYS = 14;
/** An unanswered block can be answered whenever the learner scrolls back to it, so these live
 *  long, but not forever: the ledger must not grow with the chat. */
export const STAGED_KEEP_DAYS = 180;
const DAY_MS = 86_400_000;

const ledgerPath = (vault: string) => join(vault, '.harness', 'staged-blocks.json');

/** The parsed ledger, `undefined` when there is no file yet, and empty (loudly) when the file is
 *  unreadable: an unreadable ledger must cost the blocks it held, never a turn. */
function readLedger(vault: string): LedgerFile | undefined {
  const p = ledgerPath(vault);
  if (!existsSync(p)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (parsed?.version === 1 && parsed.threads && typeof parsed.threads === 'object') return parsed as LedgerFile;
    throw new Error('not a version-1 ledger');
  } catch (e) {
    console.error('[block-ledger] unreadable staged-blocks.json; treating as empty:', e instanceof Error ? e.message : e);
    return { version: 1, threads: {} };
  }
}

function prune(ledger: LedgerFile, now: Date): void {
  for (const [threadId, blocks] of Object.entries(ledger.threads)) {
    for (const [id, b] of Object.entries(blocks)) {
      const ageDays = (now.getTime() - Date.parse(b.gradedAt ?? b.stagedAt)) / DAY_MS;
      if (ageDays > (b.gradedAt ? GRADED_KEEP_DAYS : STAGED_KEEP_DAYS)) delete blocks[id];
    }
    if (Object.keys(blocks).length === 0) delete ledger.threads[threadId];
  }
}

function writeLedger(vault: string, ledger: LedgerFile, now: Date): void {
  prune(ledger, now);
  atomicWrite(ledgerPath(vault), JSON.stringify(ledger));
}

/** Record a block the server is about to stream. Called BEFORE the chunk reaches the client, so
 *  no answer can ever arrive for a block the ledger has not seen. A repeated id (an
 *  OpenAI-compatible provider that numbers its calls per response) replaces the earlier entry:
 *  the newest block is the one awaiting an answer. */
export function recordStagedBlock(
  vault: string, threadId: string, toolCallId: string, tool: BlockToolName, input: unknown, now = new Date(),
): void {
  const ledger = readLedger(vault) ?? { version: 1 as const, threads: {} };
  const blocks = (ledger.threads[threadId] ??= {});
  blocks[toolCallId] = { tool, input, stagedAt: now.toISOString() };
  writeLedger(vault, ledger, now);
}

export function stagedBlock(vault: string, threadId: string, toolCallId: string): StagedBlock | undefined {
  return readLedger(vault)?.threads[threadId]?.[toolCallId];
}

/** Mark blocks whose grade was produced. Ids the ledger does not hold are ignored. */
export function markBlocksGraded(vault: string, threadId: string, toolCallIds: string[], now = new Date()): void {
  if (toolCallIds.length === 0) return;
  const ledger = readLedger(vault);
  const blocks = ledger?.threads[threadId];
  if (!ledger || !blocks) return;
  for (const id of toolCallIds) if (blocks[id]) blocks[id].gradedAt = now.toISOString();
  writeLedger(vault, ledger, now);
}

/** Drop a thread's blocks: Start fresh archives the chat, and nothing in a new chat may be graded
 *  against the old one's inputs. */
export function clearThreadBlocks(vault: string, threadId: string): void {
  const ledger = readLedger(vault);
  if (!ledger?.threads[threadId]) return;
  delete ledger.threads[threadId];
  writeLedger(vault, ledger, new Date());
}

/** Add the block tool parts of a saved thread. Existing entries win: the ledger's copy of a block
 *  is the one the server staged, and a saved thread is exactly what a forged PUT can write. */
export function seedStagedBlocks(vault: string, threadId: string, messages: unknown[], now = new Date()): number {
  const ledger = readLedger(vault) ?? { version: 1 as const, threads: {} };
  const blocks = (ledger.threads[threadId] ??= {});
  let added = 0;
  for (const m of messages as any[]) {
    if (m?.role !== 'assistant' || !Array.isArray(m.parts)) continue;
    for (const part of m.parts) {
      const tool = String(part?.type ?? '').replace(/^tool-/, '') as BlockToolName;
      if (!String(part?.type).startsWith('tool-') || !BLOCK_TOOL_NAMES.includes(tool)) continue;
      if (typeof part.toolCallId !== 'string' || blocks[part.toolCallId] || part.input == null) continue;
      blocks[part.toolCallId] = {
        tool, input: part.input, stagedAt: now.toISOString(), migrated: true,
        ...(part.output?.grading ? { gradedAt: now.toISOString() } : {}),
      };
      added++;
    }
  }
  writeLedger(vault, ledger, now);
  return added;
}

/** One-time migration, run at boot: a vault with no ledger file holds threads saved before the
 *  ledger existed, and their blocks (answered or still waiting) were staged by this server, so
 *  they are seeded from the saved threads. Later boots do nothing: re-seeding then would launder
 *  whatever a forged PUT wrote into a thread since. The tradeoff is explicit: blocks already in a
 *  saved thread are trusted exactly as they were before this change; every block staged after it
 *  is not. An unreadable ledger file is treated as missing, so a damaged file costs the blocks
 *  staged since the last good boot rather than every open block. */
export function migrateStagedBlocks(vault: string, now = new Date()): number {
  const p = ledgerPath(vault);
  if (existsSync(p)) {
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed?.version === 1 && parsed.threads && typeof parsed.threads === 'object') return 0;
    } catch { /* unreadable: fall through and rebuild from the threads */ }
    console.error('[block-ledger] staged-blocks.json is unreadable; rebuilding it from the saved threads');
  }
  const dir = join(vault, '.harness', 'sessions');
  let seeded = 0;
  const ledger: LedgerFile = { version: 1, threads: {} };
  mkdirSync(join(vault, '.harness'), { recursive: true });
  atomicWrite(p, JSON.stringify(ledger));
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
      try {
        const messages = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        if (Array.isArray(messages)) seeded += seedStagedBlocks(vault, f.slice(0, -'.json'.length), messages, now);
      } catch (e) {
        console.error(`[block-ledger] could not read thread ${f} to seed the ledger:`, e instanceof Error ? e.message : e);
      }
    }
  }
  if (seeded > 0) console.error(`[block-ledger] seeded ${seeded} block(s) from saved threads`);
  return seeded;
}
