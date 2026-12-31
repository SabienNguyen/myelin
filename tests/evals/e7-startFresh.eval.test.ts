// E7: "Start fresh" mid-history. The chat is archived (transcript, summary blocks, a readable .md),
// a carry-over summary is written, and the NEXT turn starts a new transcript whose system prompt
// carries that summary. The request for it has to be legal: a fresh thread has one user message,
// no thinking to replay, and a system prompt with an extra section.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forcing, reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

describe('E7 — Start fresh', () => {
  it('archives the chat, writes the carry-over, and the next turn carries it in its system prompt', async () => {
    const s = await world.scenario().start();
    const chat = { threadId: 'default' };
    s.sim.script(
      reply([thinking('Define it.'), text('Arithmetic is the study of numbers.')], { label: 'turn 1' }),
      reply([thinking('Give an example.'), text('For example, 7 + 5 = 12.')], { label: 'turn 2' }),
      reply([toolUse('history_summary', {
        summary: 'CARRYOVER-SENTINEL: the student learned what arithmetic is and saw 7 + 5.',
        openThreads: ['carrying in addition'],
      })], { when: forcing('history_summary'), label: 'summary' }),
      reply([thinking('Pick up where we stopped.'), text('Last time we covered addition.')], { label: 'fresh turn' }),
      reply([thinking('Continue.'), text('Next, carrying.')], { label: 'fresh turn 2' }),
    );
    await s.send('Explain what arithmetic is.', chat);
    await s.send('Show me an example.', chat);
    expect(s.thread('default')).toHaveLength(4);

    const res = await s.app.request('/api/thread/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    const reset = await res.json() as { archived: boolean; archive: string };
    expect(reset.archived).toBe(true);

    // On disk: transcript, readable copy, carry-over; the live chat is gone.
    const archive = join(world.vault, '.harness', 'archive');
    expect(readdirSync(archive).sort()).toEqual([`${reset.archive}.json`, `${reset.archive}.md`].sort());
    expect(readFileSync(join(archive, `${reset.archive}.md`), 'utf8')).toContain('CARRYOVER-SENTINEL');
    const carry = JSON.parse(readFileSync(join(world.vault, '.harness', 'carryover.json'), 'utf8'));
    expect(carry).toMatchObject({ fromArchive: reset.archive });
    expect(carry.summary).toContain('CARRYOVER-SENTINEL');
    expect(existsSync(join(world.vault, '.harness', 'sessions', 'default.json'))).toBe(false);
    expect(s.thread('default')).toEqual([]);

    // The next turns: a new transcript, the carry-over in the system prompt, nothing refused.
    const fresh = await s.send('Where were we?', chat);
    expect(fresh.finishReason).not.toBe('error');
    expect(fresh.text).toContain('Last time we covered addition');
    const wire = s.sim.served.at(-1)!.body;
    expect(JSON.stringify(wire.system)).toContain('Previously in this chat');
    expect(JSON.stringify(wire.system)).toContain('CARRYOVER-SENTINEL');
    expect(JSON.stringify(wire.messages)).not.toContain('7 + 5 = 12'); // the old transcript did not ride along
    const second = await s.send('Keep going.', chat);
    expect(second.finishReason).not.toBe('error');
    expect(s.thread('default')).toHaveLength(4);
    s.sim.assertClean();
  }, 30_000);
});
