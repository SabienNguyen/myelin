// Live tier: the shapes of E1, E2 and E3 against the real Anthropic API. Run with
//   ANTHROPIC_API_KEY=... npm run eval:live
// and skipped cleanly when no key is set. The model's behaviour is not scripted here, so the
// assertions are the ones that must hold whatever it chooses to do: no provider refusal, the turn
// ends in prose, signatures are kept, and a graded block reaches Engram.
//
// Models come from EVAL_LIVE_MODELS (comma separated; default claude-sonnet-5 and
// claude-sonnet-5-6, one that accepts a forced tool_choice and one that refuses it). The tutor
// runs at effort `low` to keep thinking short; max_tokens is the app's own, since the app sets it.
// A run is a dozen calls, each carrying the tutor system prompt (about 11k input tokens).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, toolParts, type World } from '../harness.js';

const key = process.env.ANTHROPIC_API_KEY;
const models = (process.env.EVAL_LIVE_MODELS ?? 'claude-sonnet-5,claude-sonnet-5-6')
  .split(',').map((m) => m.trim()).filter(Boolean);

let world: World;
beforeAll(async () => { if (key) world = await createWorld(); }, 60_000);
afterAll(async () => { await world?.close(); });

const reasoningOf = (thread: { parts: any[] }[]) =>
  thread.flatMap((m) => m.parts).filter((p) => p.type === 'reasoning');

describe.skipIf(!key).each(models)('live %s', (model) => {
  const start = async () => {
    const s = await world.live({ tutor: model, grader: model, compile: model, card_gen: model, quiz_gen: model }).start();
    s.cfg.models.tutor.effort = 'low';
    return s;
  };

  it('E1: two turns of chat replay a thread the provider signed', async () => {
    const s = await start();
    const one = await s.send('In one short sentence, what is arithmetic?');
    expect(one.finishReason).not.toBe('error');
    const two = await s.send('And in one short sentence, what is subtraction?');
    expect(two.finishReason, two.text).not.toBe('error');
    expect(two.text.trim()).not.toBe('');
    for (const r of reasoningOf(two.thread)) {
      expect(Boolean(r.providerMetadata?.signature || r.providerMetadata?.redactedData)).toBe(true);
    }
  });

  it('E2: a research request with a client tool in the same turn finishes', async () => {
    const s = await start();
    const turn = await s.send(
      'Search the web once for a fact about integer addition, then call read_page on the vault page "arith", '
      + 'then answer in one short sentence.',
    );
    console.error(`[live ${model}] E2 tools this turn: ${turn.tools.join(', ') || 'none'}`);
    expect(turn.finishReason, turn.text).not.toBe('error');
    expect(turn.text.trim()).not.toBe('');
  });

  it('E3: a graded quick_check is recorded in Engram', async () => {
    const s = await start();
    const staged = await s.send(
      'Quiz me on the arithmetic page: stage exactly one multiple-choice quick_check with the answer in `expected`.',
      { mode: 'learn' },
    );
    expect(staged.finishReason, staged.text).not.toBe('error');
    const block = toolParts(staged.thread, 'quick_check')[0];
    expect(block, 'the tutor did not stage a quick_check').toBeDefined();
    const answer = block.input.expected ?? block.input.choices?.[0] ?? '4';
    const graded = await s.answer(block.toolCallId, { answer }, { mode: 'learn' });
    expect(graded.finishReason, graded.text).not.toBe('error');
    expect(toolParts(graded.thread, 'record_evidence').length).toBeGreaterThan(0);
    expect(Object.keys(s.student())).not.toHaveLength(0);
  });
});
