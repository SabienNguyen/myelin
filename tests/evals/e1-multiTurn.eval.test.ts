// E1: plain multi-turn chat with thinking. Each turn re-sends the persisted thread, so turns two
// and three exercise history replay: stored reasoning parts become thinking blocks again (or are
// dropped, which the API allows for earlier turns) and the whole request must stay legal.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking } from './anthropicSim.js';
import { assistantText, createWorld, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

describe('E1 — multi-turn chat with thinking', () => {
  it('answers three turns through history replay and persists every reply with its signature', async () => {
    const s = await world.scenario().start();
    s.sim.script(
      reply([thinking('Plan: define arithmetic first.'), text('Arithmetic is the study of numbers and the operations on them.')], { label: 'turn 1' }),
      reply([thinking('They want an example.'), text('For example, 7 + 5 = 12.')], { label: 'turn 2' }),
      reply([thinking('Wrap up with the inverse.'), text('Subtraction undoes addition.')], { label: 'turn 3' }),
    );

    const first = await s.send('Explain what arithmetic is.');
    const second = await s.send('Can I see an example?');
    const third = await s.send('And what undoes addition?');

    for (const t of [first, second, third]) {
      expect(t.status).toBe(200);
      expect(t.finishReason).not.toBe('error');
    }
    expect(first.text).toContain('study of numbers');
    expect(second.text).toContain('7 + 5 = 12');
    expect(third.text).toContain('Subtraction undoes addition');

    // Persisted: three user messages and three replies, each reply keeping its reasoning and the
    // provider's signature (what a later in-flight turn would have to echo).
    const thread = third.thread;
    expect(thread.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    for (const m of thread.filter((x) => x.role === 'assistant')) {
      const reasoning = m.parts.find((p) => p.type === 'reasoning');
      expect(reasoning?.providerMetadata?.signature).toMatch(/^sig\./);
    }
    expect(assistantText(thread)).toBe('Subtraction undoes addition.');

    // History replay reached the wire: the third request carries both earlier exchanges.
    const wire = JSON.stringify(s.sim.served[2]!.body.messages);
    expect(wire).toContain('study of numbers');
    expect(wire).toContain('7 + 5 = 12');
    expect(s.sim.served).toHaveLength(3);
    s.sim.assertClean();
  }, 30_000);
});
