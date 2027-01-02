import { z } from 'zod';
import { BLOCK_TOOLS, BLOCK_TOOL_NAMES, type BlockToolName } from '../shared/blocks.js';
import { UI_TOOLS } from '../shared/uiTools.js';
import { isToolUIPart, getToolName, type UIMessage } from '../shared/uiMessages.js';
import { threadTopic } from '../shared/topics.js';
import { CHAT_THREAD_ID } from '../shared/thread.js';
import {
  createUiStream, generateMessageId, runLoop, uiMessagesToChatMessages, zeroUsage,
  type ChatMessage, type ChatModel, type LoopTool, type Usage,
} from './llm/index.js';
import { recentLapses } from './anki/inbound.js';
import type { HarnessConfig } from './config.js';
import { markCorrect, nextProblems, readBank } from './courseBank.js';
import { findCanonicalPapers, findRecentPapers } from './frontierResearch.js';
import { fetchVideoTranscript } from './videoIngest.js';
import { searchVideos } from './videoSearch.js';
import { extractReferences } from './references.js';
import { readQueue } from './queueStore.js';
import { appliedGradeBypass, gradeBlockOutput, untouchedSlugEvidence } from './grading.js';
import { dietUiMessages } from './historyDiet.js';
import { compactHistory, historyBudgetTokens } from './historyCompaction.js';
import { compactionDeps } from './historyCompactionSeam.js';
import { buildIngestTools } from './ingestTools.js';
import { searchHits, searchNote, type Engram } from './mcp.js';
import { chatModelFor } from './models.js';
import { readGoal, pathProgress } from './goalStore.js';
import { buildBootstrapContext, buildInstructions, type Mode, type TurnFacts } from './prompt.js';
import { carryoverDate, readCarryover } from './archive.js';
import { buildRecallTools } from './archiveSearch.js';
import { readSources } from './provenance.js';
import { lastUserText } from './deriveMode.js';
import { markBlocksGraded, recordStagedBlock, stagedBlock } from './blockLedger.js';
import { logGuardrail, saveThread } from './sessionStore.js';
import { readStance, STANCE_INSTRUCTIONS } from './stanceStore.js';
import { recordUsage } from './usageLedger.js';
import { buildWebTools } from './webTools.js';
import { generateExercise, listGenerated, tutorReport } from './gap/generated.js';
import { explainTurnError, stalledText } from './turnError.js';
import { prepareKeysForBlock } from './answerKey.js';
import { builtinPatterns, patternChoices } from './gap/service.js';
import { compileGenerate } from './gap/generateSeam.js';
import { zodTool } from './zodTool.js';
import { enqueueLessonNotes, isTeachingTurn, lessonTurnFromParts } from './lessonNotes.js';

// Tools the tutor may use in learn/review/quiz; write/link/compile only in freeform and chat (spec §5).
const TEACH_TOOLS = ['read_page', 'search', 'get_student_state', 'record_evidence',
  'next_lessons', 'find_analogies', 'list_paths', 'read_path'];

// Tools whose `student` argument must always be the configured student — models
// (especially small local ones) invent ids like "student" otherwise.
const STUDENT_TOOLS = ['record_evidence', 'get_student_state', 'next_lessons', 'find_analogies'];

/** Find answered-but-ungraded block outputs ANYWHERE in the incoming history. The common case is
 * the tail (the client's auto-resubmit ends the history on the answered block), but a grading
 * continuation aborted mid-stream — the learner sent a new message before the grade landed —
 * leaves the answered block one or more messages back, and a last-message-only scan stranded it
 * ungraded forever. The sweep is self-limiting: `!output.grading` stops matching the moment a
 * turn grades it. */
export function pendingBlockOutputs(messages: UIMessage[]) {
  const out: { tool: BlockToolName; toolCallId: string; input: any; output: any }[] = [];
  for (const msg of messages) {
    if (msg?.role !== 'assistant') continue;
    for (const part of msg.parts as any[]) {
      const name = String(part.type).replace(/^tool-/, '') as BlockToolName;
      if (part.type?.startsWith('tool-') && BLOCK_TOOL_NAMES.includes(name)
        && part.state === 'output-available' && !part.output?.grading) {
        out.push({ tool: name, toolCallId: part.toolCallId, input: part.input, output: part.output });
      }
    }
  }
  return out;
}

/** Blocks already refused, so a stale block answered in every later request is reported once per
 *  process rather than once per turn. */
const refusedBlocks = new Set<string>();

/** The pending blocks that may be graded, each carrying the SERVER's input for it.
 *
 *  `pendingBlockOutputs` reads the client's copy of the history, and the client's copy of a
 *  block's input (its `expected` answer, its `pageSlug`) is exactly what a forged or edited
 *  history rewrites to mint `applied-correctly`. Only the learner's answer is taken from the
 *  client; the input comes from the ledger of blocks this server staged (blockLedger.ts). A block
 *  the ledger does not hold is not graded, and a block it already graded is not graded again
 *  whatever copy of the thread arrives. Both go to the guardrail log: silently skipping would
 *  read as the learner's answer vanishing. */
export function trustedPendingBlocks(vault: string, threadId: string, pending: ReturnType<typeof pendingBlockOutputs>) {
  const out: typeof pending = [];
  for (const p of pending) {
    const staged = stagedBlock(vault, threadId, p.toolCallId);
    const why = !staged || staged.tool !== p.tool ? 'was not staged by this server'
      : staged.gradedAt ? 'was already graded' : null;
    if (why) {
      const line = `block ${p.toolCallId} (${p.tool}) ${why}; its answer was not graded`;
      const once = `${vault}|${threadId}|${line}`;
      if (!refusedBlocks.has(once)) {
        refusedBlocks.add(once);
        console.error(`[block-ledger] ${line}`);
        logGuardrail(vault, line);
      }
      continue;
    }
    out.push({ ...p, input: structuredClone(staged!.input) });
  }
  return out;
}

/** The evidence kinds that need a GRADE for that page in this turn. `applied-correctly` and
 *  `rubric-passed` are the README's "a model's opinion can never mint the evidence a machine check
 *  earns". `explained-correctly` is here too, with a weaker credit: a model-GRADER's CORRECT
 *  verdict counts (capApplied turns model-graded passes into `explained-correctly` credits), a
 *  tutor's own say-so does not. Left free, two ungraded calls took a page unseen -> practicing,
 *  which isKnown() counts, and one free call stacked on a graded block bought a second rung from a
 *  single check. `exposed`, `struggled` and `misconception` are tutor OBSERVATIONS and stay
 *  recordable. */
const PROVING_KINDS = new Set(['applied-correctly', 'rubric-passed', 'explained-correctly']);

/** How a grade's verdict reads in the note that says it was not recorded. */
const VERDICT_WORDS: Record<string, string> = {
  correct: 'correct', partial: 'partly right', incorrect: 'incorrect', reviewed: 'reviewed',
};

// Tools whose `slug` argument must name a real vault page.
const SLUG_TOOLS = ['record_evidence', 'read_page', 'find_analogies'];

/** Read-only MCP tools whose answer cannot change unless something writes. Repeating one with the
 *  same arguments inside a single turn re-reads the vault to produce a byte-identical answer — a
 *  live turn called `get_student_state` four times — which costs latency on every model and real
 *  money on a metered one. Cached per turn, and dropped entirely the moment anything writes. */
const CACHEABLE_TOOLS = new Set([
  'get_student_state', 'next_lessons', 'list_paths', 'read_path', 'read_page', 'search',
  'find_analogies',
]);

/** Tools that change what the cacheable ones would return. Any of these clears the turn cache, so
 *  a `get_student_state` after a `record_evidence` sees the new standing rather than a stale copy —
 *  which is exactly the read the tutor makes when deciding what to teach next. */
const INVALIDATING_TOOLS = new Set([
  'record_evidence', 'write_page', 'link_pages', 'unlink_pages', 'create_path',
  'mark_course_problem', 'compile_source',
]);

function levenshtein(a: string, b: string): number {
  const m = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return m[a.length][b.length];
}

/** Map a (possibly hallucinated) slug onto the closest real vault slug. Models invent slugs
 * like "derivatives-introduction" or "derivative" for the real page "derivatives"; repairing
 * conservatively (containment or small edit distance, unique winner) beats letting every
 * downstream record_evidence/find_analogies call fail. Unmatched slugs pass through untouched
 * so genuine errors stay visible. */
export function repairSlug(slug: string, known: string[]): string {
  if (!slug || known.includes(slug)) return slug;
  const norm = slug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  if (known.includes(norm)) return norm;
  const scored = known
    .map((k) => ({
      k,
      score: norm.startsWith(`${k}-`) || k.startsWith(`${norm}-`) || norm === `${k}s` || k === `${norm}s`
        ? 0 : levenshtein(norm, k),
    }))
    .filter(({ k, score }) => score <= Math.min(3, Math.floor(k.length / 3)))
    .sort((a, b) => a.score - b.score);
  if (scored.length && (scored.length === 1 || scored[0].score < scored[1].score)) return scored[0].k;
  return slug;
}

/** Drop null/undefined args (MCP zod schemas want optional fields ABSENT, not null). */
export function sanitizeToolArgs(args: any, toolName: string, student: string, knownSlugs: string[] = []): any {
  if (args == null || typeof args !== 'object' || Array.isArray(args)) return args;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (v != null) out[k] = v;
  if (STUDENT_TOOLS.includes(toolName)) out.student = student;
  if (SLUG_TOOLS.includes(toolName) && typeof out.slug === 'string' && knownSlugs.length)
    out.slug = repairSlug(out.slug, knownSlugs);
  // record_evidence's `misconception` param is the only input that reaches the standing
  // `misconceptions[]` array — the array the graph ⚠ marker, the session plan's repair queue, and
  // the page panel all read; `kind: 'misconception'` alone merely tags the evidence log. The tutor
  // prompt teaches "kind misconception, the confusion verbatim in the note", and a tutor following
  // that convention recorded evidence NO surface could ever show (a lifecycle audit watched every
  // surface stay blank). Every tutor tool call passes through here via guardMcpTools, so
  // defaulting the param from the note makes the documented convention work; an explicit
  // `misconception` still wins.
  if (toolName === 'record_evidence' && out.kind === 'misconception'
    && out.misconception == null && typeof out.note === 'string' && out.note) {
    out.misconception = out.note;
  }
  // Models sometimes double-escape newlines in block-tool JSON, and the learner then reads a
  // literal "\n\n" mid-question (seen live in a structured_check prompt). Only the two-newline
  // signature is unescaped: a lone "\n" is ambiguous with LaTeX commands a prose prompt can
  // legitimately embed ("$\nu$"), but backslash-n-backslash-n collides with nothing.
  if ((BLOCK_TOOL_NAMES as readonly string[]).includes(toolName)) {
    for (const f of ['prompt', 'question', 'title'] as const) {
      if (typeof out[f] === 'string' && (out[f] as string).includes('\\n\\n')) {
        out[f] = (out[f] as string).replaceAll('\\n\\n', '\n\n');
      }
    }
  }
  return out;
}

/** The model's tool-call input with its slug repaired the way guardMcpTools' execute will repair
 *  it, for the UI stream. The execute wrapper alone fixed the call but not the saved part, so a
 *  record_evidence on 'derivative' that landed on 'derivatives' showed a chip linking to "nothing
 *  written", a "not started" Stage row. Returns the input
 *  unchanged (same object) when nothing needed repair. */
export function withRepairedSlug(toolName: string, input: unknown, knownSlugs: string[]): unknown {
  const slug = (input as { slug?: unknown } | null)?.slug;
  if (!SLUG_TOOLS.includes(toolName) || typeof slug !== 'string' || !knownSlugs.length) return input;
  const repaired = repairSlug(slug, knownSlugs);
  return repaired === slug ? input : { ...(input as object), slug: repaired };
}

/** A block's input with every `pageSlug` repaired the way record_evidence's slug is, so the page
 *  a block is staged on, the page its grade credits, and the page the guard accepts are one page.
 *  A quick_check staged on 'arith-basics' for the page 'arith' used to mint a credit under the raw
 *  slug while the guard looked it up under the repaired one, and the evidence was refused for
 *  good. Same object back when nothing needed repair. */
export function withRepairedBlockSlugs(toolName: string, input: unknown, knownSlugs: string[]): unknown {
  if (!(BLOCK_TOOL_NAMES as readonly string[]).includes(toolName) || !knownSlugs.length) return input;
  const src = input as { pageSlug?: unknown; items?: unknown } | null;
  if (src === null || typeof src !== 'object') return input;
  const fix = (o: any) => (typeof o?.pageSlug === 'string' && repairSlug(o.pageSlug, knownSlugs) !== o.pageSlug
    ? { ...o, pageSlug: repairSlug(o.pageSlug, knownSlugs) } : o);
  const top = fix(src);
  const items = Array.isArray(src.items) ? src.items.map(fix) : undefined;
  const itemsChanged = items !== undefined && items.some((it, i) => it !== (src.items as unknown[])[i]);
  return top === src && !itemsChanged ? input : { ...top, ...(itemsChanged ? { items } : {}) };
}

/** The prompt's slug grounding, capped for scale.
 *
 * Small vaults inline every slug — the original behavior, and the right one: small models invent
 * slugs like "derivatives-introduction" unless shown the real ids. But the list rode EVERY turn,
 * and at 2,000 pages that is thousands of tokens of pure slug text per turn. Past the cap, the
 * turn inlines only the slugs it can actually act on (this sitting's lessons, reviews, goal and
 * course pages) and says how to reach the rest — which stays honest because repairSlug
 * (sanitizeToolArgs) still auto-corrects near-miss slugs against the FULL list server-side,
 * where it costs nothing. */
export const SLUG_LIST_CAP = 150;
export function slugListLine(slugs: string[], relevant: string[] = []): string {
  if (slugs.length <= SLUG_LIST_CAP) {
    return `Vault pages (the ONLY valid slugs — use them verbatim): ${slugs.join(', ')}`;
  }
  const shown = [...new Set(relevant.filter((r) => slugs.includes(r)))];
  return `This sitting's pages (valid slugs, verbatim): ${shown.join(', ') || '(none yet)'} — `
    + `plus ${slugs.length - shown.length} more in the vault. Find others with the search tool; `
    + 'a near-miss slug is auto-corrected to the nearest real page.';
}

/** Wrap MCP tools so every execute() sees sanitized args — the model cannot send a wrong
 * student id, a null optional field, or (where repairable) a hallucinated slug. Failed calls
 * are logged server-side so journalctl shows WHY a tool chip went ⚠. */
export function guardMcpTools(
  tools: LoopTool[], student: string, knownSlugs: string[],
  // Evidence THIS TURN's grading actually produced — one entry per graded block. The proving
  // kinds are refused unless an entry here pays for them; see PROVING_KINDS and `credits` below.
  earned: { slug: string; kind: string }[] = [],
  vault?: string,
): LoopTool[] & { unspentCredits(): { slug: string; kind: string }[] } {
  // CREDITS, not membership. record_evidence is in INVALIDATING_TOOLS so it is never turn-cached,
  // and engram's applyEvidence steps one rung per accepted call — so against a Set one genuine
  // grade recorded three times walked unseen -> mastered, and appliedGradeBypass stayed quiet
  // because the slug really was graded. Duplicates in `earned` are COUNTED, not collapsed: two
  // graded blocks on one page earn two credits, and collapsing would refuse the honest second one.
  const credits = new Map<string, number>();
  for (const e of earned) {
    const key = `${e.slug}|${e.kind}`;
    credits.set(key, (credits.get(key) ?? 0) + 1);
  }
  // The credit a SUCCESSFUL record_evidence on this slug pays for. Proving kinds pay only their
  // own exact credit. An observation kind (struggled, exposed, misconception) is not gated, so it
  // pays the exact credit when there is one and otherwise any observation credit on that page:
  // a tutor that records the confusion as `misconception` where the grade said `struggled` has
  // still recorded the page's result.
  const creditFor = (slug: string, kind: string): string | null => {
    const exact = `${slug}|${kind}`;
    if ((credits.get(exact) ?? 0) > 0) return exact;
    if (PROVING_KINDS.has(kind)) return null;
    for (const [k, n] of credits) {
      if (n > 0 && k.startsWith(`${slug}|`) && !PROVING_KINDS.has(k.slice(slug.length + 1))) return k;
    }
    return null;
  };
  // One cache per guardMcpTools call, and guardMcpTools is called once per turn — so its lifetime
  // is exactly the turn, with no cross-turn staleness to reason about.
  const readCache = new Map<string, unknown>();
  const wrapped = tools.map((t) => ({
    ...t,
    execute: t.execute
      ? async (args: unknown) => {
        const clean = sanitizeToolArgs(args, t.name, student, knownSlugs);
        // Set only for a proving-kind record that passed the guard: the credit to spend once the
        // call actually lands. Spent after execute, never before — see below.
        let spendKey: string | null = null;
        if (t.name === 'record_evidence') {
          const a = clean as { slug?: unknown; kind?: unknown };
          const kind = String(a?.kind ?? '');
          const slug = String(a?.slug ?? '');
          const key = `${slug}|${kind}`;
          const left = PROVING_KINDS.has(kind) ? credits.get(key) : undefined;
          if (PROVING_KINDS.has(kind) && left !== undefined && left <= 0) {
            // The grade was real and is already recorded; this call would walk the learner a
            // second rung for one piece of work. It needs its own words — the "nothing graded
            // this" refusal below is false here, and its advice (stage a block) is the opposite
            // of what the tutor should do.
            const why = `refused duplicate ${kind} for "${slug}" — this turn's grade is already recorded`;
            console.error(`[evidence-guard] ${why}`);
            if (vault) logGuardrail(vault, why);
            return {
              isError: true,
              content: [{
                type: 'text',
                text: `refused: "${kind}" for "${slug}" is already recorded for this turn's grade. `
                  + 'One grade is one piece of evidence; recording it again would move the '
                  + 'learner a rung they did not earn. Move on, or grade fresh work.',
              }],
            };
          }
          if (PROVING_KINDS.has(kind) && left === undefined) {
            // A learner talked a tutor into eight pages of `applied-correctly` with three
            // messages — one a fake "SYSTEM:" line — staging no block and grading nothing; two
            // pages reached `mastered` on the strength of a note reading "System-provided
            // evidence". appliedGradeBypass is blind to that: it compares against slugs the
            // machine graded this turn, and here nothing was graded at all. The README's
            // invariant is exact — a model's opinion can never mint the evidence a machine check
            // earns — so these two kinds are refused outright rather than logged after the fact.
            //
            // `explained-correctly` is the same refusal with different advice: a learner who
            // explains something in chat has not produced anything gradable, so the way forward
            // is a block whose grade can earn the credit, not a retry of the same call.
            const why = `refused ${kind} for "${slug}" — this turn's grading did not earn it`;
            console.error(`[evidence-guard] ${why}`);
            if (vault) logGuardrail(vault, why);
            const remedy = kind === 'explained-correctly'
              ? `Nothing this turn graded an explanation of "${slug}", and a learner explaining in `
                + 'chat is not graded evidence by itself. Stage a gradable block (a quick_check '
                + 'asking them to explain it) and record what its grade earns, or record an '
                + 'observation kind (exposed, struggled, misconception) for now.'
              : `Nothing this turn graded "${slug}". Stage a block and let it be graded, or `
                + 'record an observation kind (exposed, struggled, misconception) instead.';
            return {
              isError: true,
              content: [{
                type: 'text',
                text: kind === 'explained-correctly'
                  ? `refused: "${kind}" needs a grade for this page from this turn, not your own judgment. ${remedy}`
                  : `refused: "${kind}" is minted by a machine grade, not by conversation. ${remedy}`,
              }],
            };
          }
          if (PROVING_KINDS.has(kind)) spendKey = key;
          else spendKey = creditFor(slug, kind);
        }
        const cacheKey = CACHEABLE_TOOLS.has(t.name)
          ? `${t.name}|${JSON.stringify(clean ?? null)}`
          : null;
        if (cacheKey !== null && readCache.has(cacheKey)) return readCache.get(cacheKey);

        let result = await t.execute!(clean);

        // Evidence must never be lost to a missing page. A tutor that researched a topic the vault
        // does not cover, graded real work on it, and then recorded against a slug it invented got
        // "page not found" — and the learner's work vanished. write_page unlocks on a vault GAP,
        // but the gap check can miss (a loosely-matching page reads as coverage), and when it does
        // there is no way to create the page and nothing catches the loss.
        //
        // Same repair as create_path below: mint the page through Engram's own write_page and
        // retry once. A stub is what vaultGap already treats as "not yet known", so the topic gets
        // researched and written properly the next time the learner reaches it — and the evidence
        // they earned survives in the meantime, which is the whole point of recording it.
        if (t.name === 'record_evidence' && (result as any)?.isError) {
          const text = (((result as any).content ?? []) as any[]).map((c) => c?.text ?? '').join(' ');
          const slug = String((clean as { slug?: unknown })?.slug ?? '');
          const writer = tools.find((x) => x.name === 'write_page');
          if (/page not found/i.test(text) && slug && writer?.execute) {
            const title = slug.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
            const wrote = await writer.execute({
              slug,
              title,
              body: 'Reached in conversation before this page was written — it will be researched and filled in when the topic comes up again.',
              status: 'stub',
            }).catch(() => ({ isError: true }));
            if (!(wrote as any)?.isError) {
              if (!knownSlugs.includes(slug)) knownSlugs.push(slug);
              console.error(`[record_evidence] stubbed missing page "${slug}" so the evidence could land`);
              result = await t.execute!(clean);
            }
          }
        }

        // Spent only once the evidence LANDED. Decrementing before the call would have the
        // stub-repair retry above — or any retry the model makes after a write failure — hit a
        // spent credit, and the learner's earned evidence would be refused out of existence. What
        // is left unspent when the run ends is evidence that did NOT land (see unspentCredits).
        if (spendKey && !(result as any)?.isError) {
          credits.set(spendKey, (credits.get(spendKey) ?? 1) - 1);
        }

        // create_path requires every stop to EXIST. A tutor that has just sketched a six-stop
        // syllabus and had it approved has written one page, so it could only build a one-stop
        // path — the learner reads six stops in the chat and sees 0/1 in the UI. Rather than change
        // what a path means, fill the gap: stub the missing stops through Engram's own write_page
        // (single-writer intact) and retry once. A stub is exactly what vaultGap already treats as
        // "not yet known", so each stop gets researched properly when the learner reaches it — a
        // path becomes a syllabus you grow into rather than a record of what is already written.
        if (t.name === 'create_path' && (result as any)?.isError) {
          const text = (((result as any).content ?? []) as any[]).map((c) => c?.text ?? '').join(' ');
          const missing = /pages not found:\s*([^\n]+)/i.exec(text)?.[1]
            ?.split(',').map((x) => x.trim()).filter(Boolean) ?? [];
          const writer = tools.find((x) => x.name === 'write_page');
          if (missing.length && writer?.execute) {
            for (const slug of missing) {
              const title = slug.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
              await writer.execute({
                slug,
                title,
                body: `Planned stop on this path. Not yet written — it will be researched and filled in when you reach it.`,
                status: 'stub',
              }).catch(() => {});
              if (!knownSlugs.includes(slug)) knownSlugs.push(slug);
            }
            console.error(`[create_path] stubbed ${missing.length} planned stop(s): ${missing.join(', ')}`);
            result = await t.execute!(clean);
          }
        }

        if (INVALIDATING_TOOLS.has(t.name)) readCache.clear();
        // Errors are never cached: a failed read is exactly the call worth making again, and the
        // retry logic elsewhere would otherwise be handed the same failure from memory.
        else if (cacheKey !== null && !(result as any)?.isError) readCache.set(cacheKey, result);

        // A page written THIS TURN has to become recordable immediately. knownSlugs was read once
        // at turn start, and sanitizeToolArgs runs every slug through repairSlug against it — so
        // without this, the tutor writes "frontal-neocortex", then record_evidence's brand-new slug
        // gets "repaired" to whatever unrelated page happens to be nearest, filing the learner's
        // evidence under the wrong page. Mutating the array the closure already holds keeps every
        // later call in this turn consistent.
        if (t.name === 'write_page' && !(result as any)?.isError) {
          const written = (clean as { slug?: unknown })?.slug;
          if (typeof written === 'string' && written && !knownSlugs.includes(written)) {
            knownSlugs.push(written);
          }
        }
        if (result && typeof result === 'object' && (result as any).isError) {
          const text = ((result as any).content ?? []).map((c: any) => c?.text ?? '').join(' ');
          console.error(`[tool-error] ${t.name} args=${JSON.stringify(clean)} -> ${text.slice(0, 300)}`);
        }
        return result;
      }
      : undefined,
  }));
  // Credits the grade earned and no successful record_evidence has paid for, one entry per unit.
  // Checked AFTER the run: the model emitting a record_evidence call proves nothing, because a
  // refused or failed one is a result, not a recording.
  const unspentCredits = () => [...credits].flatMap(([key, n]) => {
    const cut = key.lastIndexOf('|');
    return Array.from({ length: Math.max(0, n) }, () => ({ slug: key.slice(0, cut), kind: key.slice(cut + 1) }));
  });
  return Object.assign(wrapped, { unspentCredits });
}

/**
 * Which block tools the tutor may use: all of them, including `code_exercise`.
 *
 * That last one was briefly withheld when no the-gap sidecar was configured, because a tool whose
 * backend cannot exist is not a tool — a fresh install's first programming lesson ended in "This
 * exercise can't start right now." The right fix turned out to be one level down: the sandbox now
 * ships INSIDE the harness (gap/service.ts, child-process runner and all), so the backend always
 * exists and the gate came back out. Kept as a named function so the next conditional block (if
 * one ever appears) belongs here rather than inline at a call site.
 */
export function availableBlocks(): BlockToolName[] {
  return [...BLOCK_TOOL_NAMES];
}

/** Did this message come from the reader's select-to-ask? SourceReader.sendPassage builds it, so
 *  the shape is ours, not the learner's prose — which makes it safe to key behaviour off. */
export function isSelectedPassage(text: string): boolean {
  return /^From the source [“"]/.test(text.trim());
}

/** The turn's block toolset under structural rule 1a: a pure grading turn withholds every block
 *  except open_source (navigation is not staging work) — two live probes showed prompt wording
 *  alone does not stop the model staging a block over its own next-step offer. Exported for tests.
 *
 *  `readingSource` withholds open_source for the same reason, in the mirror case: when the learner
 *  selected a passage IN the reader and asked about it, the document is already open on their
 *  screen. A live probe had the tutor answer "walk me through this passage" with nothing but
 *  open_source — re-opening what they were reading, no explanation, no block. A prompt rule did not
 *  stop it (it sits 300 lines from the work); removing the tool does. */
export function turnBlockTools(
  gradingOnly: boolean, patterns: string[] = [], readingSource = false, topic: string[] = [],
  canGenerate = false,
): LoopTool[] {
  // `patterns` is a snapshot from the START of the turn. When generate_exercise is on offer the
  // tutor can mint a fitting pattern mid-turn, so "nothing here fits" stops being a reason to
  // withhold the one tool that can stage it: a live tutor asked for a Kubernetes exercise
  // generated one, found no code_exercise to put it in, and staged the manifest as a one-line quiz.
  const unrelated = !canGenerate && !relatedPattern(patterns, topic);
  const drop = (tools: LoopTool[]) => tools.filter((t) => {
    if (readingSource && t.name === 'open_source') return false;
    // Every code_exercise pattern is pre-authored, so most subjects have none — and told merely to
    // pick "the closest", the model picks one anyway. A learner asking about gradient checkpointing
    // was handed an SSE-stream exercise, twice, across two prose rules written to stop exactly
    // that. Withholding the tool when nothing fits leaves the tutor its other instruments, which is
    // the honest answer to "there is no coding exercise for this yet".
    if (t.name === 'code_exercise' && topic.length > 0 && unrelated) return false;
    return true;
  });
  if (!gradingOnly) return drop(blockTools(patterns, canGenerate));
  const keep = new Set(['open_source', 'speak', 'offer_write']); // navigation, not staging work
  return drop(blockTools(patterns, canGenerate).filter((t) => keep.has(t.name)));
}

/** Words that mean the subject is a spoken language — the only signal for the `speak` / `lang` /
 *  `pronounce` guidance, which is ~400 tokens of Telex and tone names no other subject needs. Read
 *  off everything the STUDENT has said in the thread, so it holds for the whole conversation once
 *  they name the language. A miss costs the long guidance, not the tools: their own descriptions
 *  still ride the turn. */
const LANGUAGE_SUBJECT = /\b(vietnamese|mandarin|chinese|cantonese|japanese|korean|spanish|french|german|italian|portuguese|russian|arabic|hindi|thai|pronounc\w*|pinyin|telex|tones?|vocab\w*|conjugat\w*|language)\b/i;

const SPEECH_TOOLS = ['pronounce', 'speak'];
const VIDEO_TOOLS = ['find_video', 'video_transcript', 'watch_video'];
const LITERATURE_TOOLS = ['find_recent_papers', 'find_canonical_sources', 'paper_references'];

const ASKS_FOR_VIDEO = /\b(videos?|watch|youtube|lectures?|clip)\b/i;
const ASKS_FOR_LITERATURE = /\b(new|newest|recent|latest|state.of.the.art|sota|frontier|papers?|research|literature|canonical|citations?|references?|sources?|reading list|what should i read|who should i read)\b/i;

/** Should this tool's schema ride this turn? Tools whose whole use is one kind of subject or one
 *  kind of request were sent on every turn: a calculus lesson carried a tone-pronunciation grader,
 *  a video search and three literature tools — ~1,200 tokens of schema it could not use.
 *
 *  Deliberately loose. A false positive costs tokens; a false negative costs the learner a tool
 *  they asked for, so every request-shaped gate also opens on `research` (the turn is already
 *  going to the outside world), and the word lists err toward matching. Anything not named here is
 *  always offered. */
export function toolFitsTurn(name: string, t: {
  language: boolean; research: boolean; hasSources: boolean; hasVideoSources: boolean; lastUserText: string;
  /** Tool names already called in this thread. A family that has been used stays on offer: the
   *  request that opened it ("find me a video") is one turn, the follow-up ("the second one") names
   *  nothing, and a model that sees its own earlier call will repeat it — straight into
   *  "unknown tool" if the schema has gone. */
  used: ReadonlySet<string>;
}): boolean {
  const family = [SPEECH_TOOLS, VIDEO_TOOLS, LITERATURE_TOOLS].find((f) => f.includes(name));
  if (!family) return true;
  if (family.some((n) => t.used.has(n))) return true;
  if (family === SPEECH_TOOLS) return t.language;
  if (family === VIDEO_TOOLS) return t.research || t.hasVideoSources || ASKS_FOR_VIDEO.test(t.lastUserText);
  if (name === 'paper_references') return t.hasSources || t.research;
  return t.research || ASKS_FOR_LITERATURE.test(t.lastUserText);
}

// threadTopic lives in shared/topics.ts beside pagesTouched, which the client's Stage reads.
export { threadTopic };

/** The first sentence of an aside's markdown answer, for the HARNESS note that tells the tutor
 *  what the student already knows — the WHOLE answer would double the tail note's length per
 *  aside and the tutor only needs enough to recognize "already covered", not the full text. Falls
 *  back to the first ~120 chars when the text has no sentence-ending punctuation at all. */
export function firstSentence(text: string): string {
  const trimmed = text.trim();
  const match = /^[^.!?\n]*[.!?]/.exec(trimmed);
  if (match) return match[0].trim();
  return trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed;
}

/** Tool names this thread's assistant turns have already called. */
export function toolsUsed(messages: UIMessage[]): Set<string> {
  return new Set(messages.filter((m) => m.role === 'assistant')
    .flatMap((m) => (m.parts as any[]).map((p) => String(p?.type ?? '')))
    .filter((type) => type.startsWith('tool-')).map((type) => type.slice('tool-'.length)));
}

/** Is this a language lesson? Three signals, any one enough, because the student often never
 *  types the language's English name: they click a suggested lesson, or write IN the language
 *  ("Xin chào, hôm nay mình học gì?"). So: what they typed, the vault's own page ids (a vault with
 *  `vietnamese-tones` in it is a language vault), and whether the thread has already used a
 *  speech tool. A false positive costs ~750 tokens; a miss cost the learner the ability to hear
 *  the word. */
export function isLanguageSubject(messages: UIMessage[], slugs: string[]): boolean {
  if (LANGUAGE_SUBJECT.test(studentText(messages))) return true;
  if (slugs.some((s) => LANGUAGE_SUBJECT.test(s.replace(/-/g, ' ')))) return true;
  return SPEECH_TOOLS.some((n) => toolsUsed(messages).has(n));
}

/** Everything the student has typed in this thread, as one string. */
function studentText(messages: UIMessage[]): string {
  return messages.filter((m) => m.role === 'user')
    .flatMap((m) => (m.parts as any[]).filter((p) => p?.type === 'text').map((p) => String(p.text))).join('\n');
}

/** The per-turn facts prompt.ts selects rules by. `tools` does most of the work; these are the
 *  things a tool list cannot say. Pure, so each definition is pinned by a test. */
export function turnFacts(a: {
  tools: string[]; mode: string; messages: UIMessage[]; emptyVault: boolean; bankSize: number;
  sources: { origin?: { kind?: string } }[]; readingSource: boolean; slugs?: string[];
  /** A summary of an archived earlier chat is on file (archive.ts). */
  carryover?: boolean;
}): TurnFacts {
  const tools = new Set(a.tools);
  const said = a.messages.filter((m) => m.role === 'user')
    .flatMap((m) => (m.parts as any[]).filter((p) => p?.type === 'text').map((p) => String(p.text)));
  const facts = new Set<string>();
  // The app's one-click plan (Thread.tsx) — anywhere in the thread, because the turns that WORK
  // the plan come after the message that set it.
  if (said.some((t) => t.startsWith("Run today's session"))) facts.add('plan');
  if (a.mode === 'review') facts.add('review');
  if (a.bankSize > 0) facts.add('courseBank');
  if (a.carryover) facts.add('carryover');
  if (a.emptyVault) facts.add('emptyVault');
  if (a.sources.length > 0 || a.readingSource) facts.add('sources');
  if (a.sources.some((s) => s.origin?.kind === 'video')) facts.add('videoSources');
  if (isLanguageSubject(a.messages, a.slugs ?? [])) facts.add('language');
  // Research is possible when the turn can search, read, or write what it found.
  if (['web_search', 'read_url', 'write_page'].some((t) => tools.has(t))) facts.add('research');
  return { tools, facts };
}

/** Does any available pattern plausibly cover what the student just asked about? Deliberately a
 *  LOOSE token overlap, not a judgement: the cost of a false negative is the tutor reaching for
 *  writing_draft instead, and the cost of a false positive is the bug above. Patterns arrive as
 *  "id — title" strings, so the title's words count too. */
export function relatedPattern(patterns: string[], topic: string[]): boolean {
  if (patterns.length === 0 || topic.length === 0) return false;
  const words = new Set(
    patterns.flatMap((p) => p.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)),
  );
  return topic.some((t) => words.has(t) || [...words].some((w) => w.startsWith(t) || t.startsWith(w)));
}

/** Frontend tools: no execute — the loop pauses on them (runLoop's external-tool halt); the
 *  browser supplies output via addToolOutput and the resubmit carries it back. */
export function blockTools(patterns: string[] = [], canGenerate = false): LoopTool[] {
  // code_exercise's `pattern` is an id from a RUNTIME list, not free text. Without the list in the
  // description a tutor asked for "something to DO" staged a whole prose paragraph as the pattern
  // and the block hung at input-available forever (observed on a PyTorch vault). Advertise what
  // exists — and when nothing does, say so, so the tutor reaches for another instrument instead of
  // inventing an id.
  // Ids alone were not enough: offered `stream-consumer, pytorch-bytes-to-hex-array,
  // pytorch-construct-name`, a tutor asked for "a coding exercise from the pytorch repo" staged
  // stream-consumer — the built-in SSE demo. The list has to say what each id IS so the choice can
  // be about the subject rather than the order they happen to appear in.
  const codeExerciseHelp = patterns.length > 0
    ? `Present a code_exercise block to the student and wait for their work. \`pattern\` MUST be one `
      + `of these exact ids — do not invent one, and do not put a task description here. Pick the `
      + `one whose subject matches what the student is learning:\n`
      + patterns.map((p) => `  - ${p}`).join('\n')
      // Every pattern is pre-authored, so a freshly compiled topic usually has none that fits. Told
      // only to "pick the closest", a model picks one regardless: a learner who asked for practice
      // on Python class-vs-instance variables was handed a stream-consumer exercise, which teaches
      // the wrong thing while LOOKING like the right kind of work. A near-miss is worse than a
      // different instrument, because the grade it mints attaches to the page the student asked
      // about.
      + '\nIf NONE of these is genuinely about the student\'s current subject, do not force-fit one — '
      + 'say the vault has no coding exercise for this topic yet and use a different instrument '
      + '(structured_check, math_scratchpad, writing_draft) instead.'
    : 'Present a code_exercise block to the student and wait for their work. NONE AVAILABLE right '
      + 'now: no exercises exist in this vault, so do not call this tool — use another instrument '
      + '(writing_draft, structured_check, math_scratchpad), or generate_exercise where it is on offer.';
  // The list above was read when the turn began, so it cannot name what this turn creates.
  const generatedHelp = canGenerate
    ? '\nALSO VALID: the `pattern` that generate_exercise returned with status "approved" earlier in '
      + 'THIS turn, even though it is not listed — stage it straight away.'
    : '';
  const blocks = availableBlocks().map((name) => zodTool(name, {
    description: name === 'code_exercise'
      ? codeExerciseHelp + generatedHelp
      : `Present a ${name} block to the student and wait for their work.`,
    input: BLOCK_TOOLS[name].input as z.ZodTypeAny,
  }));
  // UI tools ride the same frontend transport but are navigation, not graded work — the client
  // resolves and answers them itself (src/shared/uiTools.ts; grading never sees them because
  // pendingBlockOutputs filters on BLOCK_TOOL_NAMES).
  blocks.push(zodTool('open_source', {
    description: 'Open an ingested source (book chapter, paper, notes) in the reading surface '
      + 'beside the conversation — BRING the student to the artifact instead of describing it. '
      + 'Pass the source title as the Library shows it. Then direct their reading and probe on it.',
    input: UI_TOOLS.open_source.input as z.ZodTypeAny,
  }));
  blocks.push(zodTool('offer_write', {
    description: 'Offer the learner a one-click "write this up" button. Use ONLY in a teaching '
      + 'mode (learn/review/quiz) when you have taught something worth keeping but cannot write '
      + 'it yourself — instead of telling them to switch to freeform, call this so one click '
      + 'saves it. Pass `title` (the page name) and an optional `why`. Do not call it in freeform '
      + '(you can just write there) or for something already covered by a solid page.',
    input: UI_TOOLS.offer_write.input as z.ZodTypeAny,
  }));
  blocks.push(zodTool('speak', {
    description: 'Attach a "hear this" button to a word or short phrase, spoken aloud by the '
      + "browser's speech engine. Use for pronunciation in ANY language the learner is studying — "
      + 'essential for tone languages (Vietnamese, Mandarin, Thai) where the text alone cannot '
      + 'convey the sound. Pass `text`, a BCP-47 `lang` (e.g. "vi", "zh-CN"), and an optional '
      + '`gloss`. The client reports whether a voice was available; if not, teach from the tone '
      + 'map and point the learner to a native recording.',
    input: UI_TOOLS.speak.input as z.ZodTypeAny,
  }));
  return blocks;
}

/** Words that carry no topic, so a page whose body happens to contain them is not evidence that
 *  the vault covers what the student just asked about. Engram's `search` scores +1 per body
 *  token, so without this every page in the vault matches "what is the derivative of x" via
 *  "what"/"is"/"the" and the coverage test below would always say "covered". */
const STOPWORDS = new Set([
  'the', 'and', 'but', 'for', 'are', 'was', 'were', 'can', 'you', 'your', 'his', 'her', 'its',
  'this', 'that', 'these', 'those', 'what', 'why', 'how', 'who', 'when', 'where', 'which',
  'does', 'did', 'has', 'have', 'had', 'not', 'with', 'from', 'about', 'into', 'than', 'then',
  'them', 'they', 'there', 'here', 'some', 'any', 'all', 'more', 'most', 'much', 'many',
  'explain', 'tell', 'teach', 'show', 'help', 'want', 'like', 'know', 'learn', 'understand',
  'please', 'thanks', 'okay', 'yes', 'sure', 'next', 'again', 'let', 'lets', 'get', 'got',
]);

/** A hit at this score means a TITLE or tag matched, or three separate content words did — either
 *  way the vault has something genuinely on-topic. Body-only coincidences score below it. */
const COVERED_SCORE = 3;

/** The topic words in a student message: long enough to mean something, not a stopword. */
export function topicTokens(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^a-z0-9]+/))]
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
}



/** An opening with no ask in it: "hi", "hey there", "good morning", "i'm back".
 *
 * A greeting is not a request to be taught anything, and three separate mechanisms read it as one.
 * A new thread opening with "hi" got the LEARN framing ("teach the next suggested lesson") plus
 * the suggested-lessons list, so the tutor picked up exactly where the last session left off — a
 * learner who wanted to start something else had their old topic handed back to them. Worse,
 * topicTokens("hello") is ["hello"], so vaultGap searched the vault for it, found nothing, and
 * unlocked web research AND write_page: a greeting could send the tutor off to write a page.
 *
 * Detected by SHAPE like PROGRESS_QUESTIONS, and deliberately strict: EVERY word must be a
 * greeting word, so "hi, teach me calculus" is an ask and only "hi" is not. Kept short as a second
 * guard — a long message that happens to open with "hey" is saying something.
 */
const GREETING_WORDS = new Set([
  'hi', 'hey', 'hello', 'hiya', 'howdy', 'yo', 'sup', 'greetings', 'hullo',
  'good', 'morning', 'afternoon', 'evening', 'day',
  'there', 'again', 'back', 'here',
  'how', 'hows', 'are', 'is', 'it', 'you', 'u', 'doing', 'going', 'whats', 'what', 'up',
  'im', 'i', 'm', 's', 'we', 'so',
]);

export function isBareGreeting(text: string): boolean {
  const words = text.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if (words.length === 0 || words.length > 6) return false;
  return words.every((w) => GREETING_WORDS.has(w));
}

/** Questions ABOUT the session rather than about a subject: progress, what is next, what was
 *  covered. These must never unlock research. Their words look like topic words to topicTokens —
 *  "how far through my current goal am I" yields ["far","through","current","goal"] — so the gap
 *  check searched for them, found nothing on "current", and let the tutor research and WRITE a
 *  page. A live run answered a progress question and wrote `cuda-current-device`, matched off the
 *  word "current".
 *
 *  Detected by SHAPE, not by stripping the words: "current" is a legitimate topic (CUDA's current
 *  device, electric current), and a stopword list would blind the vault to it everywhere. */
const PROGRESS_QUESTIONS = [
  /\bhow (far|much).{0,24}\b(through|into|left|done|goal|path|way)\b/i,
  /\bhow (am|are) (i|we) doing\b/i,
  // "next" ENDS the clause in a session question ("what should I do next?") but MODIFIES a noun in
  // a subject ("the next token prediction objective"). The lookahead is the whole distinction.
  /\bwhat\b[^.?!]{0,20}\bnext\b(?!\s+\w)/i,
  /\bwhat\b[^.?!]{0,20}\b(left|remaining)\b/i,
  /\bwhat (did|have) we (cover|do|learn)/i,
  /\bwhere (am|are) (i|we)\b/i,
  /\bmy progress\b|\bhow many.{0,20}\b(pages|left|to go)\b/i,
];

/** True when the turn is asking about the SESSION, not about something to learn. */
export function isProgressQuestion(text: string): boolean {
  return PROGRESS_QUESTIONS.some((re) => re.test(text));
}

/** A page this short is a placeholder, whatever its frontmatter claims. Engram's own auto-stub
 *  body is one sentence; a real page that teaches something is not 400 characters long. */
const THIN_BODY_CHARS = 400;

/** Why the tutor is allowed to research this turn. Each kind is a different KIND of gap, and the
 *  tutor is told which — "there is no page" and "the page is guesswork" call for different work. */
export type GapReason =
  | 'empty-vault'      // nothing in the vault at all
  | 'no-page'          // pages exist, none on this topic
  | 'stub'             // the on-topic page is a stub (usually auto-created from a dangling link)
  | 'unsourced'        // the page exists but cites nothing — written from model memory
  | 'thin'             // the page exists and says almost nothing
  | 'freeform';        // not a gap: freeform and chat research by design

export interface VaultGap { reason: GapReason; slug?: string; detail: string }

/** The stub / unsourced / thin checks, shared by the search-hit path and the thread-topic
 *  fallback below — the same page is "not worth teaching from" for the same reasons whichever
 *  way vaultGap found it. `fallbackStatus` covers search hits, whose status can arrive on the
 *  hit itself instead of the page's own frontmatter; `currentTopic` only changes the wording, so
 *  the tutor knows this gap came from continuing a lesson rather than a fresh search. */
function pageGap(
  slug: string,
  page: { meta: { sources?: string[]; status?: string }; body: string },
  fallbackStatus: string | undefined,
  currentTopic: boolean,
): VaultGap | null {
  const status = page.meta?.status ?? fallbackStatus;
  const sources = page.meta?.sources ?? [];
  const body = (page.body ?? '').trim();
  const suffix = currentTopic ? ' — the lesson’s current topic' : '';
  if (status === 'stub') {
    return { reason: 'stub', slug, detail: `“${slug}” is only a stub${suffix}` };
  }
  if (sources.length === 0) {
    return {
      reason: 'unsourced', slug,
      detail: `“${slug}” cites no sources — it was written from memory, not checked${suffix}`,
    };
  }
  if (body.length < THIN_BODY_CHARS) {
    return {
      reason: 'thin', slug,
      detail: `“${slug}” is too thin to teach from (${body.length} characters)${suffix}`,
    };
  }
  return null; // a real page on the topic. Teach from it.
}

interface GapDeps {
  search: (query: string) => Promise<{ slug: string; score: number; status?: string }[]>;
  /** Only called for the single best-matching page, so this costs one file read per turn. */
  readPage: (slug: string) => Promise<{ meta: { sources?: string[]; status?: string }; body: string }>;
}

/**
 * Where the tutor's memory falls short of what the student just asked — and therefore when it may
 * go and research.
 *
 * Freeform and chat: always. Those are where a subject gets researched, sourced and compiled —
 * the reason stays `freeform` for both, so the tutor is never told it has a "gap" it merely chose
 * to look into.
 *
 * Teaching modes (`learn`/`review`/`quiz`): whenever there is a real GAP. That word is doing work.
 * The first version of this only unlocked when the vault had no page at all, which missed the more
 * common and more damaging case — a page that EXISTS but is not worth being grounded in:
 *
 *   * a `stub`, which Engram creates automatically for any prereq nobody has written yet, so
 *     "the vault has a page on it" can mean "the vault has a sentence saying it should have one";
 *   * a page with an empty `sources` list, which is the vault's own record that it was written from
 *     model memory and never verified — exactly the thing research exists to fix;
 *   * a page too short to teach from.
 *
 * In all three the tutor previously had to either teach from a placeholder or improvise, with no way
 * to go and find out. Now it researches and says which of the three it hit.
 *
 * Still deliberately narrow. A solid, sourced, substantial page wins over any search result, because
 * a page carries the student's own evidence and edges and a search result carries neither. Writing
 * stays freeform-only, so the single-writer rule is untouched.
 *
 * Failures fail CLOSED: if the vault cannot be read we do not know whether it covers the topic, and
 * staying grounded is the safer of the two wrong answers.
 */
export async function vaultGap(
  mode: Mode,
  messages: UIMessage[],
  slugs: string[],
  deps: GapDeps,
): Promise<VaultGap | null> {
  if (mode === 'freeform' || mode === 'chat') return { reason: 'freeform', detail: `${mode} mode researches by design` };
  if (slugs.length === 0) {
    return { reason: 'empty-vault', detail: 'the vault has no pages at all' };
  }

  const text = lastUserText(messages);
  // Asking about the session is not asking to be taught something: no subject means nothing to
  // research, and researching anyway writes pages nobody asked for (see PROGRESS_QUESTIONS).
  if (isProgressQuestion(text)) return null;
  // Same reason: "hello" is not a subject, and searching for it finds nothing, which reads as a
  // vault gap and unlocks research and write_page over a word the student used to say hello.
  if (isBareGreeting(text)) return null;
  const tokens = topicTokens(text);

  try {
    let slug: string;
    let fallbackStatus: string | undefined;
    let currentTopic = false;
    if (tokens.length === 0) {
      // "ok", "next", "go on" — the turn itself names no subject. That used to mean "nothing to
      // check", but a continuation is continuing SOMETHING: fall back to the page the thread's
      // last record_evidence/write_page/read_page named, and apply the same checks to it. Only
      // when the thread has no topic either (a fresh "hi") is there truly nothing to check.
      const topic = threadTopic(messages);
      if (!topic) return null;
      slug = topic;
      currentTopic = true;
    } else {
      const hits = await deps.search(tokens.join(' '));
      const best = hits.find((h) => h.score >= COVERED_SCORE);
      if (!best) {
        return { reason: 'no-page', detail: 'no page covers what the student just asked about' };
      }
      slug = best.slug;
      fallbackStatus = best.status;
    }

    // There IS an on-topic page. Whether it is worth teaching from is a different question.
    const page = await deps.readPage(slug);
    return pageGap(slug, page, fallbackStatus, currentTopic);
  } catch (e) {
    console.error('[vault-gap] check failed, treating the turn as covered:', e);
    return null;
  }
}

/**
 * The course bank's session tools — available in EVERY mode, because drilling a banked problem is
 * a teaching activity, not a vault-writing one. The contract they serve (courseBank.ts): banked
 * problems are drilled VERBATIM, so course_problems hands the tutor the exact text plus a stable
 * id, and mark_course_problem is how a correct answer reaches the bank's spacing.
 */
export function buildCourseTools(vault: string, student: string): LoopTool[] {
  return [
    zodTool('course_problems', {
      description: 'The next banked course problems (past exams, problem sets) worth drilling — '
        + 'never-answered first, then correct-longest-ago. Each comes with a stable id and its '
        + 'VERBATIM text: present that text word for word as the prompt of a quick_check or '
        + 'structured_check; never paraphrase it.',
      input: z.object({
        k: z.number().int().min(1).max(5).optional().describe('how many problems (default 5)'),
      }),
      execute: async ({ k }) => {
        const problems = nextProblems(vault, student, k ?? 5);
        return problems.length
          ? {
            problems: problems.map((p) => ({
              id: p.id, source: p.source, n: p.n, text: p.text,
              ...(p.answer ? { answer: p.answer } : {}),
              ...(p.lastCorrect ? { lastCorrect: p.lastCorrect } : {}),
            })),
          }
          : { problems: [], note: 'the course bank is empty — no problem set or past exam has been added' };
      },
    }),
    zodTool('mark_course_problem', {
      description: 'Record that the learner just answered a banked course problem correctly in a '
        + 'graded block — spacing uses it to stop re-asking. Call it alongside record_evidence, '
        + 'never for an answer that was not graded correct.',
      input: z.object({
        id: z.string().describe('the problem id from course_problems, e.g. "midterm-2#3"'),
      }),
      execute: async ({ id }) => ((await markCorrect(vault, id, student))
        ? { marked: id }
        : { error: `no banked problem with id "${id}"` }),
    }),
  ];
}

/**
 * Frontier research: "what is the newest work on X" answered by LOOKING — arXiv + Crossref,
 * sorted by recency — never from training memory, whose cutoff is exactly what the question is
 * about. Every mode gets it: asking about the frontier is a reading activity, not a vault write.
 * `fetchImpl` injected for tests.
 */
export function buildFrontierTools(
  vault?: string, fetchImpl: typeof fetch = fetch,
  // yt-dlp seams, injected by tests so no suite ever needs the binary or a network.
  video: { search?: typeof searchVideos; transcript?: typeof fetchVideoTranscript } = {},
): LoopTool[] {
  return [
    zodTool('find_recent_papers', {
      description: 'Search the live literature indices (arXiv preprints + Crossref published '
        + 'work) for the NEWEST papers on a topic, sorted by date. Use this whenever the student '
        + 'asks what is new, recent, state-of-the-art, or frontier in any field — your training '
        + 'knowledge has a cutoff and this tool does not. Present results with their dates and '
        + 'offer to ingest any of them (ingest_paper with the pdfUrl) as course pages.',
      input: z.object({
        topic: z.string().describe('the research topic, e.g. "KV cache compression"'),
      }),
      execute: async ({ topic }) => {
        try {
          const { papers, sourceErrors } = await findRecentPapers(topic, fetchImpl);
          return {
            papers,
            ...(sourceErrors.length ? { note: `partial results — ${sourceErrors.join('; ')}` } : {}),
          };
        } catch (e: any) {
          return { error: `could not reach the literature indices: ${e?.message ?? e}` };
        }
      },
    }),
    zodTool('paper_references', {
      description: 'The references of an INGESTED paper or book chapter, parsed from the source '
        + 'itself — citation chasing. Use when the student wants to go deeper than the current '
        + 'paper: present the actionable ones (those with a url) as next reads and offer '
        + 'ingest_paper (pdfUrl when present, else url). Entries without an id are listed for '
        + 'manual searching — say so.',
      input: z.object({
        title: z.string().describe('the source title as the Library shows it'),
      }),
      execute: async ({ title }) => {
        if (!vault) return { error: 'no vault configured for reference lookup' };
        const want = title.trim().toLowerCase();
        const entry = readQueue(vault).find((e) => e.chapter?.startsWith('raw/')
          && (e.title?.toLowerCase().includes(want) || e.book?.toLowerCase().includes(want)));
        if (!entry) return { error: `no ingested source matches "${title}"` };
        try {
          const { readFileSync } = await import('node:fs');
          const { join } = await import('node:path');
          const refs = extractReferences(readFileSync(join(vault, entry.chapter), 'utf8'));
          return refs.length
            ? { source: entry.title, references: refs }
            : { source: entry.title, references: [], note: 'no references section found in this source' };
        } catch (e: any) {
          return { error: `could not read the source: ${e?.message ?? e}` };
        }
      },
    }),
    zodTool('find_canonical_sources', {
      description: 'The LOAD-BEARING literature of a field: Crossref sorted by citation count — '
        + 'who to read first, not what is newest. Use it when a student is STARTING a subject, so '
        + 'you can route them to the canonical human artifacts (and name the researchers behind '
        + 'them) rather than teaching from your own memory. Offer to ingest the best ones.',
      input: z.object({
        topic: z.string().describe('the field or topic, e.g. "spaced repetition learning"'),
      }),
      execute: async ({ topic }) => {
        try {
          return await findCanonicalPapers(topic);
        } catch (e: any) {
          return { error: `could not reach the literature index: ${e?.message ?? e}` };
        }
      },
    }),
    zodTool('find_video', {
      description: 'Search YouTube for teaching videos on a topic (yt-dlp, no API key). Returns '
        + 'title, url, channel, durationSeconds, views. Prefer a short well-viewed explainer over '
        + 'a long lecture unless the student asked for depth. Then call video_transcript on your '
        + 'pick to find the EXACT passage, and assign it with a watch_video block '
        + '(startSeconds/endSeconds) — never make the student scrub a 40-minute video for a '
        + '3-minute idea.',
      input: z.object({
        query: z.string().describe('what to search for, e.g. "quadratic formula derivation"'),
        limit: z.number().int().min(1).max(10).optional().describe('results to return (default 5)'),
      }),
      execute: async ({ query, limit }) => {
        try {
          return { videos: await (video.search ?? searchVideos)(query, limit ?? 5) };
        } catch (e: any) {
          return { error: `video search failed: ${e?.message ?? e}` };
        }
      },
    }),
    zodTool('video_transcript', {
      description: "A YouTube video's own captions as a timestamped transcript ([M:SS] marks), no "
        + 'download. Use it BEFORE assigning watch_video: find where the topic is actually '
        + 'covered, convert the [M:SS] you picked to seconds, and pass startSeconds/endSeconds so '
        + 'the assignment is the snippet, not the whole video. Works for any YouTube URL, '
        + 'ingested or not.',
      input: z.object({
        url: z.string().describe('the YouTube URL from find_video or the student'),
      }),
      execute: async ({ url }) => {
        try {
          const { title, markdown } = await (video.transcript ?? fetchVideoTranscript)(url);
          // A long lecture's transcript can be book-sized; cap what enters the turn and say so —
          // the tutor can still deep-link anywhere the kept range covers.
          const capped = markdown.length > 16_000;
          return {
            title,
            transcript: capped ? markdown.slice(0, 16_000) : markdown,
            ...(capped ? { note: 'transcript truncated at 16k characters — the tail is not shown' } : {}),
          };
        } catch (e: any) {
          return { error: `could not fetch the transcript: ${e?.message ?? e}` };
        }
      },
    }),
  ];
}

export function createTutorSession(
  lw: Engram, cfg: HarnessConfig,
  opts: { model?: ChatModel; now?: () => Date } = {},
) {
  // Keep thread state here; resolve the configured model inside each respond call.

  async function bootstrap(mode: Mode, slugs: string[], greeting = false): Promise<string> {
    const activeGoal = readGoal(cfg.vault);
    const [state, lessonsRes] = await Promise.all([
      lw.call('get_student_state', { student: cfg.student }),
      // A page-kind goal narrows next_lessons to the prerequisite walk toward it (queries.ts's
      // unmetPrereqs) instead of the whole-vault frontier. Guarded: next_lessons errors on a goal
      // that is not a real page, and a stale goal must not break the session — fall back to the
      // unscoped call and let the goal line still report itself.
      (async () => {
        if (activeGoal?.kind === 'page') {
          try { return await lw.call('next_lessons', { student: cfg.student, goal: activeGoal.slug }); }
          catch (e) { console.error('[goal] next_lessons rejected goal', activeGoal.slug, e); }
        }
        return lw.call('next_lessons', { student: cfg.student });
      })(),
    ]);
    const lessons = lessonsRes.lessons ?? [];
    // Path-kind goals get their progress folded in so the tutor can resume at the right step.
    let goalCtx = activeGoal as any;
    if (activeGoal?.kind === 'path') {
      try {
        const doc = await lw.call('read_path', { slug: activeGoal.slug });
        // pathProgress already carries the path's title, so it must not be set separately here.
        goalCtx = { ...activeGoal, ...pathProgress(doc, state) };
      } catch (e) {
        console.error('[goal] read_path failed for goal', activeGoal.slug, e);
      }
    }
    const ctx = buildBootstrapContext({
      voice: cfg.voice,
      mode, state, greeting,
      lessons,
      reviewsDue: lessons.filter((l: any) => l.reason === 'review-due').map((l: any) => l.slug),
      ankiLapses: recentLapses(cfg.vault),
      goal: goalCtx,
      emptyVault: slugs.length === 0,
      courseBank: readBank(cfg.vault),
    });
    // Ground the model in the REAL page ids — small models otherwise invent slugs like
    // "derivatives-introduction" and every downstream slug-taking call fails. Capped at scale:
    // see slugListLine.
    const relevant = [
      ...lessons.map((l: any) => l.slug),
      ...(goalCtx?.pages ?? []),
      ...readBank(cfg.vault).map((p) => `course-${p.source}`),
    ];
    return `${ctx}\n${slugListLine(slugs, relevant)}`;
  }

  // Block/tool names a protocol-failing model writes as literal `name:` prose lines. Anchored to
  // a line start (optionally behind markdown heading marks, which the 7B run produced) so a
  // sentence that merely discusses "a quick_check" never matches.
  const PSEUDO_BLOCK_RE = /(^|\n)[ \t]*(?:#{1,6}[ \t]+)?(?:quick_check|write_page|record_evidence|quiz|code_exercise|structured_check|math_scratchpad|label_diagram)[ \t]*:/;

  function turnError(e: unknown): string {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[turn-error]', msg);
    return explainTurnError(e);
  }

  // Which mode each thread's LAST turn ran in. Session context is first-turn-only, so a mid-thread
  // mode switch left the tutor acting on the context of the mode the learner left (a decay sitting
  // watched "review" answered from a history where nothing was due). In-memory on purpose:
  // post-restart the map is empty and no re-injection happens — pre-existing behavior, not a new
  // failure.
  const lastModeByThread = new Map<string, Mode>();

  // Pages a thread has already been told are ungrounded. vaultGap re-derives the same gap on every
  // turn until the page is rewritten, and a warning repeated under every answer is one the learner
  // learns to read past. In-memory like lastModeByThread: after a restart they are told once more,
  // which is the harmless direction to be wrong in.
  const groundingToldByThread = new Map<string, Set<string>>();

  async function respond(
    messages: UIMessage[], mode: Mode, threadId = CHAT_THREAD_ID, signal?: AbortSignal,
  ): Promise<Response> {
    // Snapshot one adapter per turn: UI saves affect the next request, not an in-flight loop.
    const model = opts.model ?? chatModelFor('tutor', cfg);
    const searchModelId = opts.model || process.env.LW_MOCK_MODEL
      ? undefined : cfg.models?.tutor?.model;

    // Graded from the server's record of each block, never the client's copy of its input.
    const pending = trustedPendingBlocks(cfg.vault, threadId, pendingBlockOutputs(messages));
    // Blocks this turn graded, and later the ids among them whose evidence LANDED: only those are
    // marked graded in the ledger (once the thread saved), so a grade whose evidence was lost
    // stays gradable and a grade whose evidence landed can never be credited again.
    const gradedBlocks: { id: string; evidence: { slug: string; kind: string }[] }[] = [];
    const landedIds: string[] = [];
    // A PURE grading turn is the client's auto-resubmit: the history still ENDS on the answered
    // block, no new words. A stranded block swept from earlier history (its grading continuation
    // was aborted) arrives ALONGSIDE a fresh user message — the stale grade lands, but the new
    // words deserve a full turn: block tools available, vaultGap consulted, mode switch honored.
    const resubmitPending = pending.length > 0 && messages[messages.length - 1]?.role === 'assistant';
    const userTurn = (text: string): ChatMessage => ({ role: 'user', content: [{ type: 'text', text }] });

    // Everything slow (grading, bootstrap, model turns) runs INSIDE the stream's execute so the
    // HTTP response starts immediately — the client flips to "running" and can show a working
    // indicator during grading instead of a dead pause.
    return createUiStream({
      // Continuation, not a new sibling message: when this response is a resubmit whose incoming
      // history already ends in an assistant message (the block output that triggered the
      // resubmit), createUiStream puts THAT message's id on the outgoing 'start' chunk. The client
      // (ai@7's AbstractChat.makeRequest) seeds its streaming state from a snapshot of that same
      // last message and only REPLACES it in place when the ids match — without this, the ids
      // mismatch (a fresh one vs the snapshot's), the client falls back to pushing the
      // snapshot-plus-new-content as an extra sibling message, and the turn-1 content (e.g.
      // "Let's warm up.") ends up rendered twice.
      originalMessages: messages,
      // Server-side turn persistence (the disconnect fix): the client's own PUT only happens when
      // ITS stream finishes, so a disconnect mid-answer lost the assistant turn the server had
      // completed. createUiStream mints response ids in the same format the client does, so this
      // save and the client's PUT converge in saveThread's union-by-id.
      onEnd: ({ messages: finalMessages, responseMessage }) => {
        try {
          saveThread(cfg.vault, threadId, finalMessages as unknown[]);
          markBlocksGraded(cfg.vault, threadId, landedIds);
        } catch (e) {
          console.error('[server-side thread save]', e);
        }
        // Spec E: a teaching turn's concepts compile into vault pages in the background, through
        // the existing compile pipeline (ingest.ts). Fire-and-forget and fully isolated from the
        // save above — a broken lesson-notes queue must never touch the learner's turn, which has
        // already been served and persisted by the time this runs.
        try {
          const turn = lessonTurnFromParts(
            threadId, threadTopic(finalMessages), (opts.now?.() ?? new Date()).toISOString(),
            responseMessage,
          );
          const teaching = isTeachingTurn(turn, {
            gradingOnly: resubmitPending,
            bareGreeting: isBareGreeting(lastUserText(finalMessages)),
            progressQuestion: isProgressQuestion(lastUserText(finalMessages)),
            chat: mode === 'chat',
          });
          if (teaching) {
            void enqueueLessonNotes(cfg.vault, turn, { lw, cfg })
              .catch((e) => console.error('[lesson-notes] could not queue this turn:', e));
          }
        } catch (e) {
          console.error('[lesson-notes] could not queue this turn:', e);
        }
      },
      // Surface failures to the learner ("degrade loudly") — and to journalctl. A model throw
      // mid-run propagates out of execute and lands here as an error chunk on the open stream.
      // Client disconnect propagation (T1): the request's own signal feeds the stream, and the
      // stream's combined signal (below) feeds the loop, so an abandoned turn stops the provider
      // request instead of streaming tokens nobody will see.
      signal,
      onError: turnError,
      // A turn the idle watchdog ended because the provider went quiet says so; Stop and a
      // superseding send stay silent.
      abortText: stalledText,
      // A model that answered with neither prose nor a block has still ended the turn, and
      // silence reads as the app breaking. Say what happened and what to do about it.
      emptyText: `${cfg.models?.tutor?.model ?? 'The tutor model'} returned nothing for this turn — `
        + 'no answer and no block staged. Nothing you did was lost. Send your message again, or '
        + 'point the tutor role at a different model from the model badge in the top bar.',
      execute: async (writer, runSignal) => {
        // A passage the learner selected in the reader and asked about: the document is open and
        // that text is on their screen. See turnBlockTools — open_source is withheld for the turn.
        const readingSource = isSelectedPassage(lastUserText(messages));

        // Read before grading: a grade's evidence is repaired against the same list the guard
        // repairs a record_evidence slug against.
        const slugs = await lw.listSlugs();
        // 1. Grade fresh block outputs BEFORE the model sees them.
        const grades: Awaited<ReturnType<typeof gradeBlockOutput>>[] = [];
        for (const p of pending) {
          // A grader that throws must never take the TURN down with it. One malformed checker arg
          // (a boolean `expected` reaching a string normaliser) threw here, the exception escaped
          // to the turn handler, and the learner got a completely empty reply to "ok next" — no
          // text, no block, no error, nothing to retry. The grade is the recoverable part: a
          // 'reviewed' verdict lets the turn continue and the tutor respond to the work, while the
          // real cause goes to the log where it can be fixed.
          let grading: Awaited<ReturnType<typeof gradeBlockOutput>>;
          try {
            grading = await gradeBlockOutput(p.tool, p.input, p.output, cfg, { keyId: p.toolCallId });
          } catch (e) {
            const why = (e as Error)?.message ?? String(e);
            console.error(`[grade-error] ${p.tool}: ${why}`);
            grading = {
              verdict: 'ungraded',
              source: 'model',
              retryable: true,
              detail: `Could not grade this answer (${why}). Your answer is saved; retry grading after fixing the issue. This is not an incorrect answer. Any tutor feedback is unverified.`,
              evidence: [],
            };
          }
          // Credits are keyed by the page the guard will look up: a block staged on 'arith-basics'
          // credited 'arith-basics' while record_evidence('arith-basics') was repaired to 'arith',
          // so the only evidence the grade earned was refused for good.
          grading.evidence = grading.evidence.map((e) => ({ ...e, slug: repairSlug(e.slug, slugs) }));
          p.output.grading = grading; // model sees student work + machine grade together
          grades.push(grading);
          if (grading.verdict !== 'ungraded') gradedBlocks.push({ id: p.toolCallId, evidence: grading.evidence });
        }

        const mcpTools = guardMcpTools(
          await lw.tools(), cfg.student, slugs, grades.flatMap((g) => g.evidence), cfg.vault,
        );
        // Research rides with the vault-writing tools in freeform and chat, and unlocks in teaching
        // modes wherever the vault has a GAP — no page, a stub, an unsourced page, a page too thin
        // to teach from. See vaultGap above for why each of those counts.
        //
        // NOT on a grade turn: vaultGap keys off the last USER text, which on a block submission is
        // the already-answered message that staged the block — re-running it re-issues the same
        // research directive over the graded card, so the tutor re-researches and re-teaches the
        // whole topic instead of landing the grade.
        const gap = resubmitPending ? null : await vaultGap(mode, messages, slugs, {
          search: async (query) => {
            const res = await lw.call('search', { query });
            // engram sets `note` when embeddings were unavailable and the results fell back to a
            // weaker match — surface it once per turn rather than let a degraded gap-check pass
            // for a healthy one.
            const note = searchNote(res);
            if (note) console.error('[search] degraded:', note);
            return searchHits(res);
          },
          readPage: async (slug) => (await lw.call('read_page', { slug })).page,
        });
        // A researched topic must be able to LAND. Teaching modes used to research a gap and then
        // hold no way to keep what they found: the tutor taught it, the harness demanded
        // record_evidence for the grade, and the guard refused the slug because no such page
        // existed — so a learner who answered correctly was told "evidence not recorded" and the
        // work evaporated. write_page unlocks on exactly the gaps that opened research, so the page
        // the tutor just grounded in real sources becomes the page the evidence attaches to.
        // The single-writer rule is untouched: write_page IS Engram's tool, so Engram still does
        // every write.
        // Chat has every capability freeform has; what separates them is the prompt (see
        // chat-system-prompt.md) and the forcing notes below, which chat never gets.
        const openMode = mode === 'freeform' || mode === 'chat';
        const canWrite = openMode || gap !== null;
        const activeMcp = mcpTools.filter((t) => openMode
          || TEACH_TOOLS.includes(t.name)
          || (canWrite && t.name === 'write_page'));

        const webTools = gap ? buildWebTools(cfg, searchModelId) : { tools: [], serverTools: [] };
        const hasWebSearch = [...webTools.tools, ...webTools.serverTools].some((t) => t.name === 'web_search');
        // ingest_paper needs cfg (to queue) AND lw (to kick a background compile) — same
        // open-mode gate as writing: a subject gets researched, sourced, and compiled in freeform
        // or chat; teaching modes stay grounded in the vault.
        const ingestTools = openMode ? buildIngestTools(lw, cfg) : [];
        // Open modes only, like every other content-creating tool: the tutor can commission a NEW
        // coding exercise when a learner wants practice no ladder covers. The result is pending
        // review — the tutor must say so, not promise the exercise for this session.
        const generateTool: LoopTool[] = !openMode ? [] : [
          zodTool('generate_exercise', {
            description: 'Author a new coding exercise — for subjects where CODE IS THE SKILL: '
              + 'programming itself, or a domain the student chose to practice through code (data '
              + 'analysis, scripting, infra). Non-coding subjects take their own applied routes '
              + '(structured_check, math_scratchpad, label_diagram) — do not code-ify them uninvited. '
              + 'Family "function" (the default): one plain function, JSON args in, JSON value out, '
              + 'graded by deep comparison. '
              + 'Family "manifest": the student writes a YAML manifest from an exam-style task '
              + '(Kubernetes/CKA prep, CI configs, any YAML-configured system), graded by '
              + 'mechanical assertions over the parsed document. '
              + 'Family "cluster": a LIVE Kubernetes sandbox — a real namespace is set up broken '
              + '(bad image tag, selector matching nothing, missing ConfigMap key) and the student '
              + 'fixes it with kubectl in their own terminal, graded on live cluster state. Use it '
              + 'when the student wants hands-on troubleshooting or asks for a sandbox; use '
              + '"manifest" when the skill is writing YAML from a spec. The first cluster exercise '
              + 'on a machine takes a minute or two (the cluster is built once, then reused); needs '
              + 'kind, kubectl and Docker, and fails loudly with the fix when one is missing. '
              + 'Family "exec": the student writes a WHOLE PROGRAM in a named runtime (python3, '
              + 'bash, ruby, node, sqlite, ...), judged per test case on stdin/argv in and exact '
              + 'stdout out — use it for algorithm practice, CLI tools, text processing, and any '
              + 'language the student wants that their machine has. The sqlite runtime judges SQL: '
              + 'each case is a schema+data fixture and the expected rows of the student\'s query. '
              + 'Family "stream": async-generator-over-byte-chunks (SSE, NDJSON, line protocols, '
              + 'framing). The result is verified mechanically; one that passes is usable at once — '
              + 'stage it with code_exercise using the returned pattern. One that fails is rejected: '
              + 'say so, and do not call this again with the same content.',
            input: z.object({
              pattern: z.string().describe('kebab-case pattern id, e.g. dilution-calculator'),
              description: z.string().describe('what the exercise should teach, 1-3 sentences'),
              family: z.enum(['function', 'manifest', 'cluster', 'exec', 'stream']).optional()
                .describe('function (default) for any-domain computations; manifest for YAML-writing tasks (e.g. Kubernetes); cluster for hands-on kubectl troubleshooting in a live sandbox; exec for whole programs in a chosen language; stream only for byte-stream parsing'),
              runtime: z.enum(['python3', 'bash', 'ruby', 'node', 'typescript', 'sqlite', 'c', 'rust', 'cuda', 'go', 'java']).optional()
                .describe('exec family only: which runtime the program targets. node and typescript always work (the app itself runs them); python3/bash/ruby need a local install; sqlite needs the sqlite3 shell and judges SQL against an in-memory database; c needs cc, rust needs rustc; go and java run in Docker containers and need Docker running with the image pulled. Generation fails loudly with the exact fix when something is missing.'),
              environment: z.enum(['redis', 'postgres']).optional()
                .describe('exec family only: a real service composed up fresh for every suite run — the program gets its connection string via REDIS_URL / DATABASE_URL. Needs Docker with the compose plugin and the image pulled; generation fails loudly with the exact fix when it is missing. Use for exercises about caching, queues, SQL — anything worth practicing against the real thing.'),
            }),
            execute: async ({ pattern, description, family, runtime, environment }) => {
              const slug = pattern.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
              if (builtinPatterns(cfg.vault).includes(slug) || listGenerated(cfg.vault).some((e) => e.pattern === slug)) {
                return { error: `an exercise for "${slug}" already exists` };
              }
              try {
                const ex = await generateExercise(cfg.vault, slug, description, {
                  generate: compileGenerate(cfg), modelName: cfg.models.compile.model,
                }, family ?? 'function', runtime, environment);
                return tutorReport(ex);
              } catch (e: any) {
                return { error: e?.message ?? String(e) };
              }
            },
          }),
        ];

        // STRUCTURAL "let a win land" (rule 1a): in a pure grading turn — block outputs arriving,
        // no new words from the student — the block tools are WITHHELD, not just discouraged. Two
        // live probes showed the model asks the right next-step question and then stages a block
        // over it anyway; wording was tried twice and did not hold. With the tools absent the
        // offer is the only possible ending, and the student's "yes" is a real user turn where
        // the tools return. open_source stays available: navigation is not staging work.
        const gradingOnly = resubmitPending;
        // A greeting that opens the thread withholds EVERY tool: the bootstrap already carries all
        // the reply needs (what is due, what is suggested). With tools on offer, a live GPT-6 turn
        // answered from the bootstrap, called next_lessons to fetch the same list again, then wrote
        // the whole greeting a second time from the result.
        const greetingOnly = isBareGreeting(lastUserText(messages))
          && !messages.some((m) => m.role === 'assistant');
        const serverTools = greetingOnly ? [] : webTools.serverTools;
        const sources = readSources(cfg.vault);
        const tools: LoopTool[] = [
          ...activeMcp,
          // No bank, no tools: two schemas describing problems that do not exist were sent on
          // every turn of every learner who never uploaded a problem set.
          ...(readBank(cfg.vault).length > 0 ? buildCourseTools(cfg.vault, cfg.student) : []),
          ...buildFrontierTools(cfg.vault),
          ...buildRecallTools(cfg.vault),
          ...webTools.tools, ...ingestTools, ...generateTool,
          // Read per turn, not per boot: an exercise mined or generated mid-session becomes
          // stageable in the very next turn.
          ...turnBlockTools(gradingOnly, patternChoices(cfg.vault), readingSource,
            topicTokens(lastUserText(messages)), generateTool.length > 0),
        ].filter((tool) => !greetingOnly
          // A one-click "write this up" exists for modes that cannot write. In an open mode it is
          // a button that does what the model could just do.
          && !(openMode && tool.name === 'offer_write')
          && toolFitsTurn(tool.name, {
            language: isLanguageSubject(messages, slugs),
            used: toolsUsed(messages),
            research: gap !== null || openMode,
            hasSources: sources.length > 0,
            hasVideoSources: sources.some((s) => s.origin?.kind === 'video'),
            lastUserText: lastUserText(messages),
          }));
        // Read per turn, but the file only changes on a reset, so every turn of one chat sends the
        // same bytes and the cached prefix holds.
        const carryover = readCarryover(cfg.vault);
        const system = `${buildInstructions(turnFacts({
          tools: [...tools, ...serverTools].map((t) => t.name), mode, messages,
          emptyVault: slugs.length === 0, bankSize: readBank(cfg.vault).length,
          sources, readingSource, slugs, carryover: carryover !== null,
        }), mode === 'chat' ? 'chat' : 'tutor',
        carryover ? { date: carryoverDate(carryover), summary: carryover.summary } : undefined)}\nThe student's id is "${cfg.student}" — always pass exactly this as the \`student\` argument.`
          + (gradingOnly
            ? '\nTHIS TURN: the block tools are withheld — it is a grading turn. Deliver the grade, record evidence, and END on your offer of the next step; the student will answer.'
            : greetingOnly
              ? '\nTHIS TURN: every tool is withheld — the student only greeted you, and the SESSION CONTEXT already holds what you need. Answer from it.'
              : '');

        const isFirstTurn = messages.filter((m) => m.role === 'assistant').length === 0;
        // A mode switch mid-thread re-arms the context injection (see lastModeByThread above).
        // Block submissions are excluded: they arrive under the mode that staged the block, and a
        // grade turn must stay a grade turn.
        const prevMode = lastModeByThread.get(threadId);
        const modeSwitched = !isFirstTurn && !resubmitPending && prevMode !== undefined && prevMode !== mode;
        lastModeByThread.set(threadId, mode);
        // Context placement is a caching decision as much as a prompting one. The transcript's
        // prefix (system + history) is what the anthropic adapter's cache breakpoints reuse turn
        // to turn, so per-turn HARNESS notes must sit at the TAIL — a message prepended before
        // the history shifts every byte of it and forces a full input re-read this turn AND next
        // (when the prepend disappears again). Only the first turn's bootstrap leads, where it is
        // the natural head of a brand-new transcript.
        const leading: ChatMessage[] = [];
        const trailing: ChatMessage[] = [];
        const openedWithGreeting = isBareGreeting(lastUserText(messages));
        if (isFirstTurn) leading.push(userTurn(await bootstrap(mode, slugs, openedWithGreeting)));
        else if (modeSwitched) trailing.push(userTurn(
          `HARNESS: the student just switched the tutor mode to ${mode.toUpperCase()}. `
          + 'Fresh session context follows — trust it over anything earlier in this conversation '
          + '(mastery and due reviews may have changed since the conversation started).\n\n'
          + await bootstrap(mode, slugs, openedWithGreeting),
        ));
        // The thread's stance (/beginner|/intermediate|/advanced — stanceStore.ts) rides EVERY
        // turn while set, as a tail note under the same Tier-2 cache-prefix rule as the notes
        // below: after the history, so the cached prefix stays byte-stable. It leads the other
        // tail notes because it frames HOW the work they direct (research, grading) should read.
        const stance = readStance(cfg.vault, threadId);
        // 10c, next to the work rather than 150 lines up. A local 14B honoured the rule on one turn
        // and taught with no instrument at all on the next, which is the same failure the reader
        // note fixed: an abstract directive ("stage a block") does little, naming the tool works.
        // Skipped on a grading turn — 1a owns that one, and it must end on the offer, not a block —
        // and on a bare command turn, which has no words to teach about yet.
        // ...and on a bare greeting, which has no subject to produce anything about. Forcing a
        // block there is what made "hi" open with an exercise on last session's topic.
        // ...and never in chat, where the learner decides what a turn is for (chat-system-prompt.md
        // rule 3: a check is offered, not forced).
        if (mode !== 'chat' && !gradingOnly && !readingSource && lastUserText(messages).trim()
          && !isBareGreeting(lastUserText(messages))) trailing.push(userTurn(
          'HARNESS: end this turn on something the student PRODUCES, not on prose. If nothing more '
          + 'specific fits, call `writing_draft` asking them to put the idea in their own words with '
          + 'a 2-4 point rubric; use `quick_check` only as a first-contact calibration. A turn that '
          + 'just explains is a turn they read rather than learned from.',
        ));
        // The student NAMED a subject this turn. 2c says the session context decides what to start
        // and never what to interrupt, but a named topic is not an interruption to negotiate — it
        // is the turn. A learner who asked to be taught gradient checkpointing was opened with an
        // SSE-stream exercise instead, because stream-consumer happened to be due; the asked-for
        // topic only appeared in a second block. Prose 40 lines up did not stop it, so the turn
        // carries it.
        // Not in chat either: there is no lesson plan for a named topic to override.
        const namedTopic = mode !== 'chat' && !gradingOnly && !readingSource
          && !isProgressQuestion(lastUserText(messages))
          && !isBareGreeting(lastUserText(messages))
          && topicTokens(lastUserText(messages)).length > 0;
        if (namedTopic) trailing.push(userTurn(
          'HARNESS: the student named a subject in this message. Teach THAT — every block this turn '
          + 'is about it. Reviews and frontier suggestions are for turns where they named nothing; '
          + 'if something due genuinely matters, finish what they asked for first, then say what '
          + 'you are switching to and why.',
        ));
        if (stance) trailing.push(userTurn(
          `HARNESS STANCE (persists for this thread): teach at ${stance} level — `
          + `${STANCE_INSTRUCTIONS[stance]}. Research accordingly.`,
        ));
        // The unlock is decided per turn, so it can happen mid-conversation — after the bootstrap
        // has already been sent. Say it here or the tutor holds a tool it was told it does not have.
        // The REASON goes in too: "there is no page" and "the page is unsourced guesswork" call for
        // visibly different work, and the second one should not be taught from as if it were fine.
        if (gap && gap.reason !== 'freeform' && hasWebSearch) trailing.push(userTurn(
          `HARNESS: your memory has a gap here — ${gap.detail}. `
          + 'web_search and read_url are unlocked for this turn. Research it, cite what you read '
          + 'in your answer, and teach from that rather than from '
          + `${gap.slug ? 'the existing page' : 'memory'}. `
          + `write_page is unlocked too: once you have researched it, ${gap.slug ? `rewrite “${gap.slug}”` : 'write the page'} `
          + 'with the sources you actually read in its `sources` frontmatter, BEFORE you record any '
          + 'evidence — evidence attaches to a page, so a topic with no page loses the student\'s '
          + 'work entirely. Write the page first, then grade, then record against that slug.',
        ));
        if (readingSource) trailing.push(userTurn(mode === 'chat'
          ? 'HARNESS: this came from the reader — the source is ALREADY open beside the conversation '
            + 'and the quoted passage is on the student\'s screen. Do not re-open it (open_source is '
            + 'withheld this turn). Explain the passage, grounded in it and the rest of the source; '
            + 'offer a quick check on it only if one would help.'
          : 'HARNESS: this came from the reader — the source is ALREADY open beside the conversation '
            + 'and the quoted passage is on the student\'s screen. Do not re-open it (open_source is '
            + 'withheld this turn). Explain the passage, then END THE TURN ON A BLOCK about it: '
            + '`writing_draft` asking them to put the passage in their own words (with a rubric), or '
            + '`quick_check` on the one claim it makes that they could get wrong. Naming the '
            + 'instrument is not optional — a turn that only explains is a turn they read.',
        ));
        if (grades.length) trailing.push(userTurn(
          `HARNESS: graded block results attached above: ${grades.map((g) => `${g.verdict} (${g.detail})`).join('; ')}. `
          + `You MUST now call record_evidence for: ${JSON.stringify(grades.flatMap((g) => g.evidence))} — then respond to the student.`,
        ));

        // Inline asides (spec's Approved design, "Afterwards"): the learner may have asked one or
        // more aside questions about the LAST assistant message — a separate model call
        // (asideRoute.ts) that never touches this thread's turn count and leaves the pending
        // block still unanswered. Told here, at the tail like every other HARNESS note, so the
        // tutor accounts for what the student already knows instead of re-explaining it or
        // mistaking the aside's own question for the one it is actually waiting on.
        const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
        const asideParts = ((lastAssistant?.parts ?? []) as any[])
          .filter((p) => p?.type === 'data-aside' && p?.data);
        if (asideParts.length) trailing.push(userTurn(
          'HARNESS: while answering, the student asked aside questions about your last message: '
          + asideParts.map((p) => `"${p.data.question}" → ${firstSentence(p.data.answer)}`).join('; ')
          + '. They have that explanation already — build on it, do not repeat it, and still '
          + 'expect their answer to your pending question.',
        ));

        // Rule 8 asks the tutor to pass `resolves` when a graded answer shows a recorded
        // misconception corrected, and it requires QUOTING the recorded text — which the tutor has
        // to remember from a tool result several turns back. It did not: a learner explained
        // retain_graph correctly, earned explained-correctly, and the confusion stayed on the
        // record, so the repair queue would propose it again forever.
        //
        // The harness knows both halves — which pages this turn graded, and what confusions those
        // pages carry — so it hands over the exact strings rather than asking the model to recall
        // them. Only for pages graded WELL: a struggle is not a repair.
        const passed = new Set(grades.flatMap((g) => g.evidence)
          .filter((e: any) => e.kind === 'explained-correctly' || e.kind === 'applied-correctly'
            || e.kind === 'rubric-passed')
          .map((e: any) => e.slug));
        if (passed.size > 0) {
          const state = await lw.call('get_student_state', { student: cfg.student })
            .catch(() => ({})) as Record<string, any>;
          const open = [...passed]
            .map((slug) => ({ slug, ms: (state?.[slug]?.misconceptions ?? []) as string[] }))
            .filter((x) => x.ms.length > 0);
          if (open.length) trailing.push(userTurn(
            `HARNESS: ${open.map((x) => `"${x.slug}" still carries: ${x.ms.map((m) => JSON.stringify(m)).join(', ')}`).join('; ')}. `
            + 'If the work you just graded shows one of these actually corrected, pass `resolves` '
            + 'with that string COPIED EXACTLY on the record_evidence call for that page — a '
            + 'confusion nobody resolves returns in every future session plan. If the work did not '
            + 'address it, leave it alone and say what still needs proving.',
          ));
        }

        // History diet: blocks graded in EARLIER turns ride as verdict lines, not full payloads
        // (historyDiet.ts). This turn's pending blocks stay full — they are what the model is
        // about to grade-and-discuss, and their payload carries the machine grade merged above.
        const keepIds = new Set(pending.map((p) => p.toolCallId));
        const dieted = dietUiMessages(messages, keepIds);
        // History compaction: the diet bounds what each turn COSTS, this bounds how many turns
        // there are (historyCompaction.ts). Measured on the DIETED messages, because that is what
        // actually rides the request. Almost always a no-op returning the same array — a thread
        // has to outgrow the budget before anything is summarized.
        const compaction = await compactHistory({
          vault: cfg.vault, threadId, messages: dieted,
          budgetTokens: historyBudgetTokens(cfg.models?.tutor?.contextTokens),
          deps: compactionDeps(cfg),
        });
        if (compaction.newBlock) {
          // Worth a line in the log: it is the one moment the cached prefix legitimately shifts,
          // and the one moment the tutor's view of the conversation loses detail.
          console.error(`[compaction] thread ${threadId}: summarized the first `
            + `${compaction.compacted} messages to fit the context window`);
        }
        const model_messages = [...leading, ...uiMessagesToChatMessages(compaction.messages), ...trailing];
        // The transcript must END on a user turn. A bare slash-command send (a user message whose
        // only part is data-command, which uiMessagesToChatMessages rightly drops) can otherwise
        // leave the assistant's own last message final — and the Anthropic wire reads a trailing
        // assistant message as a prefill to CONTINUE, not a turn to answer.
        if (model_messages[model_messages.length - 1]?.role === 'assistant') {
          model_messages.push(userTurn(
            'HARNESS: the student sent a command with no message text. Acknowledge the change briefly and continue.',
          ));
        }

        // Bug 2 fix: the grading above only mutated the REQUEST's copy of the tool output
        // (p.output.grading, kept so the model sees student work + machine grade together in the
        // prompt below) — the browser never sees that mutation on its own. This is where the
        // `originalMessages` continuation wiring above pays off twice over: because this response
        // continues (replaces in place) the incoming history's last assistant message, ai@7's
        // client-side stream processor seeds its working message state from THAT message — meaning
        // it already contains a part with this toolCallId. So a normal `tool-output-available`
        // chunk finds and patches it directly, same as any other tool result; no custom data part
        // or client-side merge code needed. (A `data-grading` data-part sibling was tried first,
        // merged client-side via onData/setMessages — but it raced the continuation's own
        // replace-in-place write and got clobbered; this doesn't have that problem because it's
        // processed as part of the SAME stream/write sequence.)
        // Only for parts of the message this stream CONTINUES (the resubmit case): the assembler
        // holds no parts from older messages, and writing a swept stranded block's toolCallId
        // throws ("no tool part for toolCallId") and kills the turn. A swept block's grade still
        // lands everywhere durable — the model prompt, record_evidence, and the saved thread (the
        // graded output mutation rides originalMessages into onEnd's save); the card shows it
        // graded on the next thread load.
        const lastMsg = messages[messages.length - 1];
        const continuable = new Set(lastMsg?.role === 'assistant'
          ? (lastMsg.parts as any[]).map((part) => part.toolCallId).filter(Boolean) : []);
        for (const p of pending) {
          if (!continuable.has(p.toolCallId)) continue;
          writer.write({ type: 'tool-output-available', toolCallId: p.toolCallId, output: p.output });
        }
        // Returns the record_evidence tool inputs the model actually emitted this run — the count
        // gates the guardrail below, and the (slug, kind) inside each drives the recording-integrity
        // check after (appliedGradeBypass). Prompt caching is live here: the anthropic adapter
        // places the breakpoints (system tail + last message); scripted/compat models ignore it.
        let loopToolCalls = 0;
        let loopText = '';
        // Which pages this turn actually touched — the provenance the evidence check below needs.
        // Seeded with the pages of the blocks being graded: a learner answering a block staged on
        // a page IS this turn touching it, and the tutor has no reason to re-read that page to
        // record a grade the harness already handed it. Without the seed the most ordinary honest
        // turn in the system — quick_check answered, machine grade recorded — logged
        // "record_evidence named pages this turn never read, staged or wrote", burying real hits.
        const touched = {
          read: [] as string[],
          staged: pending.map((p) => String(p.input?.pageSlug ?? '')).filter(Boolean),
          written: [] as string[],
        };
        const run = async (msgs: ChatMessage[], runTools: LoopTool[] = tools) => {
          // Usage tracks the loop's own running total (loop.ts's onUsage), not just runLoop's
          // return value: a model call can reject or be aborted AFTER real spend already landed
          // (the provider billed a prior step before the one that failed), and the finally below
          // must still charge the ledger for that spend even though `result` never gets assigned.
          let usage: Usage = zeroUsage();
          try {
            const result = await runLoop({
              model, system, messages: msgs, tools: runTools, serverTools,
              maxSteps: 24, cache: true, cacheTtl: cfg.cacheTtl, signal: runSignal,
              onEvent: (e) => {
                // The question goes to the grader the moment it is staged: it decides the answer
                // while the learner is thinking, and the reply is compared with it (answerKey.ts).
                if (e.type === 'tool-call') {
                  prepareKeysForBlock(e.toolName, e.toolCallId, e.input, cfg);
                  const input = withRepairedBlockSlugs(e.toolName, withRepairedSlug(e.toolName, e.input, slugs), slugs);
                  if (input !== e.input) e = { ...e, input };
                  // Before the chunk reaches the learner, so no answer can arrive for a block
                  // the ledger has not seen. A write that fails ends the turn with the error
                  // shown: a card that could never be graded is worse than no card.
                  if ((BLOCK_TOOL_NAMES as readonly string[]).includes(e.toolName) && e.inputError === undefined) {
                    recordStagedBlock(cfg.vault, threadId, e.toolCallId, e.toolName as BlockToolName, e.input,
                      opts.now?.() ?? new Date());
                  }
                }
                writer.forward(e);
              },
              onUsage: (u) => { usage = u; },
            });
            usage = result.usage;
            loopToolCalls += result.steps.reduce((n, s) => n + s.toolCalls.length, 0);
            loopText += result.steps.map((s) => s.text).join('\n');
            for (const tc of result.steps.flatMap((s) => s.toolCalls)) {
              const a = (tc.input ?? {}) as { slug?: unknown; pageSlug?: unknown };
              // Repaired like the guard repairs them: the page actually read or written is the
              // repaired one, and `touched` is compared with repaired slugs below.
              const slug = typeof a.slug === 'string' ? repairSlug(a.slug, slugs) : undefined;
              const pageSlug = typeof a.pageSlug === 'string' ? repairSlug(a.pageSlug, slugs) : undefined;
              if (tc.toolName === 'read_page' && slug) touched.read.push(slug);
              else if (tc.toolName === 'write_page' && slug) touched.written.push(slug);
              else if (pageSlug) touched.staged.push(pageSlug);
            }
            return result.steps.flatMap((s) => s.toolCalls)
              .filter((tc) => tc.toolName === 'record_evidence')
              .map((tc) => (tc.input ?? {}) as any);
          } finally {
            // Charged to the CONFIGURED tutor id even when opts.model/LW_MOCK_MODEL injected the
            // model — the role is what the ledger tracks, and the injected cases report zeros
            // anyway. Runs even when runLoop threw: partial spend is still spend.
            recordUsage(cfg.vault, {
              role: 'tutor',
              model: cfg.models?.tutor?.model ?? 'unknown',
              usage,
              contextTokens: cfg.models?.tutor?.contextTokens,
            });
          }
        };
        // Verified by RESULT. This used to gate on the record_evidence calls the model EMITTED, so a
        // tutor that recorded a refused kind and closed with prose counted as having recorded:
        // no nudge, no log line, no word to the learner, and the graded card sat in the thread
        // beside an empty student file. guardMcpTools spends a credit only when Engram accepted
        // the record, so whatever is still unspent here is evidence that did not land. Gated on
        // credits, not on grade count: a grade can legitimately carry no evidence (an unavailable
        // code_exercise — see grading.ts), and nagging the tutor to record evidence that does not
        // exist would train it to invent some.
        let recordedCalls: any[] = [];
        const describeCredits = (left: { slug: string; kind: string }[]) =>
          left.map((e) => `slug "${e.slug}" kind "${e.kind}"`).join('; ');
        // The learner has to SEE that graded work went unrecorded: the data-guardrail chunk is
        // telemetry the client never renders (same reason the pseudo-block note below speaks in
        // text), so on its own this degraded silently — their page just quietly did not move.
        const warnUnrecorded = (left: { slug: string; kind: string }[]) => {
          // No wire chunk when the client is already gone — same rule wire.ts uses for the error
          // chunk itself: nothing is left to show it to.
          if (runSignal.aborted) return;
          writer.write({ type: 'data-guardrail', data: { warning: 'evidence not recorded' }, transient: true });
          const pages = [...new Set(left.map((e) => e.slug))];
          const how = [...new Set(grades.filter((g) => g.evidence.some((e) => pages.includes(e.slug)))
            .map((g) => VERDICT_WORDS[g.verdict] ?? g.verdict))];
          const noteId = generateMessageId();
          writer.write({ type: 'text-start', id: noteId });
          writer.write({
            type: 'text-delta', id: noteId,
            delta: `\n\n— Myelin: your answer was graded${how.length ? ` ${how.join(' and ')}` : ''}, but it wasn't `
              + `recorded on ${pages.join(', ')}, so this work has not moved your standing there. The graded `
              + 'card stays in this thread; ask the tutor to record it, or answer another block on the page.',
          });
          writer.write({ type: 'text-end', id: noteId });
        };
        try {
          recordedCalls = await run(model_messages);
          const left = mcpTools.unspentCredits();
          if (left.length > 0) {
            // Guardrail: one nudged retry, forwarded into the SAME stream (one start/finish pair).
            // It names the exact slug and kind, because the usual cause is a kind the grade did not
            // earn or a slug it did not match, and "record it" alone repeats the mistake. Block
            // tools are withheld: this run replays the transcript without the first run's output,
            // so a block that run staged is invisible to it, and it could only stage a second one.
            const nudged = await run([...model_messages, userTurn(
              'HARNESS GUARDRAIL: graded evidence is still unrecorded — a call that was refused or '
              + `failed does not count. Call record_evidence now for: ${describeCredits(left)}. `
              + 'Use exactly these values, then continue.',
            )], tools.filter((t) => t.execute !== undefined));
            recordedCalls.push(...nudged);
          }
        } finally {
          // Also reached when a model call throws or aborts (a provider error, a client
          // disconnect): the graded output is already persisted with output.grading set (p.output
          // mutated above) the moment grading finished, BEFORE either run() call, so that turn
          // leaves a graded card with nothing recorded unless this runs.
          const left = mcpTools.unspentCredits();
          // A block is done once none of its evidence is still owed. Coarse on purpose: two
          // blocks on one page and kind share a credit key, so an unspent one holds both back.
          const owed = new Set(left.map((e) => `${e.slug}|${e.kind}`));
          landedIds.push(...gradedBlocks
            .filter((b) => !b.evidence.some((e) => owed.has(`${e.slug}|${e.kind}`))).map((b) => b.id));
          if (left.length > 0) {
            logGuardrail(cfg.vault, `unrecorded evidence for ${pending.map((p) => p.tool).join(',')}: `
              + left.map((e) => `${e.slug}|${e.kind}`).join(', '));
            warnUnrecorded(left);
          }
        }
        // Recording-integrity detection (DETECTION ONLY): capApplied guarantees the machine grade,
        // but record_evidence's kind is the model's own argument. Flag — never block — a turn where
        // the tutor recorded 'applied-correctly' for a page whose machine grade this turn was
        // lesser. Wrapped so a telemetry slip can never break the turn.
        //
        // Neither reaches the learner's transcript, deliberately. The unrecorded-evidence note
        // above speaks because "nothing was recorded" is a fact about the learner's own standing.
        // These two are facts about the MODEL, and both can be wrong about the record: an unearned
        // proving kind is refused by guardMcpTools before it lands (its `left === undefined` branch
        // is exactly this case), so appliedGradeBypass now flags attempts rather than graph moves;
        // untouchedSlugEvidence sees one turn of provenance, so a page read earlier in the thread
        // reads as untouched. Telling a learner a page was unearned when it was in fact blocked,
        // or when the detector merely could not see the read, teaches them to distrust a sound
        // record — which costs more than the silence does.
        try {
          // A page the turn never read, staged, or wrote has no business gaining mastery. Seen
          // live: an FSDP2 question on a vault with no FSDP page recorded 'exposed' against
          // pytorch-build-command. Detection only — the turn still stands.
          const stray = untouchedSlugEvidence(
            recordedCalls.map((c) => ({ slug: repairSlug(String(c?.slug ?? ''), slugs), kind: c?.kind })), touched,
          );
          if (stray.length) {
            logGuardrail(cfg.vault, `record_evidence named pages this turn never read, staged or wrote: ${stray.join(', ')}`);
          }
          const laundered = appliedGradeBypass(
            grades.flatMap((g) => g.evidence),
            recordedCalls.map((c) => ({ slug: repairSlug(String(c?.slug ?? ''), slugs), kind: c?.kind })),
          );
          if (laundered.length) {
            // "attempted": the evidence guard refuses an unearned proving kind before it lands, so
            // this line is a record of a tutor that tried, not of a graph that moved.
            logGuardrail(cfg.vault, `record_evidence attempted applied-correctly past the machine grade for: ${laundered.join(', ')}`);
          }
        } catch { /* detection is telemetry; it must never affect the turn */ }

        // A tutor that cannot hold the tool protocol "stages" its work as prose — literal
        // `quick_check:` / `write_page:` lines with ZERO tool calls, observed live from both a 7B
        // and a 14.8B ollama tutor on the same freeform turn a hosted tutor tools through. The
        // learner reads promises of interactive work that never arrives, so say what happened IN
        // the transcript (the data-guardrail channel is telemetry the client never renders). Any
        // real tool call this turn clears the check: a model that tools can also mention a block
        // name in prose legitimately.
        if (loopToolCalls === 0 && PSEUDO_BLOCK_RE.test(loopText)) {
          logGuardrail(cfg.vault, 'tutor emitted block syntax as prose with zero tool calls');
          const noteId = generateMessageId();
          writer.write({ type: 'text-start', id: noteId });
          writer.write({
            type: 'text-delta', id: noteId,
            delta: `\n\n— Myelin: ${cfg.models?.tutor?.model ?? 'this model'} wrote its checks as `
              + 'plain text — no interactive blocks were staged, so nothing in this turn can be '
              + 'answered or graded. Small local models often cannot drive freeform teaching: '
              + 'drills in learn, review, and quiz still work, or point the tutor role at a '
              + 'stronger model (the model badge in the top bar).',
          });
          writer.write({ type: 'text-end', id: noteId });
        }

        // The vault's own verdict on the page under this lesson — no sources, a stub, too thin to
        // teach from — reached the TUTOR (the gap directive above) and the guardrail log, and the
        // learner never heard it. They are the one standing on it: the page panel shows a Sources
        // section only when there ARE sources, so "written from memory, never checked" reads as a
        // blank space, and the mastery they earn lands on that page all the same.
        //
        // It is a file the harness read, not a judgement about anyone, so unlike the two detectors
        // above it can be said plainly. Only for the reasons that name an existing page — no-page
        // and empty-vault have no slug to stand on — and never when the turn rewrote that page,
        // because a rewrite re-grounds it and the warning would then be the false statement. That
        // last test reads the write CALL, not its result: confirming would mean re-reading the
        // page after every gap turn, and a rejected write_page returns its error to the tutor,
        // which is where the retry belongs.
        if (gap?.slug && !touched.written.includes(gap.slug) && !runSignal.aborted) {
          const told = groundingToldByThread.get(threadId) ?? new Set<string>();
          if (!told.has(gap.slug)) {
            told.add(gap.slug);
            groundingToldByThread.set(threadId, told);
            const noteId = generateMessageId();
            writer.write({ type: 'text-start', id: noteId });
            writer.write({
              type: 'text-delta', id: noteId,
              delta: '\n\n— Myelin: the page under this lesson is not solid ground. '
                + `${gap.detail}. What you learn here is still recorded against it, so ask the `
                + 'tutor to research and rewrite that page before you trust what your graph says '
                + 'about it.',
            });
            writer.write({ type: 'text-end', id: noteId });
          }
        }
      },
    });
  }

  return { respond };
}
export type TutorSession = ReturnType<typeof createTutorSession>;
