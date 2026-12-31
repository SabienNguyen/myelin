// E9: the prompt-cache shape. The cache is a prefix match, so two consecutive turns have to put the
// same tools and system on the wire, byte for byte, with breakpoints on the blocks the adapter
// promises: the tools tail, the system block, the last message and the one before it. The
// simulator keeps cache accounting of its own, so the proof is also in the usage it reports: the
// second turn READS the prefix the first one wrote.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking } from './anthropicSim.js';
import { createWorld, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const marked = (blocks: any[]) => blocks.map((b, i) => (b.cache_control ? i : -1)).filter((i) => i >= 0);

describe('E9 — prompt cache shape', () => {
  it('sends identical tools and system on consecutive turns, with the breakpoints in place, and the second turn reads them', async () => {
    const s = await world.scenario().start();
    s.sim.script(
      reply([thinking('Define it.'), text('Arithmetic is the study of numbers.')], { label: 'turn 1' }),
      reply([thinking('Example.'), text('For example, 7 + 5 = 12.')], { label: 'turn 2' }),
    );
    await s.send('Explain what arithmetic is.');
    await s.send('Show me an example.');
    const [one, two] = s.sim.served;
    const [a, b] = [one!.body, two!.body];

    expect(JSON.stringify(b.tools)).toBe(JSON.stringify(a.tools));
    expect(JSON.stringify(b.system)).toBe(JSON.stringify(a.system));
    expect(a.tools.length).toBeGreaterThan(0);

    // Breakpoints: tools tail, the one system block, last block of the last message, and (from
    // the second message on) of the penultimate one.
    expect(marked(a.tools)).toEqual([a.tools.length - 1]);
    expect(marked(a.system)).toEqual([0]);
    const tail = (m: any) => m.content.at(-1).cache_control;
    expect(tail(a.messages.at(-1))).toEqual({ type: 'ephemeral' });
    expect(tail(b.messages.at(-1))).toEqual({ type: 'ephemeral' });
    expect(tail(b.messages.at(-2))).toEqual({ type: 'ephemeral' });
    // Never more than the four the API allows (the simulator would have refused it).
    const breakpoints = (body: any) => marked(body.tools).length + marked(body.system).length
      + body.messages.reduce((n: number, m: any) => n + marked(m.content).length, 0);
    expect(breakpoints(b)).toBeLessThanOrEqual(4);

    // The first request wrote the prefix; the second read at least the tools and system of it.
    const prefixTokens = Math.floor((JSON.stringify(a.tools).length + JSON.stringify(a.system).length) / 4);
    expect(one!.usage!.cacheRead).toBe(0);
    expect(one!.usage!.cacheWrite).toBeGreaterThan(prefixTokens * 0.9);
    expect(two!.usage!.cacheRead).toBeGreaterThanOrEqual(prefixTokens * 0.9); // the estimate counts the cache_control keys the cache strips
    s.sim.assertClean();
  }, 30_000);
});
