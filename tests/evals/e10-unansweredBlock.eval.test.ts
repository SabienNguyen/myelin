// E10: a staged block the learner never answers, followed by a new message. The thread then holds
// an assistant tool_use with no tool_result, which the API refuses ("`tool_use` ids were found
// without `tool_result` blocks immediately after"), and because the dangling call is stored, every
// later turn in that thread fails the same way.
//
// KNOWN FAILURE on master, found by the strict simulator while building these evals; no fix exists
// yet. The same shape follows any turn that ends with a tool call and no result (Stop pressed while
// a block is waiting). The cases are `it.fails` so the suite stays green; the pin test fails if the
// scenario breaks for any reason other than that 400.
// TODO(unanswered-block): answer a dangling block call with a "skipped" result when replaying
// history, or when the learner sends a message instead; then change `it.fails` to `it` and delete
// the pin test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, toolParts, type Scenario, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const DANGLING = /`tool_use` ids were found without `tool_result` blocks immediately after/;

async function leaveBlockUnanswered(s: Scenario) {
  s.sim.script(
    reply([thinking('Stage a check.'), text('Quick check:'), toolUse('quick_check', {
      question: 'What is 2 + 2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith',
    })], { label: 'stage' }),
    reply([thinking('Change of topic.'), text('Sure, subtraction it is.')], { label: 'next' }),
  );
  const staged = await s.send('Quiz me on arithmetic.', { mode: 'learn' });
  expect(toolParts(staged.thread, 'quick_check')[0].state).toBe('input-available');
  return s.send('Actually, explain subtraction instead.', { mode: 'learn' });
}

describe('E10 — a block left unanswered when the learner moves on', () => {
  it.fails('the next message is answered', async () => {
    const s = await world.scenario().start();
    const next = await leaveBlockUnanswered(s);
    expect(next.finishReason).not.toBe('error');
    expect(next.text).toContain('subtraction it is');
    expect(s.sim.rejections).toEqual([]);
    s.sim.assertClean();
  }, 30_000);

  it('pin: the only provider refusal is the dangling tool_use', async () => {
    const s = await world.scenario().start();
    await leaveBlockUnanswered(s);
    expect(s.sim.unscripted).toEqual([]);
    for (const refusal of s.sim.rejections) expect(refusal).toMatch(DANGLING);
  }, 30_000);
});
