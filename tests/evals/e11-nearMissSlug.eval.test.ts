// E11: a block staged on a near-miss pageSlug. Models write 'arith-basics' for the page 'arith'
// (the harness's own comments say so). The evidence guard repairs a record_evidence slug against
// the vault before it looks up the credit, but the credit was minted under the RAW slug, so the
// guard refused "Nothing this turn graded 'arith'" for good: the card showed correct, the tutor's
// retry with the real slug was refused too, and mastery never moved. Credits are now keyed by the
// repaired slug, so the slug the HARNESS note tells the tutor to record and the slug the guard
// accepts are one slug.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking, toolUse, type SimRequest } from './anthropicSim.js';
import { createWorld, toolParts, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const quiz = {
  question: 'What is 2 + 2?', mode: 'choice', choices: ['3', '4'], expected: '4', pageSlug: 'arith-basics',
} as const;

/** What the HARNESS note tells the tutor to record, copied the way a compliant model copies it. */
const slugFromNote = (req: SimRequest): string =>
  /"slug":"([^"]+)"/.exec(req.lastUserText)?.[1] ?? '(no evidence named in the note)';

describe('E11 — a block staged on a near-miss pageSlug', () => {
  it('the evidence the note asks for is accepted, and the page moves', async () => {
    const s = await world.scenario().start();
    s.sim.script(
      reply([thinking('Stage a quick check.'), text('One quick check first.'), toolUse('quick_check', quiz)], { label: 'stage' }),
      reply((req) => [thinking('Record what the note says.'), toolUse('record_evidence', {
        student: 'kid', slug: slugFromNote(req), kind: 'applied-correctly', note: 'quick_check: What is 2 + 2? answered 4',
      })], { label: 'record' }),
      reply([thinking('Say so.'), text('Correct, 4. Recorded.')], { label: 'close' }),
    );
    const before = s.student()['arith']?.evidence.length ?? 0;

    const staged = await s.send('Quiz me on arithmetic.', { mode: 'learn' });
    const block = toolParts(staged.thread, 'quick_check')[0];
    const graded = await s.answer(block.toolCallId, { answer: '4' }, { mode: 'learn' });

    expect(graded.finishReason).not.toBe('error');
    const [record] = toolParts(graded.thread, 'record_evidence');
    expect(JSON.stringify(record.output ?? record.errorText)).not.toMatch(/refused/);
    expect(s.student()['arith'].evidence.slice(before).map((e) => e.kind)).toEqual(['applied-correctly']);
    expect(graded.text).not.toMatch(/wasn't recorded/);
    s.sim.assertClean();
  }, 30_000);
});
