// E2: one assistant response that interleaves provider-side work and thinking, then a client tool
// call, with the loop continuing from it. This is the shape of the owner's failing turn: with
// web_search_20260209 the model searches PROGRAMMATICALLY (dynamic filtering), so a single response
// holds, in order,
//   thinking, server_tool_use(code_execution), server_tool_use(web_search, caller),
//   web_search_tool_result, code_execution_tool_result, thinking, ... (three rounds), text,
//   tool_use(client tool, caller)
// and the API requires the next request to echo that assistant message block for block.
//
// KNOWN FAILURE on master, fixed on branch `interleaved-server-tools`: the loop rebuilds the
// message as all thinking, then text, then tool calls, and drops every server block, so the second
// request 400s with "`thinking` or `redacted_thinking` blocks in the latest `assistant` message
// cannot be modified". The strict cases are `it.fails` so the suite stays green until the fix
// lands; the pin test right below each one keeps them honest, because it fails if the scenario
// breaks for any reason other than that 400.
// TODO(interleaved-server-tools): when that branch merges, change `it.fails` to `it` in this file
// and delete the pin tests.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  programmaticSearch, reply, text, thinking, toolUse, type SimTurn,
} from './anthropicSim.js';
import { createWorld, toolParts, type TurnResult, type Scenario, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const MODIFIED = /`thinking` or `redacted_thinking` blocks in the latest `assistant` message cannot be modified/;
const direct = { caller: { type: 'direct' } };

/** The response the owner's turn produced: three rounds of thinking and programmatic search, a
 *  line of prose, then the client call. */
const researchThenTool = (tool: ReturnType<typeof toolUse>): SimTurn => reply([
  thinking('Check what the vault already says before searching.'),
  programmaticSearch('arithmetic integer operations'),
  thinking('The first source is thin; cross-check with a second.'),
  programmaticSearch('arithmetic closure properties'),
  thinking('Two sources agree. Now read our own page.'),
  text('Two sources agree. Checking our page next.'),
  tool,
], { label: 'research then client tool' });

async function plainToolLoop(s: Scenario): Promise<TurnResult> {
  s.sim.script(
    researchThenTool(toolUse('read_page', { slug: 'arith' }, direct)),
    reply([thinking('The page matches.'), text('Arithmetic is closed under addition and multiplication.')], { label: 'after the read' }),
  );
  return s.send('Teach me about arithmetic, and check your sources.');
}

describe('E2 — interleaved thinking and programmatic web search, then a client tool', () => {
  it.fails('continues the loop: the second request echoes the whole in-flight message and the turn ends in prose', async () => {
    const s = await world.scenario().start();
    const turn = await plainToolLoop(s);

    expect(s.sim.rejections).toEqual([]);
    expect(turn.finishReason).not.toBe('error');
    expect(turn.text).toContain('closed under addition and multiplication');
    expect(toolParts(turn.thread, 'read_page')[0]).toMatchObject({ state: 'output-available' });
    expect(s.sim.served).toHaveLength(2);
    s.sim.assertClean();
  }, 30_000);

  it('pin: whatever else breaks, the only provider refusal is the "cannot be modified" 400', async () => {
    const s = await world.scenario().start();
    await plainToolLoop(s);
    expect(s.sim.unscripted).toEqual([]);
    for (const refusal of s.sim.rejections) expect(refusal).toMatch(MODIFIED);
  }, 30_000);
});

// E2b: the same turn, but it ends by staging a block the learner answers, so the in-flight message
// has to be rebuilt from the PERSISTED thread on the resubmit. Whether that rebuild matters depends
// on what rides behind it. A graded block (quick_check) gets a HARNESS note with the grade appended
// after the results, which makes that note the last real user message: the assistant turn before it
// is an earlier turn, the wire drops its thinking and server blocks, and nothing needs to be exact.
// A navigation block (open_source) is never graded, so no note follows and the resubmit really does
// continue the in-flight turn.
describe('E2b — a block staged after programmatic search, answered on resubmit', () => {
  const quiz = toolUse('quick_check', {
    question: '2+2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith',
  }, direct);
  const open = toolUse('open_source', { title: 'Arithmetic notes' }, direct);

  /** Stage the block in turn one, answer it, return both turns. */
  async function stageAndAnswer(
    s: Scenario, block: ReturnType<typeof toolUse>, name: string, output: unknown, rest: SimTurn[],
  ): Promise<{ staged: TurnResult; resumed?: TurnResult }> {
    s.sim.script(researchThenTool(block), ...rest);
    const staged = await s.send('Teach me about arithmetic, with sources.');
    if (staged.status !== 200 || staged.finishReason === 'error') return { staged };
    return { staged, resumed: await s.answer(toolParts(staged.thread, name)[0].toolCallId, output) };
  }

  it('a graded block after programmatic search is recorded, and the learner is told so', async () => {
    const s = await world.scenario().start();
    const { staged, resumed } = await stageAndAnswer(s, quiz, 'quick_check', { answer: '4' }, [
      reply([thinking('Correct; record it.'), toolUse('record_evidence', {
        student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'quick_check 2+2 answered correctly',
      })], { label: 'record' }),
      reply([thinking('Say so.'), text('Right, 4. That is recorded.')], { label: 'close' }),
    ]);

    expect(staged.finishReason).not.toBe('error');
    expect(resumed?.finishReason).not.toBe('error');
    expect(resumed?.text).toContain('That is recorded');
    expect(s.sim.rejections).toEqual([]);
    s.sim.assertClean();
  }, 30_000);

  const resume = (s: Scenario) => stageAndAnswer(s, open, 'open_source', { opened: 'Arithmetic notes' }, [
    reply([thinking('They are looking at it now.'), text('Notes are open beside the chat.')], { label: 'after open' }),
  ]);

  it.fails('an ungraded block resumes the in-flight turn exactly, from the persisted thread', async () => {
    const s = await world.scenario().start();
    const { staged, resumed } = await resume(s);

    expect(staged.finishReason).not.toBe('error');
    expect(resumed?.finishReason).not.toBe('error');
    expect(resumed?.text).toContain('Notes are open');
    expect(s.sim.rejections).toEqual([]);
    s.sim.assertClean();
  }, 30_000);

  it('pin: the only provider refusal is the "cannot be modified" 400', async () => {
    const s = await world.scenario().start();
    await resume(s);
    expect(s.sim.unscripted).toEqual([]);
    for (const refusal of s.sim.rejections) expect(refusal).toMatch(MODIFIED);
  }, 30_000);
});
