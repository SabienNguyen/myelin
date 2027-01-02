// E13: one step that mixes an executable tool with a block: read_page plus quick_check. The loop
// halted for the block before it ran read_page, so the in-flight assistant message held a
// tool_use with no result, and the learner's answer resubmit (a result for the block only) was
// refused by the API ("tool_use ids were found without tool_result blocks immediately after").
// The turn errored, the card persisted as graded, and the grade was never recorded. The loop now
// runs the executable siblings first, so the paused turn is complete and the resubmit is legal.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, toolParts, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const quiz = {
  question: 'What is 2 + 2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith',
} as const;

describe('E13 — a step mixing an executable tool with a block', () => {
  it('the answer resubmit is legal, the grade is recorded, and the read ran before the halt', async () => {
    const s = await world.scenario().start();
    s.sim.script(
      reply([thinking('Read the page, then stage a check.'), text('A quick check on arithmetic.'),
        toolUse('read_page', { slug: 'arith' }), toolUse('quick_check', quiz)], { label: 'stage' }),
      reply([thinking('Record it.'), toolUse('record_evidence', {
        student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'quick_check: What is 2 + 2? answered 4',
      })], { label: 'record' }),
      reply([text('Correct, 4. Recorded.')], { label: 'close' }),
    );
    const before = s.student()['arith']?.evidence.length ?? 0;

    const staged = await s.send('Quiz me on arithmetic.', { mode: 'learn' });
    expect(staged.finishReason).not.toBe('error');
    // The read finished before the turn paused on the block; only the block waits.
    expect(toolParts(staged.thread, 'read_page')[0].state).toBe('output-available');
    const block = toolParts(staged.thread, 'quick_check')[0];
    expect(block.state).toBe('input-available');

    const graded = await s.answer(block.toolCallId, { answer: '4' }, { mode: 'learn' });

    expect(s.sim.rejections).toEqual([]);
    expect(graded.finishReason).not.toBe('error');
    expect(graded.text).toContain('Recorded');
    expect(s.student()['arith'].evidence.slice(before).map((e) => e.kind)).toEqual(['applied-correctly']);
    s.sim.assertClean();
  }, 30_000);
});
