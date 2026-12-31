// E3: a graded block, end to end. The tutor stages a quick_check, the learner answers through the
// block-resubmit path, the harness grades it before the model runs, the tutor records the
// evidence, and Engram's student file shows the page moving. The evidence guard has to hold its
// line on the way: a proving kind the grade did not earn is refused, and the refusal reaches the
// model as a tool result it can recover from.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, toolParts, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const quiz = {
  question: 'What is 2 + 2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith',
} as const;
const record = (kind: string) => toolUse('record_evidence', {
  student: 'kid', slug: 'arith', kind, note: 'quick_check: What is 2 + 2? answered 4',
});

describe('E3 — graded block, evidence guard, Engram student state', () => {
  it('records the earned evidence, refuses the unearned kind, and moves the page', async () => {
    const s = await world.scenario().start();
    s.sim.script(
      reply([thinking('Stage a quick check on arithmetic.'), text('One quick check first.'), toolUse('quick_check', quiz)], { label: 'stage' }),
      // Tries to claim more than the grade earned, then settles for what the grade did earn.
      reply([thinking('Graded correct. Record that they can explain it.'), record('explained-correctly')], { label: 'overreach' }),
      reply([thinking('Refused. The grade earned applied-correctly.'), record('applied-correctly')], { label: 'earned' }),
      reply([thinking('Say so.'), text('Correct, 4. I have recorded it.')], { label: 'close' }),
    );
    expect(s.student()['arith']).toBeUndefined();

    const staged = await s.send('Quiz me on arithmetic.', { mode: 'learn' });
    expect(staged.finishReason).not.toBe('error');
    expect(staged.tools).toContain('quick_check');
    const block = toolParts(staged.thread, 'quick_check')[0];
    expect(block.state).toBe('input-available'); // waiting on the learner

    const graded = await s.answer(block.toolCallId, { answer: '4' }, { mode: 'learn' });
    expect(graded.finishReason).not.toBe('error');
    expect(graded.text).toContain('I have recorded it');

    // Persisted: the block carries the machine grade, and both record_evidence calls are there.
    const after = toolParts(graded.thread, 'quick_check')[0];
    expect(after.output.grading).toMatchObject({ verdict: 'correct', source: 'mechanical' });
    const [overreach, earned] = toolParts(graded.thread, 'record_evidence');
    expect(JSON.stringify(overreach.output ?? overreach.errorText)).toMatch(/refused/);
    expect(JSON.stringify(earned.output ?? earned.errorText)).not.toMatch(/refused/);

    // Engram: only the earned evidence landed, and the page left `unseen`.
    const arith = s.student()['arith'];
    expect(arith.evidence.map((e) => e.kind)).toEqual(['applied-correctly']);
    expect(arith.level).toBe('exposed');
    expect(s.sim.served).toHaveLength(4);
    s.sim.assertClean();
  }, 30_000);
});
