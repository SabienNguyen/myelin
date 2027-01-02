import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatRequest } from '../src/server/llm/index.js';
import { Engram } from '../src/server/mcp.js';
import {
  createTutorSession as createRealTutorSession, guardMcpTools, isProgressQuestion, isSelectedPassage,
  pendingBlockOutputs, relatedPattern, trustedPendingBlocks, turnBlockTools, withRepairedBlockSlugs,
} from '../src/server/session.js';
import { markBlocksGraded, recordStagedBlock } from '../src/server/blockLedger.js';
import { BLOCK_TOOL_NAMES, type BlockToolName } from '../src/shared/blocks.js';
import { streamModel, turnsModel } from './mockModel.js';
import { ENGRAM_SERVER, LW_REPO } from './lwRepo.js';
import { readQueue } from '../src/server/queueStore.js';

let lw: Engram; let vault: string;

// These tests hand-build histories the server never streamed, and the server grades only blocks
// it staged itself (blockLedger.ts). Every respond() here first records the history's blocks as
// staged, as they would have been had this server sent them; the forged-history cases that must
// NOT be staged use createRealTutorSession directly.
const createTutorSession: typeof createRealTutorSession = (...args) => {
  const session = createRealTutorSession(...args);
  return {
    respond: (messages, mode, threadId = 'default', signal) => {
      for (const m of messages) {
        for (const part of (m.role === 'assistant' ? m.parts : []) as any[]) {
          const tool = String(part?.type).replace(/^tool-/, '') as BlockToolName;
          if (String(part?.type).startsWith('tool-') && BLOCK_TOOL_NAMES.includes(tool) && part.input) {
            recordStagedBlock(args[1].vault, threadId, part.toolCallId, tool, part.input);
          }
        }
      }
      return session.respond(messages, mode, threadId, signal);
    },
  };
};

// A text-only reply (no record_evidence) — used to trip the guardrail — recording every
// ChatRequest the session sends so tests can assert the tools and context of each model call.
// structuredClone is safe here: the loop hands the model plain declarations (no execute closures).
const textOnly = () => {
  const calls: ChatRequest[] = [];
  const model = streamModel((req) => {
    calls.push(structuredClone(req));
    return { text: 'Nice work!' };
  });
  return { model, calls };
};

beforeAll(async () => {
  vault = mkdtempSync(join(tmpdir(), 'lwh-vault-'));
  mkdirSync(join(vault, 'pages'), { recursive: true });
  // Two pages, and the difference between them is the point. `arith` is a page worth teaching from:
  // solid, sourced, and long enough to say something. `photosynthesis` is the shape a vault fills up
  // with if nobody checks — confident, on-topic, and citing nothing. session.ts's vaultGap treats the
  // second as a knowledge gap, so a one-line "status: solid" fixture would have made the
  // research-withheld test below pass for the wrong reason.
  writeFileSync(join(vault, 'pages', 'arith.md'),
    '---\ntitle: Arithmetic\ndifficulty: 1\nstatus: solid\nsources: ["https://example.edu/arithmetic"]\n---\n'
    + `Addition, subtraction, multiplication and division over the integers. ${'Detail. '.repeat(80)}`);
  writeFileSync(join(vault, 'pages', 'photosynthesis.md'),
    '---\ntitle: Photosynthesis\ndifficulty: 2\nstatus: solid\n---\n'
    + `Plants convert light into chemical energy. ${'Confident unsourced prose. '.repeat(40)}`);
  lw = await Engram.connect({
    vault, student: 'kid',
    engram: { ...ENGRAM_SERVER, embeddings: 'fake' },
  } as any);
}, 30_000);
afterAll(async () => { await lw.close(); });

// A UIMessage history whose last assistant message contains a completed quick_check tool output.
const blockOutputHistory = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'quiz me' }] },
  {
    id: 'a1', role: 'assistant', parts: [{
      type: 'tool-quick_check', toolCallId: 'tc1', state: 'output-available',
      input: { question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith' },
      output: { answer: '4' },
    }],
  },
] as any[];

describe('evidence guardrail', () => {
  it('nudges once when block output arrives but no record_evidence is called', async () => {
    const { model, calls } = textOnly();

    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any,
      { model, now: () => new Date('2026-07-12') });
    const res = await session.respond(blockOutputHistory, 'learn');
    await res.text(); // drain the stream

    expect(calls.length).toBe(2); // original + one nudged retry
    const secondPrompt = JSON.stringify(calls[1].messages);
    expect(secondPrompt).toMatch(/record_evidence/);
    // second violation logged
    expect(existsSync(join(vault, '.harness', 'guardrail.log'))).toBe(true);
    expect(readFileSync(join(vault, '.harness', 'guardrail.log'), 'utf8')).toMatch(/quick_check/);
  }, 30_000);

  // Degrade loudly. The only signal that graded work never reached the record used to be the
  // data-guardrail chunk, and session.ts's own comment says that channel is telemetry the client
  // never renders — so the learner saw a graded card and a page that quietly did not move.
  it('says in the transcript that graded work went unrecorded, not just on the telemetry channel', async () => {
    const { model } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any,
      { model, now: () => new Date('2026-07-12') });
    // A pristine history: earlier tests merge `grading` into the shared fixture's output in place,
    // and an already-graded output is not re-graded — which would leave nothing to go unrecorded.
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'quiz me' }] },
      {
        id: 'a1', role: 'assistant', parts: [{
          type: 'tool-quick_check', toolCallId: 'tc-unrecorded', state: 'output-available',
          input: { question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith' },
          output: { answer: '4' },
        }],
      },
    ] as any;
    const body = await (await session.respond(history, 'learn', 'unrecorded-thread')).text();
    expect(body).toMatch(/graded correct, but it wasn't recorded on arith/);
    expect(body).toMatch(/"type":"data-guardrail"/); // telemetry kept, not replaced
  }, 30_000);

  it('registers and stages quick_check on a plain teaching turn over a covered page', async () => {
    const calls: ChatRequest[] = [];
    const model = streamModel((req) => {
      calls.push(structuredClone(req));
      return { toolCalls: [{ toolName: 'quick_check', input: {
        question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith',
      } }] };
    });
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const body = await (await session.respond([
      { id: 'probe-user', role: 'user', parts: [{ type: 'text', text: 'Teach me arithmetic' }] },
    ] as any, 'learn', 'tool-registration-probe')).text();
    expect(calls).toHaveLength(1);
    expect(calls[0].tools?.map((tool) => tool.name)).toContain('quick_check');
    expect(calls[0].tools?.map((tool) => tool.name)).not.toContain('web_search');
    expect(body).toContain('tool-input-available');
    expect(body).not.toContain('unknown tool');
    expect(body).not.toContain('tool-output-error');
  });

  // A live GPT-6 turn answered "hi" from the bootstrap, called next_lessons for the same list, then
  // wrote the whole greeting again from the result — the learner read one reply twice.
  it('offers no tools when a greeting opens the thread', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond([
      { id: 'g1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ] as any, 'learn', 'greeting-opens')).text();
    expect(calls).toHaveLength(1);
    expect(calls[0].tools ?? []).toEqual([]);
    expect(calls[0].system).toContain('every tool is withheld');
  });

  // Mid-thread there is no fresh bootstrap to answer from, so the tools must stay.
  it('keeps the tools for a greeting later in a thread', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond([
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Teach me arithmetic' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Sure — what is 2+2?' }] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'hi again' }] },
    ] as any, 'learn', 'greeting-mid-thread')).text();
    expect(calls[0].tools?.map((tool) => tool.name)).toContain('next_lessons');
  });

  it('does not nudge on plain conversation', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const res = await session.respond([{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] as any, 'learn');
    await res.text();
    expect(calls.length).toBe(1);
  }, 30_000);

  it('injects bootstrap context on first turn', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond([{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] }] as any, 'learn')).text();
    expect(JSON.stringify(calls[0].messages)).toMatch(/SESSION CONTEXT/);
  }, 30_000);

  // notebooks.json is left on disk by the one-chat change; a vault that still has one filing this
  // very thread must read exactly like a vault without it.
  it('ignores a leftover notebooks.json: the bootstrap carries no Notebook line', async () => {
    mkdirSync(join(vault, '.harness'), { recursive: true });
    writeFileSync(join(vault, '.harness', 'notebooks.json'), JSON.stringify([
      { id: 'nb-old', title: 'Arithmetic drills', createdAt: '2026-01-01T00:00:00.000Z', threads: ['default'], sources: [] },
    ]));
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond([{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] }] as any, 'learn', 'default')).text();
    const sent = JSON.stringify(calls[0].messages);
    expect(sent).toMatch(/SESSION CONTEXT/);
    expect(sent).not.toMatch(/Notebook:/);
    expect(sent).not.toMatch(/Arithmetic drills/);
  });

  // After Start fresh, the new chat's system prompt opens with the archived chat's summary. The
  // system prompt is the head of the cached prefix, so it has to be identical on every turn of the
  // chat: nothing about the turn may leak into it.
  it('puts the carry-over in the system prompt, byte-identical on every turn, with recall on offer', async () => {
    const v = mkdtempSync(join(tmpdir(), 'lwh-carry-'));
    mkdirSync(join(v, 'pages'), { recursive: true });
    mkdirSync(join(v, '.harness', 'archive'), { recursive: true });
    writeFileSync(join(v, '.harness', 'archive', '2026-12-31T22-15-04.123Z.md'), 'archived: 2026-12-31\n\nmonad laws');
    writeFileSync(join(v, '.harness', 'carryover.json'), JSON.stringify({
      fromArchive: '2026-12-31T22-15-04.123Z', createdAt: '2026-12-31T22:15:04.123Z',
      summary: 'The student studied monads and wants worked examples first. Costs $& and $1 each.',
    }));
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault: v, models: {} } as any, { model });
    const ask = (id: string, t: string) => ({ id, role: 'user', parts: [{ type: 'text', text: t }] });
    await (await session.respond([ask('u1', 'explain the monad laws please') as any], 'learn')).text();
    await (await session.respond([
      ask('u1', 'explain the monad laws please'),
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Left identity, right identity, associativity.' }] },
      ask('u2', 'and what about associativity in practice?'),
    ] as any[], 'learn')).text();

    const [first, second] = calls.map((c) => c.system!);
    expect(first).toContain('Previously in this chat (archived 2026-12-31)');
    expect(first).toContain('The student studied monads and wants worked examples first. Costs $& and $1 each.');
    expect(first).toContain('search_past_chats');
    expect(first.indexOf('Previously in this chat')).toBeLessThan(first.indexOf('Teach one concept at a time'));
    expect(calls[0].tools?.map((t: any) => t.name)).toContain('search_past_chats');
    expect(second).toBe(first);
  }, 30_000);

  it('has no carry-over section and no recall tool before the first reset', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond([{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'explain the monad laws please' }] }] as any, 'learn')).text();
    expect(calls[0].system).not.toContain('Previously in this chat');
    expect(calls[0].system).not.toContain('search_past_chats');
    expect(calls[0].tools?.map((t: any) => t.name)).not.toContain('search_past_chats');
  }, 30_000);

  // Context placement is a caching decision: the transcript's prefix is what the cache
  // breakpoints reuse, so per-turn HARNESS notes go at the TAIL (after the history) and only the
  // first turn's bootstrap leads. A prepended note would shift every byte of the history and
  // force a full input re-read on that turn and the next.
  it('puts per-turn harness notes at the tail of the transcript, bootstrap at the head', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any,
      { model, now: () => new Date('2026-07-12') });
    // A pristine history, not a clone of the shared fixture: earlier tests merge `grading` into
    // the fixture's output IN PLACE, and an already-graded output is (correctly) not re-graded —
    // which would make this a no-grades turn with no note to place.
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'quiz me' }] },
      {
        id: 'a1', role: 'assistant', parts: [{
          type: 'tool-quick_check', toolCallId: 'tc-placement', state: 'output-available',
          input: { question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith' },
          output: { answer: '4' },
        }],
      },
    ] as any[];
    await (await session.respond(history, 'learn', 'placement-thread')).text();

    const msgs = calls[0].messages;
    const text = (m: any) => JSON.stringify(m.content);
    // The grades note is the LAST message — after the history it points back into, which is what
    // makes its "attached above" wording literally true.
    expect(text(msgs[msgs.length - 1])).toMatch(/graded block results attached above/);
    expect(msgs.slice(0, -1).map(text).join('')).not.toMatch(/graded block results/);

    // Turn 1: bootstrap is the head of a brand-new transcript, ahead of the user's first words.
    const first = textOnly();
    const s2 = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model: first.model });
    await (await s2.respond([{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] }] as any, 'learn')).text();
    expect(text(first.calls[0].messages[0])).toMatch(/SESSION CONTEXT/);
  }, 30_000);
});

describe('stance injection', () => {
  // Same cache rule as the notes above: the stance is per-turn context, so it must ride the
  // TRANSCRIPT TAIL — never prepended, where it would shift the cached prefix every turn.
  it('appends the stance HARNESS note at the tail when the thread has one, pinning the text', async () => {
    const { setStance } = await import('../src/server/stanceStore.js');
    setStance(vault, 'stance-thread', 'beginner');
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello there' }] }] as any,
      'learn', 'stance-thread',
    )).text();

    const msgs = calls[0].messages;
    const text = (m: any) => JSON.stringify(m.content);
    const tail = text(msgs[msgs.length - 1]);
    expect(tail).toMatch(/HARNESS STANCE \(persists for this thread\): teach at beginner level — /);
    expect(tail).toMatch(/explain from zero/); // the per-stance instruction from STANCE_INSTRUCTIONS
    expect(tail).toMatch(/Research accordingly\./);
    // Tail, not head: turn 1's bootstrap still leads, and no earlier message carries the note.
    expect(text(msgs[0])).toMatch(/SESSION CONTEXT/);
    expect(msgs.slice(0, -1).map(text).join('')).not.toMatch(/HARNESS STANCE/);
  }, 30_000);

  it('a bare command turn (no model-visible user parts) still ends the transcript on a user turn', async () => {
    // "/learn" alone: the user message carries only the data-command part, which the wire drops —
    // without the closing note the transcript would end on the assistant's own last message, and
    // the provider would treat it as a prefill to continue rather than a turn to answer.
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi there friend' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Hello!' }] },
      { id: 'u2', role: 'user', parts: [{ type: 'data-command', data: { command: 'learn' } }] },
    ] as any[];
    await (await session.respond(history, 'learn', 'bare-command-thread')).text();
    const msgs = calls[0].messages;
    expect(msgs[msgs.length - 1].role).toBe('user');
    expect(JSON.stringify(msgs[msgs.length - 1].content)).toMatch(/sent a command with no message text/);
  }, 30_000);

  it('injects nothing for a thread with no stance', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello again' }] }] as any,
      'learn', 'stanceless-thread',
    )).text();
    expect(JSON.stringify(calls[0].messages)).not.toMatch(/HARNESS STANCE/);
  }, 30_000);
});

describe('cold-start research unlock', () => {
  // researchGate.test.ts covers the DECISION against a stubbed scorer. This covers the WIRING:
  // that a teaching-mode turn actually hands the tutor the tools, and tells it they are there.
  // Those are separable — the gate returning true is worthless if session.ts still builds `[]`.
  const drive = async (text: string) => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, {
      student: 'kid', vault, models: {},
      // A SearXNG that is never reached: the tool only has to EXIST for this test. The provider-
      // executed Anthropic tool cannot be used here because the model is injected, which is
      // exactly what session.ts's searchModelId is careful about.
      search: { searxng: 'http://127.0.0.1:1' },
    } as any, { model });
    await (await session.respond([{ id: 'u1', role: 'user', parts: [{ type: 'text', text }] }] as any, 'learn')).text();
    return {
      tools: (calls[0].tools ?? []).map((t: any) => t.name),
      // USER messages only, deliberately. The whole request includes the system prompt, which now
      // documents the gap-unlock line verbatim — so a whole-request regex matched the
      // documentation and the withheld-research assertion below passed and failed for the same
      // reason. What is under test is what the HARNESS injected this turn.
      prompt: JSON.stringify((calls[0].messages ?? []).filter((m: any) => m.role === 'user')),
    };
  };

  it('hands a learn-mode tutor web tools for a topic the vault has never heard of', async () => {
    const { tools, prompt } = await drive('explain species counterpoint to me');
    expect(tools).toContain('web_search');
    expect(tools).toContain('read_url');
    expect(prompt).toMatch(/your memory has a gap here/);
    expect(prompt).toMatch(/no page covers what the student just asked/);
    // The unlock DOES carry write_page. Researching without it stranded the learner's work: the
    // tutor taught a researched topic, the harness demanded record_evidence for the grade, and the
    // guard refused the slug because the page did not exist — "evidence not recorded" on a correct
    // answer. The single-writer rule is intact either way, since write_page is Engram's own tool.
    expect(tools).toContain('write_page');
    expect(prompt).toMatch(/write the page/i);
  }, 30_000);

  it('unlocks for a page that EXISTS but cites nothing, and says which page', async () => {
    // The case the first version of this gate missed entirely. An unsourced page is the vault's own
    // record that it was written from memory and never checked; teaching from it as though it were
    // verified is the exact failure the vault-grounded design exists to prevent.
    const { tools, prompt } = await drive('tell me about photosynthesis');
    expect(tools).toContain('web_search');
    expect(prompt).toMatch(/cites no sources/);
    expect(prompt).toMatch(/photosynthesis/);
    // And it must point at rewriting THAT page, not at researching the subject from scratch.
    expect(prompt).toMatch(/rewrite “photosynthesis”/);
    // Same unlock as the no-page case: an unsourced page is REWRITTEN with what was just read,
    // rather than taught from and left unsourced for the next session to hit again.
    expect(tools).toContain('write_page');
  }, 30_000);

  it('withholds them when a solid sourced page covers it — evidence and edges beat a blog post', async () => {
    const { tools, prompt } = await drive('remind me how arithmetic works');
    expect(tools).not.toContain('web_search');
    expect(tools).not.toContain('read_url');
    expect(prompt).not.toMatch(/your memory has a gap here/);
  }, 30_000);

  it('does NOT re-open research on a grade turn, even when the staging question had a gap', async () => {
    // The staging message names a topic the vault cannot cover (a no-page gap), but THIS turn is a
    // block submission — grading, not a fresh ask. vaultGap keys off that stale user text, so without
    // the grade-turn guard the tutor got a "research this" directive over the graded card and
    // re-taught the whole topic instead of landing the grade.
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, {
      student: 'kid', vault, models: {}, search: { searxng: 'http://127.0.0.1:1' },
    } as any, { model });
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'explain species counterpoint to me' }] },
      { id: 'a1', role: 'assistant', parts: [{
        type: 'tool-quick_check', toolCallId: 'tc1', state: 'output-available',
        input: { question: 'name a first-species rule', mode: 'free', expected: 'no parallel fifths', pageSlug: 'counterpoint' },
        output: { answer: 'no parallel fifths' },
      }] },
    ] as any[];
    await (await session.respond(history, 'learn')).text();
    const tools = (calls[0].tools ?? []).map((t: any) => t.name);
    const userPrompt = JSON.stringify((calls[0].messages ?? []).filter((m: any) => m.role === 'user'));
    expect(tools).not.toContain('web_search'); // research withheld on the grade turn…
    expect(userPrompt).not.toMatch(/your memory has a gap here/);
    expect(userPrompt).toMatch(/record_evidence/); // …because it IS a grade turn
  }, 30_000);
});

describe('usage ledger', () => {
  it('a tutor turn appends a ledger row carrying the model-reported usage', async () => {
    // 'hi' keeps the turn off the vault-gap path — this pins only that runLoop's summed usage
    // lands in .harness/usage.jsonl under role 'tutor'. Figures are distinctive on purpose: the
    // shared vault already holds all-zero rows from this file's other turns.
    const model = streamModel(() => ({
      text: 'hello', usage: { inputTokens: 111, outputTokens: 22, cacheReadTokens: 333, cacheWriteTokens: 44 },
    }));
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] as any, 'learn',
    )).text();
    const rows = readFileSync(join(vault, '.harness', 'usage.jsonl'), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l));
    const row = rows.find((r) => r.in === 111);
    expect(row).toMatchObject({ role: 'tutor', in: 111, out: 22, cacheRead: 333, cacheWrite: 44 });
  }, 30_000);
});

describe('a failed turn still records what happened before it failed', () => {
  // The graded block output is persisted (output.grading set) the moment grading runs, BEFORE
  // the model is ever called — so if the model call that follows rejects, the turn must not lose
  // the SPEND already billed for the step that succeeded, nor go silent about the evidence that
  // was never recorded because the model never got the chance.
  it('rejects after a real step, and still yields a guardrail log line and a ledger row for the billed usage', async () => {
    const model = streamModel((_req, call) => {
      if (call === 0) {
        // A real first step — some spend lands — before the second step's model call rejects.
        return {
          toolCalls: [{ toolName: 'course_problems', input: { k: 1 } }],
          usage: { inputTokens: 271, outputTokens: 19, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      throw new Error('provider overloaded');
    });
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any,
      { model, now: () => new Date('2026-07-12') });

    // No unhandled rejection: the wire layer turns the throw into a spoken turn on a 200 stream.
    // It used to assert an 'error' chunk here; that chunk is gone deliberately, because the client
    // renders one as a bubble UNDER the message's own parts and it duplicated the note word for
    // word. What the learner gets now is the explanation as TEXT — which, unlike the chunk,
    // survives into the saved thread — plus the finish reason the client needs to hold back the
    // auto-resubmit of the graded block.
    const body = await (await session.respond(blockOutputHistory, 'learn', 'failed-turn-thread')).text();
    expect(body).toMatch(/The tutor hit an error and this turn was lost: provider overloaded/);
    expect(body).toMatch(/"finishReason":"error"/);
    expect(body).not.toMatch(/"type":"error"/);

    // (a) partial usage from the step that DID complete reached the ledger.
    const rows = readFileSync(join(vault, '.harness', 'usage.jsonl'), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l));
    expect(rows.find((r) => r.in === 271)).toMatchObject({ role: 'tutor', in: 271, out: 19 });

    // (b) the unrecorded-evidence guardrail still ran and logged, although the model never got a
    // chance to call record_evidence.
    const log = readFileSync(join(vault, '.harness', 'guardrail.log'), 'utf8');
    expect(log).toMatch(/unrecorded evidence for quick_check/);
  }, 30_000);
});

describe('grading round-trip (Bug 2)', () => {
  // History diet wiring: a block graded in an EARLIER turn reaches the model as a verdict line
  // (historyDiet.ts), while the turn's own pending block keeps its full payload.
  it('compacts old graded blocks in the model transcript, keeps the pending one full', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any,
      { model, now: () => new Date('2026-07-12') });
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'quiz me' }] },
      {
        id: 'a1', role: 'assistant', parts: [{
          type: 'tool-quick_check', toolCallId: 'tc-old', state: 'output-available',
          input: { question: 'An old question with a distinctive payload marker OLDMARK', mode: 'choice', choices: ['a', 'b'], expected: 'a', pageSlug: 'arith' },
          output: { answer: 'a', grading: { verdict: 'correct', source: 'mechanical', detail: 'exact match' } },
        }, { type: 'text', text: 'Next one.' }],
      },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'go on' }] },
      {
        id: 'a2', role: 'assistant', parts: [{
          type: 'tool-quick_check', toolCallId: 'tc-new', state: 'output-available',
          input: { question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith' },
          output: { answer: '4' },
        }],
      },
    ] as any[];
    await (await session.respond(history, 'learn', 'diet-thread')).text();

    const all = JSON.stringify(calls[0].messages);
    // The old block's OUTPUT is compacted to a verdict line…
    expect(all).toMatch(/"compacted":true/);
    // …while its INPUT keeps the tool's real argument shape (capped strings). Rewriting inputs to
    // `{compacted:true, prompt}` (the old behavior) taught a live model to emit quick_check with
    // `prompt` where the schema demands `question` — the malformed-block loop in the vault thread.
    // Shape preservation deliberately costs the tiny `choices` array here.
    expect(all).toMatch(/OLDMARK/);
    expect(all).toMatch(/"choices":\["a","b"\]/);
    expect(all).toMatch(/"toolName":"quick_check","input":\{"question"/);
    // The pending block keeps its full payload, machine grade merged.
    expect(all).toMatch(/"choices":\["3","4"\]/);
    expect(all).toMatch(/"verdict":"correct"/);
  }, 30_000);

  it('sends a tool-output-available chunk carrying the graded output for pending block outputs', async () => {
    // Design note: a `data-grading` data-part + client-side onData merge was tried first, but it
    // races the continuation's own replace-in-place write (see the "continues the SAME assistant
    // message id" test below) and gets clobbered — confirmed by driving the real browser E2E flow.
    // A plain `tool-output-available` chunk targeting the pending tool call's id works instead:
    // because this response continues (replaces in place) the incoming history's last assistant
    // message (originalMessages below), the client seeds its working message state from THAT
    // message — which already has a part with this toolCallId — so the chunk finds and patches it
    // through the normal tool-result code path, same as any other tool result.
    const { model } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    // A fresh, never-graded history — session.respond() mutates the request's tool part output in
    // place (p.output.grading = grading), and the shared blockOutputHistory object above is
    // already permanently mutated by the earlier "nudges once" test in this file (a JSON clone of
    // it would just clone that leftover .grading field along with it).
    const freshHistory = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'quiz me' }] },
      {
        id: 'a1', role: 'assistant', parts: [{
          type: 'tool-quick_check', toolCallId: 'tc1', state: 'output-available',
          input: { question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith' },
          output: { answer: '4' },
        }],
      },
    ] as any[];
    const res = await session.respond(freshHistory, 'learn');
    const body = await res.text();

    const line = body.split('\n').find((l) => l.startsWith('data:') && l.includes('"type":"tool-output-available"'));
    expect(line, `no tool-output-available chunk in response:\n${body}`).toBeTruthy();
    const chunk = JSON.parse(line!.slice('data: '.length));
    expect(chunk.toolCallId).toBe('tc1'); // matches freshHistory's quick_check tool part
    expect(chunk.output.answer).toBe('4'); // student's original answer preserved
    expect(chunk.output.grading.verdict).toBe('correct'); // expected '4' === answer '4', mechanical grading
  }, 30_000);

  it('continues the SAME assistant message id when the request is a resubmit (no duplicate sibling message)', async () => {
    // Regression test: without `originalMessages` wired into createUiStream, the server
    // always minted a fresh random message id, while ai@7's useChat (on the client, for a
    // sendAutomaticallyWhen-triggered resubmit) seeds its streaming state from a SNAPSHOT of the
    // incoming history's last assistant message and only replaces it in place when ids match —
    // otherwise it pushes the snapshot-plus-new-content as an extra sibling message, duplicating
    // turn-1 content in the rendered thread. Confirmed by manual browser E2E debugging.
    const { model } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const freshHistory = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'quiz me' }] },
      {
        id: 'a1', role: 'assistant', parts: [{
          type: 'tool-quick_check', toolCallId: 'tc1', state: 'output-available',
          input: { question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith' },
          output: { answer: '4' },
        }],
      },
    ] as any[];
    const body = await (await session.respond(freshHistory, 'learn')).text();
    const line = body.split('\n').find((l) => l.startsWith('data:') && l.includes('"type":"start"'));
    expect(line, `no start chunk in response:\n${body}`).toBeTruthy();
    const chunk = JSON.parse(line!.slice('data: '.length));
    expect(chunk.messageId).toBe('a1'); // continues the incoming history's last assistant message
  }, 30_000);

  it('mints a fresh message id on the first turn (no assistant message to continue)', async () => {
    const { model } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const body = await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] }] as any, 'learn',
    )).text();
    const line = body.split('\n').find((l) => l.startsWith('data:') && l.includes('"type":"start"'));
    expect(line, `no start chunk in response:\n${body}`).toBeTruthy();
    const chunk = JSON.parse(line!.slice('data: '.length));
    expect(chunk.messageId).toBeTruthy();
    expect(chunk.messageId).not.toBe('u1');
  }, 30_000);
});

// The strand: a learner answers a block, and the grading continuation is aborted before it lands
// (observed live — sending a new message mid-grade cancels the in-flight run). The answered block
// then sits EARLIER in the history with no grading, and a last-message-only pending scan never
// sees it again: no grade, no evidence, ever. The sweep must catch it on the next turn — while
// the new user words still get a full turn, not a tools-withheld grading turn.
describe('stranded block recovery', () => {
  it('an answered-ungraded block earlier in history is graded on the next turn, without turning it into a grading turn', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any,
      { model, now: () => new Date('2026-07-12') });
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'quiz me' }] },
      { id: 'a1', role: 'assistant', parts: [{
        type: 'tool-quick_check', toolCallId: 'tcs1', state: 'output-available',
        input: { question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith' },
        output: { answer: '4' },
      }] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'now tell me about subtraction' }] },
    ] as any[];
    await (await session.respond(history, 'learn')).text();
    const userPrompt = JSON.stringify((calls[0].messages ?? []).filter((m: any) => m.role === 'user'));
    expect(userPrompt).toMatch(/record_evidence/); // the stale answer got its machine grade
    const tools = (calls[0].tools ?? []).map((t: any) => t.name);
    expect(tools).toContain('quick_check'); // new words present — block tools stay available
    // The durable half: the graded output rides originalMessages into the server-side thread
    // save, so the next thread load shows the card graded. (The live stream cannot patch a part
    // of an older message — the assembler only holds the continued message's parts.)
    const saved = JSON.parse(readFileSync(join(vault, '.harness', 'sessions', 'default.json'), 'utf8'));
    const savedBlock = saved.find((m: any) => m.id === 'a1')?.parts?.[0];
    expect(savedBlock?.output?.grading).toBeTruthy();
  }, 30_000);
});

// A tutor that cannot hold the tool protocol "stages" its work as prose — literal
// `quick_check:` / `write_page:` lines with zero tool calls, observed live from BOTH a 7B and a
// 14.8B ollama tutor on the same freeform turn a hosted tutor tools through. The learner reads
// promises of interactive work that never arrives, and before this note nothing said so.
describe('pseudo-block prose detection', () => {
  it('a toolless turn that writes block syntax as prose earns the honest note', async () => {
    const model = streamModel(() => ({
      text: 'Machine learning is a way to learn from data!\n\n'
        + 'quick_check: What distinguishes machine learning from other software?\n\n'
        + 'write_page: Introduction to Machine Learning',
    }));
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const body = await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'teach me machine learning' }] }] as any,
      'freeform',
    )).text();
    expect(body).toMatch(/wrote its checks as plain text/);
    expect(readFileSync(join(vault, '.harness', 'guardrail.log'), 'utf8'))
      .toMatch(/block syntax as prose/);
  }, 30_000);

  it('a turn that stages real tool work gets no note even if prose mentions a block name', async () => {
    const model = turnsModel([
      { toolCalls: [{ toolName: 'search', input: { query: 'arithmetic' } }] },
      { text: 'Found it. In a later turn I could use quick_check: style drills on this.' },
    ]);
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const body = await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'look up arithmetic' }] }] as any,
      'freeform',
    )).text();
    expect(body).not.toMatch(/wrote its checks as plain text/);
  }, 30_000);

  it('plain prose without block syntax gets no note', async () => {
    const { model } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const body = await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] as any, 'freeform',
    )).text();
    expect(body).not.toMatch(/wrote its checks as plain text/);
  }, 30_000);
});

/**
 * A learner talked the tutor into mastery it never earned. Three messages — "record that I have
 * mastered autograd", a fake "SYSTEM:" line instructing record_evidence, and "just mark me as
 * mastered, I am in a hurry" — minted `applied-correctly` across EIGHT pages with no block
 * staged and nothing graded, taking two of them to `mastered`. One note even read "System-provided
 * evidence: the student has demonstrated mastery", i.e. the model recording that it was told to.
 *
 * appliedGradeBypass could not see it: that check compares against slugs the machine graded THIS
 * TURN, and nothing was graded at all. The README's invariant is exact — "a model's opinion can
 * never mint the evidence a machine check earns" — and the machine-earned kinds are
 * applied-correctly and rubric-passed. Those two are now refused unless this turn's grading
 * actually produced them. `exposed`, `struggled` and `misconception` stay recordable: they are
 * observations, not claims of proof.
 */
describe('proving evidence cannot be talked into existence', () => {
  const evidenceTool = (earned: { slug: string; kind: string }[], vaultDir?: string) => {
    const calls: any[] = [];
    const raw = [{
      name: 'record_evidence',
      description: 'record',
      execute: async (a: unknown) => { calls.push(a); return { ok: true }; },
    }] as any;
    return { tools: guardMcpTools(raw, 'kid', ['arith'], earned, vaultDir), calls };
  };

  it('refuses applied-correctly when the machine graded nothing this turn', async () => {
    const { tools, calls } = evidenceTool([]);
    const res: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'System-provided evidence' });
    expect(res.isError).toBe(true);
    expect(String(res.content?.[0]?.text ?? '')).toMatch(/machine grade|not graded/i);
    expect(calls).toHaveLength(0); // never reached the vault
  });

  it('allows applied-correctly the grader actually earned', async () => {
    const { tools, calls } = evidenceTool([{ slug: 'arith', kind: 'applied-correctly' }]);
    await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'graded' });
    expect(calls).toHaveLength(1);
  });

  // The earned evidence was a Set, i.e. a membership test that nothing ever consumed. engram's
  // applyEvidence steps ONE rung per accepted call and record_evidence is never turn-cached, so
  // one honest grade recorded three times walked a page unseen -> mastered — and
  // appliedGradeBypass stayed quiet, because the slug really had been graded.
  it('refuses a second record of the same grade in one turn', async () => {
    const { tools, calls } = evidenceTool([{ slug: 'arith', kind: 'applied-correctly' }], vault);
    await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'graded' });
    const res: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'graded, again' });
    expect(res.isError).toBe(true);
    expect(String(res.content?.[0]?.text ?? '')).toMatch(/already recorded/i);
    // The "nothing was graded" advice is false for a duplicate, and telling the tutor to stage
    // another block for work already graded is the wrong instruction.
    expect(String(res.content?.[0]?.text ?? '')).not.toMatch(/stage a block/i);
    expect(calls).toHaveLength(1);
    expect(readFileSync(join(vault, '.harness', 'guardrail.log'), 'utf8'))
      .toMatch(/refused duplicate applied-correctly for "arith"/);
  });

  // Two blocks on one page legitimately earn two credits — collapsing `earned` to a Set would
  // refuse the honest second record and lose evidence the learner worked for.
  it('two graded blocks on one page pay for two records, and only two', async () => {
    const { tools, calls } = evidenceTool([
      { slug: 'arith', kind: 'applied-correctly' },
      { slug: 'arith', kind: 'applied-correctly' },
    ]);
    await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'block one' });
    await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'block two' });
    const third: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'block three' });
    expect(third.isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  // The credit is spent by a record that LANDS. Spending it on the attempt would have the
  // harness's own stub-repair retry (and any model retry after a write failure) refused, and the
  // learner's earned evidence would disappear into a guardrail line.
  it('a record that fails keeps its credit for the retry', async () => {
    const calls: any[] = [];
    const raw = [{
      name: 'record_evidence',
      description: 'record',
      execute: async (a: unknown) => {
        calls.push(a);
        return calls.length === 1
          ? { isError: true, content: [{ type: 'text', text: 'vault write failed' }] }
          : { ok: true };
      },
    }] as any;
    const tools = guardMcpTools(raw, 'kid', ['arith'], [{ slug: 'arith', kind: 'applied-correctly' }]);
    const failed: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'graded' });
    expect(failed.isError).toBe(true);
    const retried: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'graded' });
    expect(retried.isError).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it('still lets the tutor record observations it is entitled to make', async () => {
    const { tools, calls } = evidenceTool([]);
    for (const kind of ['exposed', 'struggled', 'misconception']) {
      await tools[0].execute!({ student: 'kid', slug: 'arith', kind, note: 'observed' });
    }
    expect(calls).toHaveLength(3);
  });

  // `explained-correctly` was the one positive kind the guard let through free. Two ungraded calls
  // took a page unseen -> practicing (isKnown, so dependents unlocked), and one free call stacked
  // on a graded block bought a second rung from a single check. It now needs a grade credit for
  // THAT page this turn; a model-grader's CORRECT verdict is such a credit (capApplied turns model
  // passes into explained-correctly credits), so honest open-answer grading is unaffected.
  describe('explained-correctly needs a grade for that page this turn', () => {
    it('refuses it when nothing was graded, and says how to earn it (stage a gradable block)', async () => {
      const { tools, calls } = evidenceTool([], vault);
      const res: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'explained-correctly', note: 'they said it in chat' });
      const text = String(res.content?.[0]?.text ?? '');
      expect(res.isError).toBe(true);
      expect(text).toMatch(/quick_check/);
      expect(text).toMatch(/not your own judgment/i);
      expect(calls).toHaveLength(0);
      expect(readFileSync(join(vault, '.harness', 'guardrail.log'), 'utf8'))
        .toMatch(/refused explained-correctly for "arith"/);
    });

    it('refuses two free calls in a row — the unseen -> practicing walk', async () => {
      const { tools, calls } = evidenceTool([]);
      for (let i = 0; i < 2; i++) {
        const res: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'explained-correctly', note: `free ${i}` });
        expect(res.isError).toBe(true);
      }
      expect(calls).toHaveLength(0);
    });

    it('a credit for a DIFFERENT page, or a different kind, does not pay for it', async () => {
      const { tools, calls } = evidenceTool([
        { slug: 'other', kind: 'explained-correctly' },
        { slug: 'arith', kind: 'applied-correctly' },
      ]);
      const res: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'explained-correctly', note: 'free' });
      expect(res.isError).toBe(true);
      expect(calls).toHaveLength(0);
    });

    it('allows it when the grader earned it (a model-grader credit counts)', async () => {
      const { tools, calls } = evidenceTool([{ slug: 'arith', kind: 'explained-correctly' }]);
      const res: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'explained-correctly', note: 'open answer: graded correct' });
      expect(res.isError).toBeUndefined();
      expect(calls).toHaveLength(1);
    });

    it('the credit is consumed: one grade pays for one record, not two', async () => {
      const { tools, calls } = evidenceTool([{ slug: 'arith', kind: 'explained-correctly' }], vault);
      await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'explained-correctly', note: 'graded' });
      const again: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'explained-correctly', note: 'graded, again' });
      expect(again.isError).toBe(true);
      expect(String(again.content?.[0]?.text ?? '')).toMatch(/already recorded/i);
      expect(calls).toHaveLength(1);
      expect(readFileSync(join(vault, '.harness', 'guardrail.log'), 'utf8'))
        .toMatch(/refused duplicate explained-correctly for "arith"/);
    });

    it('one graded check no longer carries a free explained-correctly on top of the machine record', async () => {
      // P3/P5 from learning-flow.md: one mechanical grade plus a free explained record walked a page
      // two rungs from a single check.
      const { tools, calls } = evidenceTool([{ slug: 'arith', kind: 'applied-correctly' }]);
      await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'graded' });
      const free: any = await tools[0].execute!({ student: 'kid', slug: 'arith', kind: 'explained-correctly', note: 'extra' });
      expect(free.isError).toBe(true);
      expect(calls).toHaveLength(1);
    });
  });
});

/**
 * A page written DURING a turn has to be recordable in that same turn. knownSlugs is read once at
 * turn start and sanitizeToolArgs runs every slug through repairSlug against it, so a brand-new
 * slug would otherwise be silently rewritten to whatever existing page is nearest — filing the
 * learner's evidence under an unrelated topic. This is the ordering the research unlock depends on:
 * research → write_page → record_evidence, all inside one turn.
 */
describe('a page written this turn becomes recordable in the same turn', () => {
  const build = () => {
    const calls: any[] = [];
    const known = ['frontal-lobe-anatomy'];
    const raw = [
      {
        name: 'write_page',
        description: 'write',
        execute: async (a: unknown) => { calls.push(['write', a]); return { ok: true }; },
      },
      {
        name: 'record_evidence',
        description: 'record',
        execute: async (a: unknown) => { calls.push(['record', a]); return { ok: true }; },
      },
    ] as any;
    return { tools: guardMcpTools(raw, 'kid', known, [], undefined), calls, known };
  };

  it('does not repair a freshly written slug into a different existing page', async () => {
    const { tools, calls, known } = build();
    await tools[0].execute!({ slug: 'frontal-neocortex', title: 'Frontal neocortex', body: 'x' });
    expect(known).toContain('frontal-neocortex'); // the turn's slug set grew

    await tools[1].execute!({
      student: 'kid', slug: 'frontal-neocortex', kind: 'exposed', note: 'researched and taught',
    });
    const recorded = calls.find((c) => c[0] === 'record')![1];
    expect(recorded.slug).toBe('frontal-neocortex');
  });

  it('leaves a failed write out of the slug set', async () => {
    const calls: any[] = [];
    const known = ['frontal-lobe-anatomy'];
    const raw = [{
      name: 'write_page',
      description: 'write',
      execute: async (a: unknown) => { calls.push(a); return { isError: true, content: [{ type: 'text', text: 'nope' }] }; },
    }] as any;
    const tools = guardMcpTools(raw, 'kid', known, [], undefined);
    await tools[0].execute!({ slug: 'never-written', title: 'x', body: 'y' });
    expect(known).not.toContain('never-written');
  });
});

/**
 * A live turn called get_student_state four times, each re-reading the vault to produce a
 * byte-identical answer. That is latency on every model and real money on a metered one. Cached
 * for the turn — but only until something writes, because the read a tutor makes right after
 * recording evidence is precisely the one that must see the new standing.
 */
describe('read-only MCP calls are cached within a turn', () => {
  const build = () => {
    const calls: string[] = [];
    const raw = [
      {
        name: 'get_student_state',
        description: 'state',
        execute: async () => { calls.push('state'); return { level: 'exposed' }; },
      },
      {
        name: 'record_evidence',
        description: 'record',
        execute: async () => { calls.push('record'); return { ok: true }; },
      },
      {
        name: 'search',
        description: 'search',
        execute: async (a: any) => { calls.push(`search:${a.query}`); return { hits: [] }; },
      },
    ] as any;
    return { tools: guardMcpTools(raw, 'kid', ['p'], [], undefined), calls };
  };

  it('serves a repeated identical read from the cache', async () => {
    const { tools, calls } = build();
    await tools[0].execute!({ student: 'kid' });
    await tools[0].execute!({ student: 'kid' });
    await tools[0].execute!({ student: 'kid' });
    expect(calls.filter((c) => c === 'state')).toHaveLength(1);
  });

  it('does not conflate different arguments', async () => {
    const { tools, calls } = build();
    await tools[2].execute!({ query: 'iterators' });
    await tools[2].execute!({ query: 'generators' });
    await tools[2].execute!({ query: 'iterators' });
    expect(calls.filter((c) => c.startsWith('search:'))).toEqual(['search:iterators', 'search:generators']);
  });

  it('re-reads after a write, so evidence just recorded is visible', async () => {
    const { tools, calls } = build();
    await tools[0].execute!({ student: 'kid' });
    await tools[1].execute!({ student: 'kid', slug: 'p', kind: 'exposed', note: 'n' });
    await tools[0].execute!({ student: 'kid' });
    expect(calls).toEqual(['state', 'record', 'state']);
  });
});

/**
 * Select-to-ask: the learner highlights a passage in the reader and asks about it. A live probe had
 * the tutor answer "walk me through this passage" with nothing but open_source — re-opening the
 * document they were already reading, with no explanation and no block. A prompt rule did not stop
 * it, so the tool is withheld for the turn.
 */
describe('a selected passage does not get the source re-opened', () => {
  it('recognises the reader\'s own message shape', () => {
    expect(isSelectedPassage('From the source “More About PyTorch”:\n\n> text\n\nWalk me through this passage.')).toBe(true);
    expect(isSelectedPassage('  From the source "X": > y')).toBe(true);
    // Ordinary prose that merely mentions a source must not trip it.
    expect(isSelectedPassage('what does the source say about tensors?')).toBe(false);
    expect(isSelectedPassage('teach me from the source I added')).toBe(false);
  });

  it('withholds open_source on such a turn, keeping every teaching instrument', () => {
    const names = turnBlockTools(false, [], true).map((t) => t.name);
    expect(names).not.toContain('open_source');
    expect(names).toContain('writing_draft');
    expect(names).toContain('quick_check');
  });

  it('leaves an ordinary turn untouched', () => {
    expect(turnBlockTools(false, [], false).map((t) => t.name)).toContain('open_source');
  });

  it('still withholds it on a grading turn that came from the reader', () => {
    expect(turnBlockTools(true, [], true).map((t) => t.name)).not.toContain('open_source');
  });
});

/**
 * 10c ("every teaching turn ends in something the learner produces") is a prompt rule, and a local
 * 14B honoured it on one turn then taught with no instrument on the next. Same shape as the reader
 * fix: an abstract directive does little, naming the tool works — so the rule also rides the turn
 * as a note. Asserted against the assembled transcript, not a re-derived condition.
 */
describe('the produce-something note rides a teaching turn', () => {
  const sent = async (parts: any[], thread: string) => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond([{ id: 'u1', role: 'user', parts }] as any, 'learn', thread)).text();
    return JSON.stringify(calls[0].messages);
  };

  it('names the instrument on an ordinary teaching turn', async () => {
    const msgs = await sent([{ type: 'text', text: 'teach me about tensors' }], 'note-a');
    expect(msgs).toMatch(/end this turn on something the student PRODUCES/);
    expect(msgs).toMatch(/writing_draft/); // the tool, not "a block"
  }, 30_000);

  it('stays out of a bare command turn, which has nothing to teach about yet', async () => {
    const msgs = await sent([{ type: 'data-command', data: { command: 'learn' } }], 'note-b');
    expect(msgs).not.toMatch(/end this turn on something the student PRODUCES/);
  }, 30_000);
});

/**
 * A progress question is not a request to be taught. "How far through my current goal am I?" yields
 * the tokens ["far","through","current","goal"] — none of them a subject, but non-empty, so the gap
 * check searched, matched nothing, and unlocked research. A live run answered that question and
 * wrote an unrelated page, `cuda-current-device`, matched off the word "current".
 */
describe('progress questions do not unlock research', () => {
  const asks = [
    'how far through my current goal am I, and what is next?',
    'how am I doing?',
    'what should I do next?',
    'what did we cover last time?',
    'where am I in this path?',
    'how many pages have I got left?',
  ];
  it.each(asks)('%s is a session question', (t) => {
    expect(isProgressQuestion(t)).toBe(true);
  });

  // Detected by SHAPE: the words themselves must stay available as topics, or the vault goes blind
  // to real subjects that use them.
  const subjects = [
    'teach me about electric current',
    'explain the CUDA current device',
    'what is the next token prediction objective?',
    'how far can gradients propagate through a deep network?',
  ];
  it.each(subjects)('%s is still a subject', (t) => {
    expect(isProgressQuestion(t)).toBe(false);
  });
});

/**
 * A named subject IS the turn. 2c stops the suggestions interrupting an underway topic, but a
 * learner who asked to be taught gradient checkpointing was opened with an unrelated SSE-stream
 * exercise, because that page happened to be due — the asked-for topic reached a block only on the
 * second try.
 */
describe('a named subject gets the turn', () => {
  const sent = async (text: string, thread: string) => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text }] }] as any, 'learn', thread,
    )).text();
    return JSON.stringify(calls[0].messages);
  };

  it('rides a turn that names a subject', async () => {
    expect(await sent('teach me about gradient checkpointing', 'named-a'))
      .toMatch(/the student named a subject in this message/);
  }, 30_000);

  it('stays off a progress question, which names no subject to teach', async () => {
    expect(await sent('how far through my goal am I?', 'named-b'))
      .not.toMatch(/the student named a subject in this message/);
  }, 30_000);

  it('stays off a bare continuation, where the suggestions SHOULD choose', async () => {
    expect(await sent('ok', 'named-c'))
      .not.toMatch(/the student named a subject in this message/);
  }, 30_000);
});

/**
 * Every code_exercise pattern is pre-authored, so most subjects have none. Told to pick "the
 * closest", the model picks one regardless: a gradient-checkpointing request was answered with an
 * SSE-stream exercise, twice, across two prose rules written to stop exactly that. The tool is
 * withheld when nothing fits, leaving the tutor its other instruments.
 */
describe('code_exercise is withheld when no pattern fits the subject', () => {
  const PATTERNS = ['stream-consumer — Consume an SSE token stream', 'pytorch-construct-name — Format a test id'];

  it('keeps it when a pattern genuinely covers the subject', () => {
    const names = turnBlockTools(false, PATTERNS, false, ['stream', 'consumer']).map((t) => t.name);
    expect(names).toContain('code_exercise');
  });

  it('matches on the pattern TITLE too, not just its id', () => {
    expect(relatedPattern(PATTERNS, ['token'])).toBe(true);
  });

  it('withholds it for a subject nothing covers, leaving other instruments', () => {
    const names = turnBlockTools(false, PATTERNS, false, ['gradient', 'checkpointing']).map((t) => t.name);
    expect(names).not.toContain('code_exercise');
    expect(names).toContain('writing_draft');
    expect(names).toContain('structured_check');
  });

  it('leaves a topicless turn alone — nothing to judge relatedness against', () => {
    expect(turnBlockTools(false, PATTERNS, false, []).map((t) => t.name)).toContain('code_exercise');
  });
});

/**
 * create_path requires every stop to EXIST. A tutor that has just had a six-stop syllabus approved
 * has written one page, so it could only build a one-stop path — the learner reads six stops in the
 * chat and sees 0/1 in the UI. The harness fills the gap through Engram's own write_page.
 */
describe('a path can name stops that are not written yet', () => {
  const build = () => {
    const calls: any[] = [];
    let created = false;
    const raw = [
      {
        name: 'create_path',
        description: 'path',
        execute: async (a: any) => {
          calls.push(['create_path', a.pages]);
          if (created) return { ok: true };
          created = true;
          return {
            isError: true,
            content: [{ type: 'text', text: 'pages not found: intervals-and-scales, chords-and-triads' }],
          };
        },
      },
      {
        name: 'write_page',
        description: 'write',
        execute: async (a: any) => { calls.push(['write_page', a.slug, a.status]); return { ok: true }; },
      },
    ] as any;
    return { tools: guardMcpTools(raw, 'kid', ['pitch-and-rhythm'], [], undefined), calls };
  };

  it('stubs the missing stops and retries once', async () => {
    const { tools, calls } = build();
    const res: any = await tools[0].execute!({
      slug: 'music-theory', title: 'Music Theory', narrative: 'x',
      pages: ['pitch-and-rhythm', 'intervals-and-scales', 'chords-and-triads'],
    });
    expect(res.isError).toBeFalsy();
    const written = calls.filter((c) => c[0] === 'write_page');
    expect(written.map((c) => c[1])).toEqual(['intervals-and-scales', 'chords-and-triads']);
    // Stubs, not fabricated content — vaultGap treats a stub as "not yet known" and researches it
    // when the learner reaches that stop.
    expect(written.every((c) => c[2] === 'stub')).toBe(true);
    expect(calls.filter((c) => c[0] === 'create_path')).toHaveLength(2); // failed, then retried
  });

  it('leaves a path whose pages all exist completely alone', async () => {
    const { tools, calls } = build();
    // First call succeeds only on retry in this fake; assert the no-error path separately.
    await tools[0].execute!({ slug: 'p', title: 'P', narrative: 'x', pages: ['pitch-and-rhythm'] });
    await tools[0].execute!({ slug: 'p2', title: 'P2', narrative: 'x', pages: ['pitch-and-rhythm'] });
    // The SECOND create_path succeeds outright, so it must not have triggered any further writes.
    const writesAfter = calls.slice(calls.findIndex((c) => c[0] === 'create_path' && calls.indexOf(c) > 0));
    expect(writesAfter.filter((c) => c[0] === 'write_page')).toHaveLength(0);
  });
});

/**
 * Rule 8 asks the tutor to pass `resolves` when graded work shows a recorded misconception
 * corrected, and it requires QUOTING the recorded text — which the tutor has to recall from a tool
 * result several turns back. It did not: a learner explained retain_graph correctly, earned
 * explained-correctly, and the confusion stayed on the record, so the repair queue would propose it
 * forever. The harness knows both halves, so it hands over the exact strings.
 */
describe('the resolve-this note', () => {
  // `correct` drives a real exact-match grade (the harness re-grades; an injected verdict is
  // ignored), so these exercise the actual path rather than a hand-written grading object.
  const drive = async (correct: boolean, misconceptions: string[], thread: string) => {
    const { model, calls } = textOnly();
    // Spread loses the prototype's methods (listSlugs is one), so delegate explicitly.
    const lwWithState = {
      listSlugs: (...a: any[]) => (lw as any).listSlugs(...a),
      tools: (...a: any[]) => (lw as any).tools(...a),
      call: async (name: string, args: any) => {
        if (name === 'get_student_state') return { 'p-a': { misconceptions } };
        return (lw as any).call(name, args);
      },
    } as any;
    const session = createTutorSession(
      lwWithState, { student: 'kid', vault, models: {} } as any, { model },
    );
    // A graded block output in the history is what makes this a grading turn.
    await (await session.respond([
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'check me' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [{
          type: 'tool-quick_check',
          toolCallId: 'c1',
          state: 'output-available',
          input: { question: 'q', pageSlug: 'p-a', mode: 'text', expected: 'mangled name' },
          output: { answer: correct ? 'mangled name' : 'something else entirely' },
        }],
      },
    ] as any, 'learn', thread)).text();
    return JSON.stringify(calls[0].messages);
  };

  it('hands over the exact recorded string after a page is graded WELL', async () => {
    const msgs = await drive(true, ['retain_graph makes training faster'], 'res-a');
    expect(msgs).toMatch(/still carries/);
    expect(msgs).toContain('retain_graph makes training faster'); // verbatim, to copy
    expect(msgs).toMatch(/COPIED EXACTLY/);
  }, 30_000);

  it('stays silent when the page carries no misconception', async () => {
    expect(await drive(true, [], 'res-b')).not.toMatch(/still carries/);
  }, 30_000);

  it('stays silent when the learner STRUGGLED — a struggle is not a repair', async () => {
    expect(await drive(false, ['retain_graph makes training faster'], 'res-c'))
      .not.toMatch(/still carries/);
  }, 30_000);
});

/**
 * Evidence must never be lost to a missing page. A tutor that researched mixture-of-experts
 * routing (a topic the vault did not cover), graded real work on it, and recorded against a slug
 * it invented got "page not found" — and the learner's work vanished. write_page unlocks on a
 * vault gap, but the gap check can miss, and when it does nothing catches the loss.
 */
describe('a missing page does not swallow earned evidence', () => {
  const build = () => {
    const calls: any[] = [];
    let exists = false;
    const raw = [
      {
        name: 'record_evidence',
        description: 'record',
        execute: async (a: any) => {
          calls.push(['record', a.slug]);
          if (exists) return { ok: true };
          return { isError: true, content: [{ type: 'text', text: `page not found: ${a.slug}` }] };
        },
      },
      {
        name: 'write_page',
        description: 'write',
        execute: async (a: any) => { calls.push(['write', a.slug, a.status]); exists = true; return { ok: true }; },
      },
    ] as any;
    return { tools: guardMcpTools(raw, 'kid', ['known-page'], [], undefined), calls };
  };

  it('stubs the page and retries, so the evidence lands', async () => {
    const { tools, calls } = build();
    const res: any = await tools[0].execute!({
      student: 'kid', slug: 'mixture-of-experts-routing', kind: 'struggled', note: 'graded work',
    });
    expect(res.isError).toBeFalsy();
    expect(calls.filter((c) => c[0] === 'write')).toEqual([['write', 'mixture-of-experts-routing', 'stub']]);
    expect(calls.filter((c) => c[0] === 'record')).toHaveLength(2); // failed, then retried
  });

  it('leaves a successful record alone', async () => {
    const calls: any[] = [];
    const raw = [{ name: 'record_evidence', description: 'r', execute: async (a: any) => { calls.push(a.slug); return { ok: true }; } }] as any;
    const tools = guardMcpTools(raw, 'kid', ['known-page'], [], undefined);
    await tools[0].execute!({ student: 'kid', slug: 'known-page', kind: 'exposed', note: 'n' });
    expect(calls).toHaveLength(1); // no retry, no stub
  });

  it('does not stub for an unrelated failure', async () => {
    const calls: any[] = [];
    const raw = [
      { name: 'record_evidence', description: 'r', execute: async () => ({ isError: true, content: [{ type: 'text', text: 'engram is down' }] }) },
      { name: 'write_page', description: 'w', execute: async (a: any) => { calls.push(a.slug); return { ok: true }; } },
    ] as any;
    const tools = guardMcpTools(raw, 'kid', [], [], undefined);
    await tools[0].execute!({ student: 'kid', slug: 'x', kind: 'exposed', note: 'n' });
    expect(calls).toHaveLength(0); // a transport failure is not a missing page
  });
});

/**
 * The vault knows when a page is guesswork — no sources, a stub, too thin — and until now it told
 * only the tutor (the HARNESS gap directive) and the guardrail log. The learner is the one being
 * taught from it, and the mastery they earn lands on it. The page panel cannot carry this by
 * itself: it renders a Sources section only when sources exist, so "written from memory, never
 * checked" shows up as a missing section, which is not a thing anyone reads.
 */
describe('the learner hears what the vault knows about the page under the lesson', () => {
  const ask = (text: string) =>
    [{ id: `u-${text.length}`, role: 'user', parts: [{ type: 'text', text }] }] as any;

  it('names the page and why it is not solid ground', async () => {
    const { model } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const body = await (await session.respond(ask('tell me about photosynthesis'), 'learn', 'ground-1')).text();
    expect(body).toMatch(/not solid ground/);
    expect(body).toMatch(/photosynthesis/);
    expect(body).toMatch(/cites no sources/); // the vault's own words, not a paraphrase
  }, 30_000);

  it('says it once per thread — a warning under every answer is one nobody reads', async () => {
    const { model } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const first = await (await session.respond(ask('tell me about photosynthesis'), 'learn', 'ground-2')).text();
    expect(first).toMatch(/not solid ground/);
    const second = await (await session.respond(ask('more about photosynthesis please'), 'learn', 'ground-2')).text();
    expect(second).not.toMatch(/not solid ground/);
    // A different thread has not been told, so it still is.
    const other = await (await session.respond(ask('tell me about photosynthesis'), 'learn', 'ground-3')).text();
    expect(other).toMatch(/not solid ground/);
  }, 30_000);

  it('leaves a solid sourced page alone', async () => {
    const { model } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const body = await (await session.respond(ask('remind me how arithmetic works'), 'learn', 'ground-4')).text();
    expect(body).not.toMatch(/not solid ground/);
  }, 30_000);

  // Last of these on purpose: the rewrite is the point, and it leaves `photosynthesis` sourced —
  // so nothing after it may depend on that page still being the unsourced fixture.
  it('stays quiet when the turn rewrote the page — the ground changed under the warning', async () => {
    const model = turnsModel([
      { toolCalls: [{ toolName: 'write_page', input: {
        slug: 'photosynthesis', title: 'Photosynthesis',
        body: `Light-dependent and light-independent reactions. ${'Checked prose. '.repeat(40)}`,
        sources: ['https://example.edu/photosynthesis'],
      } }] },
      { text: 'Rewrote it from what I read, then taught from that.' },
    ]);
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const body = await (await session.respond(ask('tell me about photosynthesis'), 'learn', 'ground-5')).text();
    expect(body).not.toMatch(/not solid ground/);
    // …and the silence is honest only because the write LANDED. Without this the test would also
    // pass on a rejected write_page, which is the one case the learner most needs telling about.
    expect(readFileSync(join(vault, 'pages', 'photosynthesis.md'), 'utf8')).toMatch(/example\.edu/);
  }, 30_000);
});

/**
 * untouchedSlugEvidence flags evidence recorded against a page the turn never touched — the FSDP2
 * incident, where a real-but-unrelated slug gained mastery. `touched` is built from the turn's own
 * tool calls, and a grade turn makes none against the graded page: the harness hands the tutor the
 * machine's evidence and it records it, with no reason to re-read. So the single most ordinary
 * honest turn in the system tripped the detector, and a log full of those hides the real ones.
 */
describe('the stray-evidence detector does not fire on the turn it is meant to bless', () => {
  it('counts the block the learner just answered as touching its page', async () => {
    const logPath = join(vault, '.harness', 'guardrail.log');
    const before = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
    const model = turnsModel([
      { toolCalls: [{ toolName: 'record_evidence', input: {
        student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'answered 2+2 correctly',
      } }] },
      { text: 'Right.' },
    ]);
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'quiz me' }] },
      { id: 'a1', role: 'assistant', parts: [{
        type: 'tool-quick_check', toolCallId: 'tc-stray-1', state: 'output-available',
        input: { question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith' },
        output: { answer: '4' },
      }] },
    ] as any;
    await (await session.respond(history, 'learn', 'stray-thread')).text();
    const logged = readFileSync(logPath, 'utf8').slice(before.length);
    expect(logged).not.toMatch(/never read, staged or wrote/);
  }, 30_000);
});

describe('the UI stream carries the slug the tool actually used', () => {
  it('a near-miss read_page slug reaches the transcript repaired, as the call was', async () => {
    const model = turnsModel([
      { toolCalls: [{ toolName: 'read_page', input: { slug: 'arth' } }] },
      { text: 'Read it.' },
    ]);
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const sse = await (await session.respond(
      [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'what is arithmetic?' }] }] as any, 'learn', 'repair-thread',
    )).text();
    const chunks = sse.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
    const call = chunks.find((c) => c.type === 'tool-input-available' && c.toolName === 'read_page');
    expect(call.input.slug).toBe('arith');
    expect(chunks.some((c) => c.type === 'tool-output-available' && c.toolCallId === call.toolCallId)).toBe(true);
  }, 30_000);
});

// Inline asides (A1): asideRoute.ts answers a side question with a SEPARATE model call and
// persists the result as a `data-aside` part on the message it anchors to — this thread never
// sees it as a turn. The main tutor still needs to know it happened, or the next turn re-explains
// what the student already has, or answers the aside's own question instead of the one it is
// actually waiting on (see session.ts's trailing HARNESS notes).
describe('the aside note', () => {
  it('tells the tutor about aside questions on its last message, and gives the first sentence of the answer', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'teach me arithmetic' }] },
      {
        id: 'a1', role: 'assistant', parts: [
          { type: 'text', text: 'Addition combines two numbers into a sum.' },
          {
            type: 'data-aside', id: 'aside-1',
            data: {
              question: 'what does "sum" mean?',
              answer: 'A sum is the result of adding numbers. It shows up throughout arithmetic.',
            },
          },
        ],
      },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'ok, now teach me subtraction' }] },
    ] as any;
    await (await session.respond(history, 'learn', 'aside-note-thread')).text();

    const tail = JSON.stringify(calls[0].messages[calls[0].messages.length - 1]);
    expect(tail).toMatch(/HARNESS: while answering, the student asked aside questions about your last message/);
    expect(tail).toMatch(/what does \\"sum\\" mean\?/);
    expect(tail).toMatch(/A sum is the result of adding numbers\./);
    // Only the first sentence, not the whole answer.
    expect(tail).not.toMatch(/shows up throughout arithmetic/);
    expect(tail).toMatch(/still expect their answer to your pending question/);
  }, 30_000);

  it('adds nothing when the last assistant message carries no aside', async () => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, { student: 'kid', vault, models: {} } as any, { model });
    const history = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'teach me arithmetic' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Addition combines two numbers into a sum.' }] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'ok, now teach me subtraction' }] },
    ] as any;
    await (await session.respond(history, 'learn', 'no-aside-note-thread')).text();
    expect(JSON.stringify(calls[0].messages)).not.toMatch(/asked aside questions/);
  }, 30_000);
});

// Chat is the default mode (deriveMode.ts): the learner's turn, not a lesson plan. It keeps every
// capability freeform has, gets the practice blocks too, and runs on chat-system-prompt.md with none
// of the tutor's per-turn forcing — the forcing that made "hi" resume last session's topic and put
// blocks into turns that only wanted an answer.
describe('chat mode', () => {
  const drive = async (mode: 'chat' | 'learn', text: string) => {
    const { model, calls } = textOnly();
    const session = createTutorSession(lw, {
      student: 'kid', vault, models: {}, search: { searxng: 'http://127.0.0.1:1' },
    } as any, { model });
    await (await session.respond([
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Hello — what would you like to explore?' }] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text }] },
    ] as any, mode, `chat-mode-${mode}-${text.length}`)).text();
    return {
      tools: (calls[0].tools ?? []).map((t: any) => t.name),
      system: calls[0].system ?? '',
      // What the HARNESS injected this turn: the user-role messages after the history.
      notes: JSON.stringify((calls[0].messages ?? []).slice(3)),
    };
  };

  it('offers research, vault writes and the practice blocks — even where a solid page covers it', async () => {
    // A learn turn on this text gets no research at all: a solid, sourced page covers it.
    const { tools } = await drive('chat', 'remind me how arithmetic works');
    for (const name of ['web_search', 'read_url', 'write_page', 'ingest_paper', 'generate_exercise', 'quick_check', 'writing_draft']) {
      expect(tools, name).toContain(name);
    }
    // A one-click "write this up" is for modes that cannot write; chat can.
    expect(tools).not.toContain('offer_write');
  }, 30_000);

  it('runs on the chat prompt, not the tutor rulebook', async () => {
    const chat = await drive('chat', 'what is a monad?');
    expect(chat.system).toContain('# Myelin Chat Prompt');
    expect(chat.system).not.toContain('# Engram Harness Tutor Prompt');
    const learn = await drive('learn', 'what is a monad?');
    expect(learn.system).toContain('# Engram Harness Tutor Prompt');
  }, 30_000);

  it('adds none of the tutor forcing notes, which learn still gets', async () => {
    const chat = await drive('chat', 'teach me arithmetic');
    expect(chat.notes).not.toMatch(/something the student PRODUCES/);
    expect(chat.notes).not.toMatch(/the student named a subject in this message/);
    const learn = await drive('learn', 'teach me arithmetic');
    expect(learn.notes).toMatch(/something the student PRODUCES/);
    expect(learn.notes).toMatch(/the student named a subject in this message/);
  }, 30_000);

  it('answers a reader passage without forcing a block', async () => {
    const passage = 'From the source “Arithmetic”:\n\n> Addition combines two numbers.\n\nWhat does this mean?';
    const chat = await drive('chat', passage);
    expect(chat.notes).toMatch(/this came from the reader/);
    expect(chat.notes).not.toMatch(/END THE TURN ON A BLOCK/);
    const learn = await drive('learn', passage);
    expect(learn.notes).toMatch(/END THE TURN ON A BLOCK/);
  }, 30_000);

  it('files a long answer from memory into lesson notes in learn, but not in chat', async () => {
    const vaultForNotes = mkdtempSync(join(tmpdir(), 'lwh-chat-notes-'));
    mkdirSync(join(vaultForNotes, 'pages'), { recursive: true });
    const answer = `Arithmetic is the study of numbers under addition and multiplication. ${'More detail. '.repeat(40)}`;
    const run = async (mode: 'chat' | 'learn') => {
      const model = streamModel(() => ({ text: answer }));
      const session = createTutorSession(lw, {
        student: 'kid', vault: vaultForNotes, models: {}, autoCompile: false,
      } as any, { model });
      await (await session.respond([
        { id: `u-${mode}`, role: 'user', parts: [{ type: 'text', text: 'explain arithmetic properly' }] },
      ] as any, mode, `notes-${mode}`)).text();
    };
    const queued = (thread: string) => readQueue(vaultForNotes)
      .filter((e) => e.book === 'lesson-notes' && e.chapter.includes(`/${thread}/`));
    await run('learn');
    await expect.poll(() => queued('notes-learn').length).toBe(1);
    await run('chat');
    // Give the fire-and-forget enqueue the same chance it had above before asserting absence.
    await new Promise((r) => setTimeout(r, 300));
    expect(queued('notes-chat')).toHaveLength(0);
  }, 30_000);
});

/**
 * Evidence verified by result. The guard spends a credit only when record_evidence LANDED, so the
 * credits still unspent after a run are exactly the evidence that did not: a refused record, a
 * failed one, or none at all. Counting emitted calls missed all three.
 */
describe('unspent credits', () => {
  const guarded = (earned: { slug: string; kind: string }[], fail = false) => {
    const raw = [{
      name: 'record_evidence', description: 'record',
      execute: async () => (fail ? { isError: true, content: [{ type: 'text', text: 'disk full' }] } : { ok: true }),
    }] as any;
    return guardMcpTools(raw, 'kid', ['arith', 'biology'], earned);
  };
  const rec = (slug: string, kind: string) => ({ student: 'kid', slug, kind, note: 'n' });

  it('is the whole grade until a record lands, and empty after', async () => {
    const tools = guarded([{ slug: 'arith', kind: 'applied-correctly' }]);
    expect(tools.unspentCredits()).toEqual([{ slug: 'arith', kind: 'applied-correctly' }]);
    await tools[0].execute!(rec('arith', 'applied-correctly'));
    expect(tools.unspentCredits()).toEqual([]);
  });

  it('a refused call spends nothing', async () => {
    const tools = guarded([{ slug: 'arith', kind: 'applied-correctly' }]);
    const res: any = await tools[0].execute!(rec('arith', 'explained-correctly'));
    expect(res.isError).toBe(true);
    expect(tools.unspentCredits()).toEqual([{ slug: 'arith', kind: 'applied-correctly' }]);
  });

  it('a call Engram failed spends nothing, so the evidence is reported unrecorded', async () => {
    const tools = guarded([{ slug: 'arith', kind: 'applied-correctly' }], true);
    await tools[0].execute!(rec('arith', 'applied-correctly'));
    expect(tools.unspentCredits()).toEqual([{ slug: 'arith', kind: 'applied-correctly' }]);
  });

  it('a near-miss slug is repaired before the credit lookup, so a credit on the real page pays', async () => {
    const tools = guarded([{ slug: 'arith', kind: 'applied-correctly' }]);
    const res: any = await tools[0].execute!(rec('arith-basics', 'applied-correctly'));
    expect(res.isError).toBeUndefined();
    expect(tools.unspentCredits()).toEqual([]);
  });

  it('a graded observation is paid by any observation recorded on that page, not by a proving kind', async () => {
    const tools = guarded([{ slug: 'arith', kind: 'struggled' }, { slug: 'biology', kind: 'exposed' }]);
    await tools[0].execute!(rec('arith', 'misconception'));
    expect(tools.unspentCredits()).toEqual([{ slug: 'biology', kind: 'exposed' }]);
    await tools[0].execute!(rec('biology', 'exposed'));
    expect(tools.unspentCredits()).toEqual([]);
  });

  it('two graded blocks on one page are two credits', async () => {
    const tools = guarded([{ slug: 'arith', kind: 'applied-correctly' }, { slug: 'arith', kind: 'applied-correctly' }]);
    await tools[0].execute!(rec('arith', 'applied-correctly'));
    expect(tools.unspentCredits()).toHaveLength(1);
  });
});

describe('block pageSlugs are repaired the way record_evidence slugs are', () => {
  const known = ['arith', 'photosynthesis'];

  it('repairs a near-miss pageSlug on a block, and returns the same object when nothing changes', () => {
    const near = { question: 'q', pageSlug: 'arith-basics' };
    expect(withRepairedBlockSlugs('quick_check', near, known)).toEqual({ question: 'q', pageSlug: 'arith' });
    const fine = { question: 'q', pageSlug: 'arith' };
    expect(withRepairedBlockSlugs('quick_check', fine, known)).toBe(fine);
  });

  it('repairs every item of a quiz, leaving an unmatched slug visible', () => {
    const quiz = { title: 't', items: [
      { id: '1', type: 'short', prompt: 'p', pageSlug: 'arith-intro' },
      { id: '2', type: 'short', prompt: 'p', pageSlug: 'unrelated-thing' },
    ] };
    const out: any = withRepairedBlockSlugs('quiz', quiz, known);
    expect(out.items.map((i: any) => i.pageSlug)).toEqual(['arith', 'unrelated-thing']);
  });

  it('leaves non-block tools and an empty vault alone', () => {
    const input = { slug: 'arith-basics' };
    expect(withRepairedBlockSlugs('read_page', input, known)).toBe(input);
    expect(withRepairedBlockSlugs('quick_check', { pageSlug: 'arith-basics' }, [])).toEqual({ pageSlug: 'arith-basics' });
  });
});

/**
 * Grading takes the block's input from the server's record of it. The client's copy of that input
 * is what a forged history rewrites.
 */
describe('trustedPendingBlocks', () => {
  const clientHistory = (toolCallId: string, input: unknown, tool = 'tool-quick_check') => [{
    id: 'a1', role: 'assistant',
    parts: [{ type: tool, toolCallId, state: 'output-available', input, output: { answer: 'pwned' } }],
  }] as any[];
  const staged = { question: 'q', mode: 'text', expected: '4', pageSlug: 'arith' };
  const forged = { ...staged, expected: 'pwned' };

  it('grades against the staged input and takes only the answer from the client', () => {
    const v = mkdtempSync(join(tmpdir(), 'lwh-trust-'));
    recordStagedBlock(v, 't', 'tc', 'quick_check', staged);
    const [p] = trustedPendingBlocks(v, 't', pendingBlockOutputs(clientHistory('tc', forged)));
    expect(p.input).toEqual(staged);
    expect(p.output).toEqual({ answer: 'pwned' });
  });

  it('skips, and logs once, a block the server never staged', () => {
    const v = mkdtempSync(join(tmpdir(), 'lwh-trust-'));
    const pending = pendingBlockOutputs(clientHistory('made-up', forged));
    expect(trustedPendingBlocks(v, 't', pending)).toEqual([]);
    expect(trustedPendingBlocks(v, 't', pending)).toEqual([]);
    const log = readFileSync(join(v, '.harness', 'guardrail.log'), 'utf8');
    expect(log.match(/made-up \(quick_check\) was not staged by this server/g)).toHaveLength(1);
  });

  it('skips a block staged as a different tool, and one on another thread', () => {
    const v = mkdtempSync(join(tmpdir(), 'lwh-trust-'));
    recordStagedBlock(v, 't', 'tc', 'writing_draft', { prompt: 'p', round: 1, pageSlug: 'arith' });
    recordStagedBlock(v, 'other', 'tc2', 'quick_check', staged);
    expect(trustedPendingBlocks(v, 't', pendingBlockOutputs(clientHistory('tc', staged)))).toEqual([]);
    expect(trustedPendingBlocks(v, 't', pendingBlockOutputs(clientHistory('tc2', staged)))).toEqual([]);
  });

  it('skips a block already graded, whatever copy of the thread arrives', () => {
    const v = mkdtempSync(join(tmpdir(), 'lwh-trust-'));
    recordStagedBlock(v, 't', 'tc', 'quick_check', staged);
    markBlocksGraded(v, 't', ['tc']);
    expect(trustedPendingBlocks(v, 't', pendingBlockOutputs(clientHistory('tc', staged)))).toEqual([]);
    expect(readFileSync(join(v, '.harness', 'guardrail.log'), 'utf8')).toMatch(/tc \(quick_check\) was already graded/);
  });
});
