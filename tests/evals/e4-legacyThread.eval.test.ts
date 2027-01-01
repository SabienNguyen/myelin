// E4: threads stored by earlier versions of the app must replay cleanly. Three shapes that still
// sit in real vaults, each of which once cost the owner a turn:
//   - reasoning signatures nested per provider (`providerMetadata.anthropic.signature`), which a
//     flat-only reader dropped, so the API answered "thinking.signature: Field required" (bug a);
//   - Engram calls stored as `dynamic-tool` parts, which a reader that knew only `tool-<name>`
//     dropped, reshaping the turn so the API answered "cannot be modified" (bug b);
//   - failed turns that are only their closing error note, which read as the tutor's own words.
// The legacy thread is made by running real turns against the simulator and rewriting what they
// persisted into the old storage shape, so the signatures and ids in it are ones the provider issued.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reply, text, thinking, toolUse } from './anthropicSim.js';
import { createWorld, toolParts, type Scenario, type World } from './harness.js';

let world: World;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });

const FAILED_NOTE = 'The tutor hit an error and this turn was lost: messages.3.content.0.thinking.signature: Field required';

/** What the ai@6 stack wrote: nested signatures, `dynamic-tool` for MCP calls. */
function toLegacy(messages: any[]): any[] {
  return messages.map((m) => ({
    ...m,
    parts: m.parts.map((p: any) => {
      if (p.type === 'reasoning' && p.providerMetadata?.signature) {
        return { ...p, providerMetadata: { anthropic: { signature: p.providerMetadata.signature } } };
      }
      if (p.type === 'tool-read_page') {
        const { type: _t, ...rest } = p;
        return { type: 'dynamic-tool', toolName: 'read_page', ...rest };
      }
      return p;
    }),
  }));
}

/** Stage a block after a read, in a real turn, and return the thread rewritten as a legacy one
 *  with an old failed turn in front of it. */
async function legacyThreadEndingOn(s: Scenario, blockName: string, block: ReturnType<typeof toolUse>) {
  s.sim.script(
    reply([thinking('Read the page before teaching.'), toolUse('read_page', { slug: 'arith' })], { label: 'read' }),
    reply([thinking('Now stage the block.'), text('Here is the page open for you.'), block], { label: 'stage' }),
  );
  const staged = await s.send('Teach me arithmetic.');
  expect(staged.finishReason).not.toBe('error');
  const failedTurn = [
    s.userMessage('What is a ring?'),
    { id: 'failed-1', role: 'assistant', metadata: { failed: true }, parts: [{ type: 'text', text: FAILED_NOTE }] },
  ];
  s.seedThread(s.threadId, [...failedTurn, ...toLegacy(staged.thread)]);
  return toolParts(s.thread(s.threadId), blockName)[0];
}

describe('E4 — legacy threads replay cleanly', () => {
  it('resumes an in-flight turn stored with nested signatures and dynamic-tool calls (bugs a and b)', async () => {
    const s = await world.scenario().start();
    const block = await legacyThreadEndingOn(s, 'open_source', toolUse('open_source', { title: 'Arithmetic notes' }));
    // The shape is old: no flat signature anywhere, the Engram call is not a tool-<name> part.
    const stored = JSON.stringify(s.thread(s.threadId));
    expect(stored).toContain('"dynamic-tool"');
    expect(stored).not.toMatch(/"providerMetadata":\{"signature"/);

    s.sim.script(reply([thinking('They have it open.'), text('The notes are open beside the chat.')], { label: 'resume' }));
    const resumed = await s.answer(block.toolCallId, { opened: 'Arithmetic notes' });

    expect(resumed.finishReason).not.toBe('error');
    expect(resumed.text).toContain('notes are open');
    expect(s.sim.rejections).toEqual([]);
    // The wire carried the model's own read as a real tool call, between its two thinking blocks.
    const wire = s.sim.served.at(-1)!.body.messages as any[];
    const types = wire.flatMap((m) => m.content.map((b: any) => b.type));
    expect(types.filter((t: string) => t === 'thinking')).toHaveLength(2);
    expect(wire.flatMap((m) => m.content).some((b: any) => b.type === 'tool_use' && b.name === 'read_page')).toBe(true);
    s.sim.assertClean();
  }, 30_000);

  it('does not replay a failed turn\'s error note as the tutor\'s own words', async () => {
    const s = await world.scenario().start();
    const block = await legacyThreadEndingOn(s, 'open_source', toolUse('open_source', { title: 'Arithmetic notes' }));
    s.sim.script(reply([text('Understood.')], { label: 'next' }));
    await s.answer(block.toolCallId, { opened: 'Arithmetic notes' });
    const wire = JSON.stringify(s.sim.served.at(-1)!.body.messages);
    expect(wire).not.toContain('The tutor hit an error');
    expect(wire).toContain('What is a ring?'); // the learner's own question stays
    s.sim.assertClean();
  }, 30_000);

  it('a reasoning part that lost its signature does not 400 the resubmit (bug a)', async () => {
    const s = await world.scenario().start();
    s.seedThread(s.threadId, [
      s.userMessage('Teach me arithmetic.'),
      {
        id: 'unsigned-1', role: 'assistant', parts: [
          { type: 'step-start' },
          { type: 'reasoning', text: 'Reasoning stored with no signature at all.', state: 'done' },
          { type: 'text', text: 'Here is the page.', state: 'done' },
          { type: 'tool-open_source', toolCallId: 'toolu_legacy_1', state: 'input-available', input: { title: 'Arithmetic notes' } },
        ],
      },
    ]);
    s.sim.script(reply([thinking('Carry on.'), text('Glad it is open.')], { label: 'resume' }));
    const resumed = await s.answer('toolu_legacy_1', { opened: 'Arithmetic notes' });
    expect(resumed.finishReason).not.toBe('error');
    expect(resumed.text).toContain('Glad it is open');
    s.sim.assertClean();
  }, 30_000);
});
