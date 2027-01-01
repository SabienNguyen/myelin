// E6: models that refuse a forced tool_choice (the Claude 5.5 and 5.6 families). Chat turns never
// force a tool, so a tutor on such a model looks healthy while every one-shot structured role
// (rubric and annotation grading, card generation, history compaction) answers 400 and its feature
// dies. The models layer retries once as tool_choice auto plus an instruction, keyed off the API's
// own refusal wording. Each role here runs on a DIFFERENT refusing model, because the fallback
// remembers a refusal per model id and the point is to watch each one be refused once and recover.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncOutbound } from '../../src/server/anki/outbound.js';
import { compactionDeps } from '../../src/server/historyCompactionSeam.js';
import { summarySchema } from '../../src/server/historyCompaction.js';
import { seedPracticing } from '../seedStanding.js';
import { offering, reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, STUDENT, toolParts, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const REFUSAL = /tool_choice: type "tool" and "any" are not supported for this model\./;

describe('E6 — a model that refuses a forced tool_choice still grades, makes cards and compacts', () => {
  it('grader: an annotation grade lands on the block after one refused attempt', async () => {
    const s = await world.scenario({ models: { tutor: 'claude-sonnet-5-6', grader: 'claude-sonnet-5-5' } }).start();
    s.sim.script(
      reply([thinking('Stage a short draft.'), text('Write one sentence.'), toolUse('writing_draft', {
        prompt: 'In one sentence, what is arithmetic?', round: 1, pageSlug: 'arith',
      })], { label: 'stage' }),
      reply([toolUse('draft_annotations', {
        annotations: [{ span: 'numbers', category: 'vague', note: 'Which numbers, and what about them?' }],
        skillGrades: { claim: 'weak', concision: 'good', specificity: 'weak' },
      })], { when: offering('draft_annotations'), label: 'grader (auto retry)' }),
      reply([thinking('Weak claim; note it.'), toolUse('record_evidence', {
        student: STUDENT, slug: 'arith', kind: 'struggled', note: 'writing_draft: claim too vague',
      })], { label: 'record' }),
      reply([thinking('Feedback.'), text('Name which numbers you mean.')], { label: 'close' }),
    );
    const staged = await s.send('Give me a writing exercise on arithmetic.');
    const draft = toolParts(staged.thread, 'writing_draft')[0];
    const graded = await s.answer(draft.toolCallId, { draft: 'Arithmetic is about numbers.' });

    expect(graded.finishReason).not.toBe('error');
    expect(graded.text).toContain('Name which numbers');
    const grading = toolParts(graded.thread, 'writing_draft')[0].output.grading;
    expect(grading.annotations.annotations).toHaveLength(1);
    // Exactly one refusal, of the forced request, and nothing else was turned away.
    expect(s.sim.rejections).toHaveLength(1);
    expect(s.sim.rejections[0]).toMatch(REFUSAL);
    expect(s.sim.requests.find((r) => r.status === 400)!.body.model).toBe('claude-sonnet-5-5');
    s.sim.assertClean({ allow: REFUSAL });
  }, 30_000);

  it('card_gen: an outbound sync still produces cards', async () => {
    const s = await world.scenario({ models: { card_gen: 'claude-opus-5-5' } }).start();
    seedPracticing(world.vault, STUDENT, 'arith');
    const anki = { isUp: async () => true, invoke: async (action: string) => (action === 'addNote' ? 1001 : null) };
    s.sim.script(reply([toolUse('cards', { cards: [{ front: 'What is 7 + 5?', back: '12' }] })], {
      when: offering('cards'), label: 'card_gen (auto retry)',
    }));

    const result = await syncOutbound(world.lw, anki as any, s.cfg);

    expect(result).toMatchObject({ pushed: 1, failed: 0 });
    expect(s.sim.rejections).toHaveLength(1);
    expect(s.sim.rejections[0]).toMatch(REFUSAL);
    s.sim.assertClean({ allow: REFUSAL });
  }, 30_000);

  it('compaction: the history summarizer still returns a summary', async () => {
    const s = await world.scenario({ models: { compile: 'claude-opus-5-6' } }).start();
    s.sim.script(reply([toolUse('history_summary', {
      summary: 'The student learned addition.', openThreads: ['an example of carrying'],
    })], { when: offering('history_summary'), label: 'compile (auto retry)' }));

    const summary = await compactionDeps(s.cfg).summarize('Summarize this.', summarySchema);

    expect(summary).toEqual({ summary: 'The student learned addition.', openThreads: ['an example of carrying'] });
    expect(s.sim.rejections).toHaveLength(1);
    expect(s.sim.rejections[0]).toMatch(REFUSAL);
    s.sim.assertClean({ allow: REFUSAL });
  }, 30_000);

  it('the same roles on a model that accepts a forced tool_choice are never refused', async () => {
    const s = await world.scenario({ models: { compile: 'claude-sonnet-5' } }).start();
    s.sim.script(reply([toolUse('history_summary', { summary: 'S', openThreads: [] })], { label: 'compile (forced)' }));
    await compactionDeps(s.cfg).summarize('Summarize this.', summarySchema);
    expect(s.sim.rejections).toEqual([]);
    s.sim.assertClean();
  }, 30_000);
});
