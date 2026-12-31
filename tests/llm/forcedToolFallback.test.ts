import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  generateStructured, LlmHttpError, type ChatModel, type ChatRequest, type StreamEvent,
} from '../../src/server/llm/index.js';
import { resetForcedToolFallback, withForcedToolFallback } from '../../src/server/llm/forcedToolFallback.js';

// The Claude 5.5 and 5.6 families answer a forced tool_choice with this exact 400 (checked against
// the live API with claude-sonnet-5-5, sonnet-5-6, opus-5-5, opus-5-6); sonnet-5 and haiku-5-5 accept it.
const REFUSAL = 'tool_choice: type "tool" and "any" are not supported for this model.';
const USAGE = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const call = { type: 'tool-call' as const, toolCallId: 'tu_1', toolName: 'report', input: { correct: true } };

/** A model that behaves like the API: refuses a forced tool when `refuses`, records every request. */
function fakeModel(refuses: boolean) {
  const sent: ChatRequest[] = [];
  const check = (req: ChatRequest) => {
    sent.push(req);
    if (refuses && typeof req.toolChoice === 'object') throw new LlmHttpError('anthropic', 400, REFUSAL);
  };
  const model: ChatModel = {
    async generate(req) { check(req); return { text: '', toolCalls: [call], usage: USAGE, finishReason: 'tool-calls' }; },
    async *stream(req): AsyncIterable<StreamEvent> {
      check(req);
      yield { type: 'tool-call', toolCallId: 'tu_1', toolName: 'report', input: { correct: true } };
      yield { type: 'finish', reason: 'tool-calls', usage: USAGE };
    },
  };
  return { model, sent };
}
const USER_Q = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'q' }] }];
const tools = [{ name: 'report', description: 'd', inputSchema: { type: 'object' } }];

beforeEach(() => { resetForcedToolFallback(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

describe('withForcedToolFallback', () => {
  it('retries once as tool_choice auto with an instruction naming the tool, keeping the system prompt', async () => {
    const { model, sent } = fakeModel(true);
    const r = await withForcedToolFallback(model, 'claude-sonnet-5-6')
      .generate({ system: 'sys', messages: USER_Q, tools, toolChoice: { name: 'report' } });
    expect(r.toolCalls).toEqual([call]);
    expect(sent.map((q) => q.toolChoice)).toEqual([{ name: 'report' }, 'auto']);
    expect(sent[1].system).toContain('sys');
    expect(sent[1].system).toContain('`report`');
  });

  it('remembers the refusal per model: the next call skips the forced attempt, other models are unaffected', async () => {
    const refusing = fakeModel(true);
    await withForcedToolFallback(refusing.model, 'claude-opus-5-5').generate({ messages: USER_Q, tools, toolChoice: { name: 'report' } });
    const again = fakeModel(true);
    await withForcedToolFallback(again.model, 'claude-opus-5-5').generate({ messages: USER_Q, tools, toolChoice: { name: 'report' } });
    expect(again.sent.map((q) => q.toolChoice)).toEqual(['auto']);
    const other = fakeModel(false);
    await withForcedToolFallback(other.model, 'claude-sonnet-5').generate({ messages: USER_Q, tools, toolChoice: { name: 'report' } });
    expect(other.sent.map((q) => q.toolChoice)).toEqual([{ name: 'report' }]);
  });

  it('does the same on the streaming path', async () => {
    const { model, sent } = fakeModel(true);
    const events: StreamEvent[] = [];
    for await (const ev of withForcedToolFallback(model, 'claude-fable-5-2').stream({ messages: USER_Q, tools, toolChoice: { name: 'report' } })) events.push(ev);
    expect(events.find((e) => e.type === 'tool-call')).toMatchObject({ toolName: 'report', input: { correct: true } });
    expect(sent.map((q) => q.toolChoice)).toEqual([{ name: 'report' }, 'auto']);
  });

  it('leaves other failures alone: unrelated 400s, 5xx and requests that force nothing', async () => {
    const bad: ChatModel = { generate: async () => { throw new LlmHttpError('anthropic', 400, 'max_tokens: must be greater than 0'); }, stream: async function* () { /* unused */ } };
    await expect(withForcedToolFallback(bad, 'claude-sonnet-5-5').generate({ messages: USER_Q, tools, toolChoice: { name: 'report' } }))
      .rejects.toThrow(/max_tokens/);
    const plain = fakeModel(true);
    // No forced tool, so the refusal rule has nothing to say: the request goes through as sent.
    await withForcedToolFallback(plain.model, 'claude-sonnet-5-5').generate({ messages: USER_Q, tools, toolChoice: 'auto' });
    expect(plain.sent).toHaveLength(1);
  });

  it('generateStructured (grader, card_gen, compile) works end to end on a refusing model', async () => {
    const { model } = fakeModel(true);
    const { object } = await generateStructured({
      model: withForcedToolFallback(model, 'claude-sonnet-5-5'), prompt: 'is 2+2=4?',
      schema: z.object({ correct: z.boolean() }), schemaName: 'report',
    });
    expect(object).toEqual({ correct: true });
  });
});
