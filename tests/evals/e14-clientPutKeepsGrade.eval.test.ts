// E14: the client's post-turn PUT used to overwrite the server's grade. An answered block left
// ungraded in an older message (the learner typed on before its grade landed) is swept and graded
// by the next turn, and the server saves it. The client then PUT its own copy of every message,
// snapshotted before that grade existed, and saveThread's merge let it win: the block came back
// ungraded, so the next turn graded and credited the same old answer again, and so on for every
// later turn. The merge now keeps a grade the server already saved.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, toolParts, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const quiz = {
  question: 'What is 2 + 2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith',
} as const;

describe('E14 — the client PUT after a turn that swept a stranded block', () => {
  it('keeps the grade, so the next turn does not grade or credit the answer again', async () => {
    const s = await world.scenario().start();
    s.sim.script(
      reply([thinking('Stage.'), text('One quick check.'), toolUse('quick_check', quiz)], { label: 'stage' }),
      // The learner answered and typed on before the grade landed: this turn sweeps the block.
      reply([thinking('Record it.'), toolUse('record_evidence', {
        student: 'kid', slug: 'arith', kind: 'applied-correctly', note: 'quick_check: What is 2 + 2? answered 4',
      })], { label: 'record (sweep)' }),
      reply([text('Recorded. Subtraction next.')], { label: 'close (sweep)' }),
      reply([text('You are welcome.')], { label: 'later turn' }),
    );
    const before = s.student()['arith']?.evidence.length ?? 0;

    const staged = await s.send('Quiz me on arithmetic.', { mode: 'learn' });
    const block = toolParts(staged.thread, 'quick_check')[0];
    // What the browser holds: the answer typed into the block, no grade, and a new message.
    const browserCopy = s.thread();
    const part = browserCopy.flatMap((m) => m.parts).find((p) => p.toolCallId === block.toolCallId);
    part.state = 'output-available';
    part.output = { answer: '4' };
    const sent = [...browserCopy, s.userMessage('Also, what comes after subtraction?')];
    const swept = await s.post(s.threadId, sent, { mode: 'learn' });
    expect(swept.finishReason).not.toBe('error');
    expect(toolParts(swept.thread, 'quick_check')[0].output.grading).toMatchObject({ verdict: 'correct' });

    // The browser's own save after its stream ends: its copy never saw the grade.
    const put = await s.app.request(`/api/thread/${s.threadId}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sent),
    });
    expect(put.status).toBe(200);
    expect(toolParts(s.thread(), 'quick_check')[0].output.grading).toMatchObject({ verdict: 'correct' });

    const later = await s.send('Thanks.', { mode: 'learn' });
    expect(later.finishReason).not.toBe('error');
    const lastRequest = JSON.stringify(s.sim.served.at(-1)!.body.messages);
    expect(lastRequest).not.toContain('HARNESS: graded block results');
    expect(s.student()['arith'].evidence.slice(before).map((e) => e.kind)).toEqual(['applied-correctly']);
    s.sim.assertClean();
  }, 30_000);
});
