// E12: evidence is verified by RESULT, not by call. The guard used to count the record_evidence
// calls the model emitted. A tutor that recorded a kind the grade had not earned (refused) and
// then closed with prose counted as "recorded": no nudge, no log line, no word to the learner, and
// the graded card stayed in the thread with an empty student file. Now any credit left unspent
// after the run means the evidence did not land: the tutor is nudged with the exact slug and kind,
// and if it is still unspent the turn logs it and tells the learner, in the transcript, that the
// answer was graded but not recorded.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, toolParts, type Scenario, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const quiz = {
  question: 'What is 2 + 2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith',
} as const;
const record = (kind: string) => toolUse('record_evidence', {
  student: 'kid', slug: 'arith', kind, note: 'quick_check: What is 2 + 2? answered 4',
});
const NUDGED = (r: { lastUserText: string }) => r.lastUserText.includes('HARNESS GUARDRAIL');

/** Stage a block, answer it, and have the tutor record only a kind the grade did not earn. */
async function answerWithRefusedRecord(s: Scenario) {
  const staged = await s.send('Quiz me on arithmetic.', { mode: 'learn' });
  const block = toolParts(staged.thread, 'quick_check')[0];
  return s.answer(block.toolCallId, { answer: '4' }, { mode: 'learn' });
}

describe('E12 — unspent credit after the run', () => {
  it('a refused-only record is nudged with the exact slug and kind, and the retry lands', async () => {
    const s = await world.scenario().start();
    s.sim.script(
      reply([thinking('Stage.'), text('One quick check.'), toolUse('quick_check', quiz)], { label: 'stage' }),
      reply([thinking('Record that they can explain it.'), record('explained-correctly')], { label: 'overreach (refused)' }),
      reply([thinking('Done.'), text('Nice work.')], { label: 'closes without recording' }),
      reply([thinking('Record what the grade earned.'), record('applied-correctly')], { when: NUDGED, label: 'nudged record' }),
      reply([text('Correct, 4. Recorded.')], { label: 'close' }),
    );
    const before = s.student()['arith']?.evidence.length ?? 0;

    const graded = await answerWithRefusedRecord(s);

    expect(graded.finishReason).not.toBe('error');
    const nudge = s.sim.served.find((r) => r.turnLabel === 'nudged record')!;
    const nudgeText = JSON.stringify(nudge.body.messages.at(-1));
    expect(nudgeText).toContain('arith');
    expect(nudgeText).toContain('applied-correctly');
    expect(s.student()['arith'].evidence.slice(before).map((e) => e.kind)).toEqual(['applied-correctly']);
    expect(graded.text).not.toMatch(/wasn't recorded/);
    s.sim.assertClean();
  }, 30_000);

  it('still unspent after the nudge: logged, and the learner is told in the turn', async () => {
    const s = await world.scenario().start();
    s.sim.script(
      reply([thinking('Stage.'), text('One quick check.'), toolUse('quick_check', quiz)], { label: 'stage' }),
      reply([thinking('Record that they can explain it.'), record('explained-correctly')], { label: 'overreach (refused)' }),
      reply([text('Nice work.')], { label: 'closes without recording' }),
      reply([text('Sorry, I will leave it.')], { when: NUDGED, label: 'nudged, still nothing' }),
    );
    const before = s.student()['arith']?.evidence.length ?? 0;

    const graded = await answerWithRefusedRecord(s);

    expect(graded.finishReason).not.toBe('error');
    expect(graded.text).toMatch(/graded correct, but it wasn't recorded on arith/);
    expect(s.student()['arith']?.evidence.length ?? 0).toBe(before);
    expect(s.guardrailLog()).toMatch(/unrecorded evidence for quick_check: arith\|applied-correctly/);
    // The note is part of the saved reply, so it survives a reload.
    expect(JSON.stringify(graded.thread)).toContain("wasn't recorded on arith");
    s.sim.assertClean();
  }, 30_000);
});
