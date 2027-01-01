// E8: history compaction on a long thread. Once the transcript outgrows its token budget the oldest
// turns are replaced, in the model's view only, by a stored summary. The request that does it must
// stay legal and under budget, the saved thread must keep every word, and the next turn must reuse
// the stored block byte for byte (a re-summary every turn would defeat the prompt cache).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_HISTORY_BUDGET_TOKENS } from '../../src/server/historyCompaction.js';
import { forcing, reply, text, toolUse } from './anthropicSim.js';
import { createWorld, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const TURNS = 16;
// Each assistant reply is about 3.5k tokens, so sixteen turns sit well over the default budget.
const filler = (n: number) => `Turn ${n} explanation. ${'Arithmetic detail that fills the window. '.repeat(350)}`;

describe('E8 — history compaction', () => {
  it('summarizes the oldest turns once, keeps the request legal, and replays the block unchanged', async () => {
    const s = await world.scenario().start();
    const history = Array.from({ length: TURNS }, (_, i) => [
      { ...s.userMessage(`Question ${i + 1} about arithmetic?`), id: `u-${i}` },
      { id: `a-${i}`, role: 'assistant' as const, parts: [{ type: 'text', text: filler(i + 1), state: 'done' }] },
    ]).flat();
    s.seedThread(s.threadId, history);
    s.sim.script(
      reply([toolUse('history_summary', {
        summary: 'COMPACTED-SENTINEL: the first turns covered addition and subtraction.', openThreads: [],
      })], { when: forcing('history_summary'), label: 'summary' }),
      reply([text('Here is the next idea.')], { label: 'turn after compaction' }),
      reply([text('And one more.')], { label: 'turn after that' }),
    );

    const first = await s.send('What comes next?');
    expect(first.finishReason).not.toBe('error');
    expect(first.text).toContain('next idea');

    // The tutor request: summary stands in for the oldest turns and the whole thing fits.
    const tutorRequest = s.sim.served.find((r) => !r.body.tool_choice)!.body;
    const wire = JSON.stringify(tutorRequest.messages);
    expect(wire).toContain('COMPACTED-SENTINEL');
    expect(wire).toContain('are summarized below');
    expect(wire).not.toContain('Turn 1 explanation');
    expect(wire).toContain(`Turn ${TURNS} explanation`); // the recent turns stay verbatim
    expect(wire.length / 4).toBeLessThan(DEFAULT_HISTORY_BUDGET_TOKENS);

    // Lossless on disk: every message is still in the saved thread, and the block is stored.
    expect(first.thread).toHaveLength(TURNS * 2 + 2);
    expect(JSON.stringify(first.thread)).toContain('Turn 1 explanation');
    const blocks = JSON.parse(readFileSync(join(world.vault, '.harness', 'compaction', `${s.threadId}.json`), 'utf8'));
    expect(blocks).toHaveLength(1);

    // The next turn re-uses the stored block: no second summary, identical leading message.
    const second = await s.send('Anything else?');
    expect(second.finishReason).not.toBe('error');
    const requests = s.sim.served.filter((r) => !r.body.tool_choice);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]!.body.messages[0])).toBe(JSON.stringify(requests[0]!.body.messages[0]));
    expect(s.sim.served.filter((r) => r.body.tool_choice)).toHaveLength(1);
    expect(requests[1]!.usage!.cacheRead).toBeGreaterThan(0);
    expect(existsSync(join(world.vault, '.harness', 'compaction', `${s.threadId}.json`))).toBe(true);
    s.sim.assertClean();
  }, 60_000);
});
