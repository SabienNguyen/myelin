// "Start fresh": the one chat is archived, never deleted, and the tutor starts the next one with a
// summary of it. Engram already holds what was learned; this is the safety net for the context
// that is not in Engram (what the learner said they wanted, where a lesson stopped).
//
// On disk, under vault/.harness/ (harness territory, never pages/ or students/):
//   archive/<stamp>.json             the saved transcript, byte for byte
//   archive/<stamp>.compaction.json  its stored summary blocks, when it had any
//   archive/<stamp>.md               the same chat as Markdown, for Obsidian and search_past_chats
//   carryover.json                   { fromArchive, createdAt, summary } — only the latest
//
// Order matters: every additive write happens first and the live thread is removed last, so a
// failure at any step leaves the chat exactly as it was (and the additions are rolled back).
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isToolUIPart, getToolName, type UIMessage } from '../shared/uiMessages.js';
import { BLOCK_TOOL_NAMES } from '../shared/blocks.js';
import { pagesTouched } from '../shared/topics.js';
import { atomicWrite } from './atomicWrite.js';
import {
  fallbackSummary, readBlocks, renderForSummary, summarySchema, compactionFile, type CompactionDeps,
} from './historyCompaction.js';
import { exchangeFromBlock } from './lessonNotes.js';
import { deleteThread, loadThread, threadFile } from './sessionStore.js';

export interface Carryover { fromArchive: string; createdAt: string; summary: string }

export const archiveDir = (vault: string) => join(vault, '.harness', 'archive');
const carryoverPath = (vault: string) => join(vault, '.harness', 'carryover.json');

/** The latest carry-over, or null. Read on every turn, so a missing or torn file is "none" rather
 *  than a failed turn. */
export function readCarryover(vault: string): Carryover | null {
  const p = carryoverPath(vault);
  if (!existsSync(p)) return null;
  try {
    const c = JSON.parse(readFileSync(p, 'utf8')) as Partial<Carryover>;
    return typeof c?.summary === 'string' && c.summary.trim() && typeof c.fromArchive === 'string'
      && typeof c.createdAt === 'string' ? c as Carryover : null;
  } catch (e) {
    console.error('[carryover] unreadable carryover.json, treating as none:', e instanceof Error ? e.message : e);
    return null;
  }
}

/** The calendar date a carry-over's archive was made, for the prompt heading. */
export const carryoverDate = (c: Carryover): string => c.createdAt.slice(0, 10);

// ── summary ─────────────────────────────────────────────────────────────────────────────────────

/** Characters of transcript a summarizing call is given. A chat that ran for months is far larger
 *  than any model's window; the tail is what the next chat needs, the head is covered by stored
 *  compaction blocks and the previous carry-over. */
const MAX_SUMMARY_INPUT_CHARS = 60_000;
const MAX_PRIOR_CHARS = 3_000;
export const MAX_CARRYOVER_CHARS = 4_000;

const CARRYOVER_PROMPT = `A tutoring chat is being archived and the student starts a new one. Write the
note the tutor will read at the top of the new chat. Write for the tutor, not the student.

Cover, in this order and only what the transcript supports:
- topics covered (name pages exactly as the transcript does),
- where we stopped: the last unanswered block or open question,
- what the student said they want and how they like to be taught,
- misconceptions that came up,
- what was planned next.

Be specific and short, ten sentences at most. Do not invent anything. If an "Earlier carry-over" is
given, fold what still matters from it into your note: the student has reset before, and this note
replaces that one.

openThreads: unfinished items, as in the transcript. Empty if none.

`;

/** What the model is asked to read: the older carry-over, stored summaries of the oldest turns,
 *  then the rest of the transcript, trimmed from the front to fit. */
function summaryInput(messages: UIMessage[], blocksText: string, covered: number, prior: Carryover | null): string {
  const tail = renderForSummary(messages.slice(covered));
  const trimmed = tail.length > MAX_SUMMARY_INPUT_CHARS
    ? `[earlier turns omitted]\n${tail.slice(tail.length - MAX_SUMMARY_INPUT_CHARS)}`
    : tail;
  return [
    prior ? `Earlier carry-over (archived ${carryoverDate(prior)}):\n${prior.summary.slice(0, MAX_PRIOR_CHARS)}\n` : '',
    blocksText ? `Summaries of the oldest turns of this chat:\n${blocksText}\n` : '',
    `Transcript${covered ? ' (after those turns)' : ''}:\n${trimmed}`,
  ].filter(Boolean).join('\n');
}

/** The block a turn is waiting on: the last block tool part still without an answer. */
function openBlockQuestion(messages: UIMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const part of [...(messages[i]!.parts as any[])].reverse()) {
      if (!isToolUIPart(part) || !(BLOCK_TOOL_NAMES as readonly string[]).includes(getToolName(part))) continue;
      if (part.state === 'output-available' || part.state === 'output-error') return null;
      return exchangeFromBlock(part.input, undefined).prompt.slice(0, 300);
    }
  }
  return null;
}

/** Summarizes the WHOLE thread through the compaction summarizer seam, folding in the previous
 *  carry-over so a chain of resets keeps what mattered. Never throws: with no model, or a model
 *  that fails, the mechanical record stands in — the learner asked to start over, and a summary
 *  that cannot be written must not stop them. Page slugs and the open block are appended
 *  mechanically either way, so they survive a model that left them out. */
export async function summarizeWholeThread(opts: {
  vault: string; threadId: string; messages: UIMessage[]; prior: Carryover | null; deps: CompactionDeps;
}): Promise<string> {
  const { vault, threadId, messages, prior, deps } = opts;
  // Stored compaction blocks already summarize the oldest turns; re-reading them raw would only
  // spend the call on text a summary stands in for.
  const blocks = readBlocks(vault, threadId);
  const last = blocks[blocks.length - 1];
  const at = last ? messages.findIndex((m) => m.id === last.throughId) : -1;
  const covered = at >= 0 ? at + 1 : 0;
  const blocksText = at >= 0 ? blocks.map((b) => b.summary).join('\n\n') : '';

  let body: string;
  let open: string[] = [];
  try {
    const out = await deps.summarize(CARRYOVER_PROMPT + summaryInput(messages, blocksText, covered, prior), summarySchema);
    body = out.summary.trim();
    open = out.openThreads;
    if (!body) throw new Error('the summarizer returned an empty summary');
  } catch (e) {
    console.error('[carryover] summarizer failed, using the mechanical fallback:', e instanceof Error ? e.message : String(e));
    const mech = fallbackSummary(messages);
    body = [
      mech.summary,
      prior ? `Before an earlier reset: ${prior.summary.slice(0, MAX_PRIOR_CHARS)}` : '',
    ].filter(Boolean).join('\n\n');
  }
  const slugs = pagesTouched(messages);
  const stopped = openBlockQuestion(messages);
  const text = [
    body,
    open.length ? `Left unfinished: ${open.join('; ')}.` : '',
    slugs.length ? `Pages worked on: ${slugs.slice(-40).join(', ')}.` : '',
    stopped ? `Stopped on an unanswered question: ${stopped}` : '',
  ].filter(Boolean).join('\n');
  return text.length > MAX_CARRYOVER_CHARS ? `${text.slice(0, MAX_CARRYOVER_CHARS)}…` : text;
}

// ── Markdown ────────────────────────────────────────────────────────────────────────────────────

function partMarkdown(part: any): string | null {
  if (part?.type === 'text') return String(part.text ?? '').trim() || null;
  if (part?.type === 'data-command') return part.data?.command ? `\`/${part.data.command}\`` : null;
  if (part?.type === 'file') return `*[attachment: ${part.filename ?? part.mediaType ?? 'file'}]*`;
  return null;
}

function blockMarkdown(part: any): string {
  const ex = exchangeFromBlock(part.input, part.output);
  const answered = part.state === 'output-available';
  const lines = [`> **${getToolName(part)}** — ${ex.prompt.replace(/\n+/g, ' ')}`];
  lines.push(answered ? `> You answered: ${ex.answer.replace(/\n+/g, ' ')}` : '> Not answered.');
  if (answered && ex.verdict) lines.push(`> Graded: ${ex.verdict}`);
  return lines.join('\n');
}

/** The archived chat as readable Markdown: the carry-over first, then the transcript. Reasoning
 *  and raw tool payloads are left out; a block shows its question, the answer and the grade, and
 *  any other tool call is one line naming it. */
export function renderArchiveMarkdown(opts: {
  stamp: string; createdAt: string; summary: string; messages: UIMessage[];
}): string {
  const { stamp, createdAt, summary, messages } = opts;
  const out: string[] = [
    '---',
    `archived: ${createdAt}`,
    `messages: ${messages.length}`,
    `transcript: ${stamp}.json`,
    '---',
    '',
    `# Chat archived ${createdAt.slice(0, 10)}`,
    '',
    '## Carry-over summary',
    '',
    summary,
    '',
    '## Transcript',
  ];
  for (const msg of messages) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const blocks: string[] = [];
    let tools: string[] = [];
    const flushTools = () => {
      if (tools.length) blocks.push(`*Used ${[...new Set(tools)].join(', ')}*`);
      tools = [];
    };
    for (const part of msg.parts as any[]) {
      if (isToolUIPart(part)) {
        if ((BLOCK_TOOL_NAMES as readonly string[]).includes(getToolName(part))) {
          flushTools();
          blocks.push(blockMarkdown(part));
        } else {
          tools.push(getToolName(part));
        }
        continue;
      }
      const md = partMarkdown(part);
      if (md) { flushTools(); blocks.push(md); }
    }
    flushTools();
    if (blocks.length === 0) continue;
    out.push('', `### ${msg.role === 'user' ? 'You' : 'Tutor'}`, '', blocks.join('\n\n'));
  }
  return `${out.join('\n')}\n`;
}

// ── reset ───────────────────────────────────────────────────────────────────────────────────────

export type ResetResult = { archived: false } | { archived: true; archive: string; summary: string };

const stampOf = (d: Date) => d.toISOString().replace(/:/g, '-');

/** Archives the thread and clears it. A thread with no messages is a no-op. Any failure before the
 *  live thread is removed rolls back every file this call added and rethrows, leaving the chat as
 *  it was. */
export async function resetThread(opts: {
  vault: string; threadId: string; deps: CompactionDeps; now?: () => Date;
}): Promise<ResetResult> {
  const { vault, threadId, deps } = opts;
  const messages = loadThread(vault, threadId) as UIMessage[];
  if (messages.length === 0) return { archived: false };

  const now = opts.now?.() ?? new Date();
  const prior = readCarryover(vault);
  const summary = await summarizeWholeThread({ vault, threadId, messages, prior, deps });

  const stamp = stampOf(now);
  const base = join(archiveDir(vault), stamp);
  if (existsSync(`${base}.json`)) throw new Error(`an archive named ${stamp} already exists`);
  const live = threadFile(vault, threadId);
  const blocksFile = compactionFile(vault, threadId);
  const created: string[] = [];
  const priorCarryoverBytes = existsSync(carryoverPath(vault)) ? readFileSync(carryoverPath(vault)) : null;
  const add = (path: string, content: string | Uint8Array) => {
    atomicWrite(path, content);
    created.push(path);
  };
  try {
    mkdirSync(archiveDir(vault), { recursive: true });
    // Bytes, not parsed-and-reserialized JSON: the archive is the record, and it must be the file
    // the learner's chat was actually stored in.
    add(`${base}.json`, readFileSync(live));
    if (existsSync(blocksFile)) add(`${base}.compaction.json`, readFileSync(blocksFile));
    add(`${base}.md`, renderArchiveMarkdown({ stamp, createdAt: now.toISOString(), summary, messages }));
    const carryover: Carryover = { fromArchive: stamp, createdAt: now.toISOString(), summary };
    atomicWrite(carryoverPath(vault), JSON.stringify(carryover, null, 2));
    try {
      deleteThread(vault, threadId);
    } catch (e) {
      // The thread file is the point of no return: once it is gone the archive holds the chat,
      // and what is left over (a tombstone) only guards against a stale tab re-saving it.
      if (existsSync(live)) throw e;
      console.error('[archive] the chat was archived and cleared, but finishing the cleanup failed:', e);
    }
  } catch (e) {
    for (const path of created) {
      try { unlinkSync(path); } catch (u) { console.error('[archive] could not roll back', path, u); }
    }
    try {
      if (priorCarryoverBytes) atomicWrite(carryoverPath(vault), priorCarryoverBytes);
      else if (existsSync(carryoverPath(vault))) unlinkSync(carryoverPath(vault));
    } catch (u) {
      console.error('[archive] could not restore the previous carry-over:', u);
    }
    throw e;
  }
  return { archived: true, archive: stamp, summary };
}
