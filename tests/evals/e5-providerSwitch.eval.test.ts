// E5: provider switch mid-thread. A turn from an OpenAI-compatible model stores its reasoning with
// no signature; when the learner then switches the tutor to Claude, the thread carries thinking
// the Anthropic API never issued, and sending it back is the 400 "thinking.signature: Field
// required". Both ways the switch can bite are covered: a fresh message on the old thread, and a
// block the old provider staged being answered after the switch.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking } from './anthropicSim.js';
import { createWorld, toolParts, type World } from './harness.js';
import { OpenAiStub } from './openaiStub.js';

let world: World;
let stub: OpenAiStub;
beforeAll(async () => {
  world = await createWorld();
  stub = await OpenAiStub.start();
}, 60_000);
afterAll(async () => { await stub.close(); await world.close(); });

describe('E5 — provider switch mid-thread', () => {
  it('a Claude turn after an openai-compat turn with unsigned reasoning is accepted', async () => {
    const s = await world.scenario({ models: { tutor: 'ollama:qwen3:8b' } }).start();
    process.env.OLLAMA_BASE_URL = stub.url; // restored by the scenario's close
    stub.script({ reasoning: 'Local model thinking, no signature exists for this.', text: 'Arithmetic is the study of numbers.' });
    const local = await s.send('Explain what arithmetic is.');
    expect(local.finishReason).not.toBe('error');
    const stored = local.thread.at(-1)!.parts.find((p) => p.type === 'reasoning');
    expect(stored?.text).toContain('Local model thinking');
    expect(stored?.providerMetadata?.signature).toBeUndefined();

    s.cfg.models.tutor.model = 'claude-sonnet-5'; // the learner switches the tutor in the model dialog
    s.sim.script(reply([thinking('Continue from the earlier answer.'), text('Now an example: 7 + 5 = 12.')], { label: 'claude' }));
    const claude = await s.send('Give me an example.');

    expect(claude.finishReason).not.toBe('error');
    expect(claude.text).toContain('7 + 5 = 12');
    expect(JSON.stringify(s.sim.served[0]!.body.messages)).toContain('study of numbers'); // history crossed over
    expect(JSON.stringify(s.sim.served[0]!.body)).not.toContain('Local model thinking');
    s.sim.assertClean();
  }, 30_000);

  it('a block the old provider staged can be answered on Claude', async () => {
    const s = await world.scenario({ models: { tutor: 'ollama:qwen3:8b' } }).start();
    process.env.OLLAMA_BASE_URL = stub.url;
    stub.script({
      reasoning: 'Stage a check.', text: 'A quick check:',
      toolCalls: [{ name: 'open_source', input: { title: 'Arithmetic notes' } }],
    });
    const local = await s.send('Teach me arithmetic.');
    expect(local.finishReason).not.toBe('error');
    const block = toolParts(local.thread, 'open_source')[0];
    expect(block.state).toBe('input-available');

    s.cfg.models.tutor.model = 'claude-sonnet-5';
    s.sim.script(reply([thinking('Carry on.'), text('The notes are open.')], { label: 'claude' }));
    const resumed = await s.answer(block.toolCallId, { opened: 'Arithmetic notes' });

    expect(resumed.finishReason).not.toBe('error');
    expect(resumed.text).toContain('notes are open');
    s.sim.assertClean();
  }, 30_000);
});
