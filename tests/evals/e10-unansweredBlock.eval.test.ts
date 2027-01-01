// E10: a staged block the learner never answers, followed by a new message. The thread then holds
// an assistant tool_use with no tool_result. The API refuses that ("`tool_use` ids were found
// without `tool_result` blocks immediately after"), and because the dangling call is stored, every
// later turn in the thread used to fail the same way. The same shape follows a turn stopped while
// a block waits.
//
// Found by the strict simulator while building these evals. Fixed in the wire: an earlier turn's
// call with no result is replayed with a "skipped" result (UNANSWERED), while a paused block in the
// in-flight turn stays open for its resubmit.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UNANSWERED } from '../../src/server/llm/wire.js';
import { reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, toolParts, type Scenario, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

async function leaveBlockUnanswered(s: Scenario) {
  s.sim.script(
    reply([thinking('Stage a check.'), text('Quick check:'), toolUse('quick_check', {
      question: 'What is 2 + 2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith',
    })], { label: 'stage' }),
    reply([thinking('Change of topic.'), text('Sure, subtraction it is.')], { label: 'next' }),
    reply([text('Still here.')], { label: 'after' }),
  );
  const staged = await s.send('Quiz me on arithmetic.', { mode: 'learn' });
  expect(toolParts(staged.thread, 'quick_check')[0].state).toBe('input-available');
  return s.send('Actually, explain subtraction instead.', { mode: 'learn' });
}

describe('E10: a block left unanswered when the learner moves on', () => {
  it('the next message is answered, and the turn after it too', async () => {
    const s = await world.scenario().start();
    const next = await leaveBlockUnanswered(s);
    expect(next.finishReason).not.toBe('error');
    expect(next.text).toContain('subtraction it is');
    // The thread stays healthy: a later turn replays the skipped block cleanly as well.
    const after = await s.send('Thanks.', { mode: 'learn' });
    expect(after.finishReason).not.toBe('error');
    expect(s.sim.rejections).toEqual([]);
    s.sim.assertClean();
  }, 30_000);

  it('tells the tutor the block was skipped rather than inventing an answer', async () => {
    const s = await world.scenario().start();
    await leaveBlockUnanswered(s);
    const req = s.sim.served.find((r) => r.turnLabel === 'next')!;
    const messages = (req.body as { messages: Array<{ content: unknown }> }).messages;
    const results = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b: { type: string }) => b.type === 'tool_result');
    expect(results).toHaveLength(1);
    expect(JSON.stringify(results[0].content)).toContain(UNANSWERED.note);
  }, 30_000);
});
