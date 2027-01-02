import { describe, it, expect } from 'vitest';
import { runLoop, zeroUsage, type ChatModel, type ChatRequest, type LoopEvent, type StreamEvent, type Usage } from '../../src/server/llm/index.js';

// A scripted ChatModel: each stream() call plays the next turn's events and snapshots the
// request, so tests can assert both the transcript the loop built and what the model was shown.
function scriptedModel(turns: StreamEvent[][]): { model: ChatModel; requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  let turn = 0;
  const model: ChatModel = {
    generate() { throw new Error('loop tests never call generate'); },
    async *stream(req) {
      requests.push(structuredClone(req));
      yield* turns[Math.min(turn++, turns.length - 1)];
    },
  };
  return { model, requests };
}

const finish = (reason: 'stop' | 'tool-calls', usage: Partial<Usage> = {}): StreamEvent =>
  ({ type: 'finish', reason, usage: { ...zeroUsage(), ...usage } });

const call = (id: string, name: string, input: unknown): StreamEvent =>
  ({ type: 'tool-call', toolCallId: id, toolName: name, input });

const START = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] }];

// A promise the TEST settles, so the parallel-execution tests can hold tool executes open and
// choose settlement order from outside.
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('runLoop', () => {
  it('executes a tool, feeds the result back, and ends on a step with no calls', async () => {
    const executed: unknown[] = [];
    const { model, requests } = scriptedModel([
      [
        { type: 'text-start', id: '0' },
        { type: 'text-delta', id: '0', text: 'Checking' },
        { type: 'text-end', id: '0' },
        call('t1', 'lookup', { q: 'x' }),
        finish('tool-calls', { inputTokens: 10, outputTokens: 5 }),
      ],
      [
        { type: 'text-delta', id: '0', text: 'Answer' },
        finish('stop', { inputTokens: 20, outputTokens: 7, cacheReadTokens: 3 }),
      ],
    ]);
    const out = await runLoop({
      model,
      system: 'sys',
      messages: START,
      tools: [{
        name: 'lookup', description: 'd', inputSchema: { type: 'object' },
        execute: async (input) => { executed.push(input); return { found: true }; },
      }],
      maxSteps: 5,
      cache: true,
    });

    expect(out.stopReason).toBe('end');
    expect(executed).toEqual([{ q: 'x' }]);
    expect(out.steps).toEqual([
      { text: 'Checking', toolCalls: [{ type: 'tool-call', toolCallId: 't1', toolName: 'lookup', input: { q: 'x' } }] },
      { text: 'Answer', toolCalls: [] },
    ]);
    expect(out.usage).toEqual({ inputTokens: 30, outputTokens: 12, cacheReadTokens: 3, cacheWriteTokens: 0 });
    expect(out.messages).toEqual([
      ...START,
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking' },
          { type: 'tool-call', toolCallId: 't1', toolName: 'lookup', input: { q: 'x' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool-result', toolCallId: 't1', toolName: 'lookup', output: { found: true } }],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
    ]);
    // The model was shown plain declarations (no execute) and, on step 2, the tool result.
    expect(requests[0].tools).toEqual([{ name: 'lookup', description: 'd', inputSchema: { type: 'object' } }]);
    expect(requests[0].system).toBe('sys');
    expect(requests[0].cache).toBe(true);
    expect(requests[1].messages).toHaveLength(3);
    expect(requests[1].messages[2].content[0]).toMatchObject({ type: 'tool-result', toolCallId: 't1' });
  });

  it('echoes the step\'s thinking (with signature) ahead of the tool call in the next request', async () => {
    // This is the tool-loop 400 fix: with thinking active, the Anthropic wire rejects the next
    // request unless the thinking block that preceded the tool_use is echoed back in position.
    const { model, requests } = scriptedModel([
      [
        { type: 'thinking-start', id: '0' },
        { type: 'thinking-delta', id: '0', text: 'Look it up.' },
        { type: 'thinking-end', id: '0', text: 'Look it up.', signature: 'sig_1' },
        { type: 'text-delta', id: '1', text: 'Checking' },
        call('t1', 'lookup', { q: 'x' }),
        finish('tool-calls'),
      ],
      [
        { type: 'thinking-start', id: '0' },
        { type: 'thinking-end', id: '0', text: '', redacted: { data: 'opaque==' } },
        { type: 'text-delta', id: '1', text: 'Answer' },
        finish('stop'),
      ],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => ({ found: true }) }],
      maxSteps: 5,
    });
    expect(out.stopReason).toBe('end');
    // The second request saw the first step's assistant turn thinking-first.
    expect(requests[1].messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'Look it up.', signature: 'sig_1' },
        { type: 'text', text: 'Checking' },
        { type: 'tool-call', toolCallId: 't1', toolName: 'lookup', input: { q: 'x' } },
      ],
    });
    // A redacted block round-trips onto the transcript the same way.
    expect(out.messages.at(-1)).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', text: '', redacted: { data: 'opaque==' } },
        { type: 'text', text: 'Answer' },
      ],
    });
  });

  it('halts as external-tool on a declared tool with no execute, running nothing', async () => {
    let ran = false;
    const { model, requests } = scriptedModel([
      [call('b1', 'show_block', { kind: 'quiz' }), finish('tool-calls')],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [
        { name: 'show_block', description: 'block tool', inputSchema: {} },
        { name: 'lookup', description: 'd', inputSchema: {}, execute: async () => { ran = true; return null; } },
      ],
      maxSteps: 5,
    });
    expect(out.stopReason).toBe('external-tool');
    expect(ran).toBe(false);
    expect(requests).toHaveLength(1);
    // The transcript ends on the assistant's call — no tool-result was appended; the resubmit
    // supplies it.
    expect(out.messages.at(-1)).toEqual({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: 'b1', toolName: 'show_block', input: { kind: 'quiz' } }],
    });
  });

  // A step of [read_page, quick_check]: halting before the read ran left its tool_use open in the
  // in-flight turn, and the learner's answer (a result for the block only) was refused by the API.
  it('runs the executable siblings of a block before halting, so the paused step is complete but for the block', async () => {
    const ran: unknown[] = [];
    const { model, requests } = scriptedModel([
      [call('r1', 'lookup', { q: 'page' }), call('b1', 'show_block', { kind: 'quiz' }), call('r2', 'lookup', { q: 'other' }),
        finish('tool-calls')],
    ]);
    const events: LoopEvent[] = [];
    const out = await runLoop({
      model,
      messages: START,
      tools: [
        { name: 'show_block', description: 'block tool', inputSchema: {} },
        { name: 'lookup', description: 'd', inputSchema: {}, execute: async (i) => { ran.push(i); return { ok: true }; } },
      ],
      maxSteps: 5,
      onEvent: (e) => events.push(e),
    });
    expect(out.stopReason).toBe('external-tool');
    expect(ran).toEqual([{ q: 'page' }, { q: 'other' }]);
    expect(requests).toHaveLength(1); // halted: the model is not asked again
    // Both reads settled to the client before the halt; the block did not.
    const settled = events.filter((e) => e.type === 'tool-result').map((e: any) => e.toolCallId);
    expect(settled).toEqual(['r1', 'r2']);
    // The transcript ends on the results of the executable calls: everything but the block is answered.
    const last = out.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect((last.content as any[]).map((p) => p.toolCallId)).toEqual(['r1', 'r2']);
  });

  it('answers an unknown sibling with an error result before halting on the block', async () => {
    const { model } = scriptedModel([
      [call('u1', 'no_such_tool', {}), call('b1', 'show_block', { kind: 'quiz' }), finish('tool-calls')],
    ]);
    const out = await runLoop({
      model, messages: START,
      tools: [{ name: 'show_block', description: 'block tool', inputSchema: {} }],
      maxSteps: 5,
    });
    expect(out.stopReason).toBe('external-tool');
    const results = (out.messages.at(-1)!.content as any[]);
    expect(results.map((r) => [r.toolCallId, r.isError])).toEqual([['u1', true]]);
  });

  it('halts at maxSteps when the model keeps calling tools', async () => {
    const { model, requests } = scriptedModel([
      [call('t1', 'lookup', {}), finish('tool-calls', { inputTokens: 1 })],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => 'r' }],
      maxSteps: 2,
    });
    expect(out.stopReason).toBe('max-steps');
    expect(requests).toHaveLength(2);
    expect(out.steps).toHaveLength(2);
    expect(out.usage.inputTokens).toBe(2);
    // The final step's call still executed and its result is on the transcript.
    expect(out.messages.at(-1)).toMatchObject({ role: 'user' });
  });

  it('reports the running usage total via onUsage after every step', async () => {
    const { model } = scriptedModel([
      [call('t1', 'lookup', {}), finish('tool-calls', { inputTokens: 10, outputTokens: 5 })],
      [finish('stop', { inputTokens: 20, outputTokens: 7 })],
    ]);
    const reported: Usage[] = [];
    await runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => 'r' }],
      maxSteps: 5,
      onUsage: (u) => reported.push(u),
    });
    expect(reported).toEqual([
      { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 30, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ]);
  });

  // A caller (session.ts) records spend to the ledger even when the turn never reaches a normal
  // return — a model call rejecting mid-turn must not make the FIRST step's already-billed usage
  // vanish from the books.
  it('has reported the prior step\'s usage via onUsage before a later step throws', async () => {
    let calls = 0;
    const model: ChatModel = {
      generate() { throw new Error('loop tests never call generate'); },
      async *stream(_req: ChatRequest) {
        if (calls++ === 0) {
          yield call('t1', 'lookup', {});
          yield finish('tool-calls', { inputTokens: 10, outputTokens: 5 });
        } else {
          throw new Error('provider overloaded');
        }
      },
    };
    const reported: Usage[] = [];
    await expect(runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => 'r' }],
      maxSteps: 5,
      onUsage: (u) => reported.push(u),
    })).rejects.toThrow('provider overloaded');
    expect(reported).toEqual([{ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }]);
  });

  it('turns a throwing execute into an isError result and continues', async () => {
    const { model, requests } = scriptedModel([
      [call('t1', 'lookup', { q: 'x' }), finish('tool-calls')],
      [{ type: 'text-delta', id: '0', text: 'recovered' }, finish('stop')],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [{
        name: 'lookup', description: 'd', inputSchema: {},
        execute: async () => { throw new Error('backend down'); },
      }],
      maxSteps: 5,
    });
    expect(out.stopReason).toBe('end');
    expect(out.messages[2].content).toEqual([
      { type: 'tool-result', toolCallId: 't1', toolName: 'lookup', output: 'backend down', isError: true },
    ]);
    // The model saw the failure on the next step and could recover.
    expect(requests[1].messages[2].content[0]).toMatchObject({ isError: true });
    expect(out.steps[1].text).toBe('recovered');
  });

  it('answers a hallucinated tool name with an isError result instead of pausing the run', async () => {
    const { model } = scriptedModel([
      [call('t1', 'no_such_tool', {}), finish('tool-calls')],
      [finish('stop')],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => 'r' }],
      maxSteps: 5,
    });
    expect(out.stopReason).toBe('end');
    expect(out.messages[2].content[0]).toEqual({
      type: 'tool-result', toolCallId: 't1', toolName: 'no_such_tool',
      output: 'unknown tool: no_such_tool is not available on this turn. Available: lookup', isError: true,
    });
  });

  it('appends no assistant message for a no-text no-call step (empty content is invalid on the wire)', async () => {
    const { model } = scriptedModel([[finish('stop')]]);
    const out = await runLoop({ model, messages: START, tools: [], maxSteps: 5 });
    expect(out.stopReason).toBe('end');
    expect(out.messages).toEqual(START);
    expect(out.steps).toEqual([{ text: '', toolCalls: [] }]);
  });

  it('forwards stream events wrapped in step-start/step-finish, in order', async () => {
    const seen: string[] = [];
    const { model } = scriptedModel([
      [
        { type: 'text-start', id: '0' },
        { type: 'text-delta', id: '0', text: 'a' },
        { type: 'text-end', id: '0' },
        call('t1', 'lookup', {}),
        finish('tool-calls'),
      ],
      [{ type: 'text-delta', id: '0', text: 'b' }, finish('stop')],
    ]);
    await runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => 'r' }],
      maxSteps: 5,
      onEvent: (e: LoopEvent) => { seen.push(e.type); },
    });
    expect(seen).toEqual([
      'step-start', 'text-start', 'text-delta', 'text-end', 'tool-call', 'finish', 'step-finish',
      'tool-result',
      'step-start', 'text-delta', 'finish', 'step-finish',
    ]);
  });

  it('emits a tool-result event per executed tool, carrying the output and isError', async () => {
    const results: LoopEvent[] = [];
    const { model } = scriptedModel([
      [call('t1', 'lookup', {}), call('t2', 'broken', {}), finish('tool-calls')],
      [finish('stop')],
    ]);
    await runLoop({
      model,
      messages: START,
      tools: [
        { name: 'lookup', description: 'd', inputSchema: {}, execute: async () => ({ ok: 1 }) },
        { name: 'broken', description: 'd', inputSchema: {}, execute: async () => { throw new Error('nope'); } },
      ],
      maxSteps: 5,
      onEvent: (e) => { if (e.type === 'tool-result') results.push(e); },
    });
    expect(results).toEqual([
      { type: 'tool-result', toolCallId: 't1', toolName: 'lookup', output: { ok: 1 } },
      { type: 'tool-result', toolCallId: 't2', toolName: 'broken', output: 'nope', isError: true },
    ]);
  });

  it('runs consecutive parallel-safe calls concurrently and keeps results call-ordered', async () => {
    // Deferred executes: the test owns settlement. Sequential execution would deadlock here —
    // `b` only starts because the loop did NOT wait for `a` to settle — so bothStarted resolving
    // at all is the concurrency proof (a regression to strict sequencing times the test out).
    const d1 = deferred<unknown>(); const d2 = deferred<unknown>();
    const bothStarted = deferred<void>();
    const started: string[] = [];
    const { model } = scriptedModel([
      [call('t1', 'a', {}), call('t2', 'b', {}), finish('tool-calls')],
      [finish('stop')],
    ]);
    const loop = runLoop({
      model,
      messages: START,
      tools: [
        { name: 'a', description: 'd', inputSchema: {}, parallel: true, execute: () => { started.push('a'); return d1.promise; } },
        { name: 'b', description: 'd', inputSchema: {}, parallel: true, execute: () => { started.push('b'); bothStarted.resolve(); return d2.promise; } },
      ],
      maxSteps: 5,
    });
    await bothStarted.promise;
    expect(started).toEqual(['a', 'b']); // both in flight, neither resolved
    d2.resolve('B'); // the SECOND call settles first…
    await new Promise((r) => { setTimeout(r, 0); });
    d1.resolve('A');
    const out = await loop;
    expect(out.stopReason).toBe('end');
    // …and the results message still carries ORIGINAL call order.
    expect(out.messages[2].content).toEqual([
      { type: 'tool-result', toolCallId: 't1', toolName: 'a', output: 'A' },
      { type: 'tool-result', toolCallId: 't2', toolName: 'b', output: 'B' },
    ]);
  });

  it('fires tool-result events in settlement order while the transcript stays call-ordered', async () => {
    const d1 = deferred<unknown>(); const d2 = deferred<unknown>();
    const bothStarted = deferred<void>();
    const settled: string[] = [];
    const { model } = scriptedModel([
      [call('t1', 'a', {}), call('t2', 'b', {}), finish('tool-calls')],
      [finish('stop')],
    ]);
    const loop = runLoop({
      model,
      messages: START,
      tools: [
        { name: 'a', description: 'd', inputSchema: {}, parallel: true, execute: () => d1.promise },
        { name: 'b', description: 'd', inputSchema: {}, parallel: true, execute: () => { bothStarted.resolve(); return d2.promise; } },
      ],
      maxSteps: 5,
      onEvent: (e) => { if (e.type === 'tool-result') settled.push(e.toolCallId); },
    });
    await bothStarted.promise;
    d2.resolve('B');
    await new Promise((r) => { setTimeout(r, 0); });
    d1.resolve('A');
    const out = await loop;
    // The client saw outputs as they arrived (t2 first)…
    expect(settled).toEqual(['t2', 't1']);
    // …but the transcript message is deterministic, in call order.
    expect((out.messages[2].content as any[]).map((p) => p.toolCallId)).toEqual(['t1', 't2']);
  });

  it('keeps strict sequencing across partitions in a [parallel, sequential, parallel] step', async () => {
    // Maximal-run partitioning makes this [p][s][p]: each singleton run is awaited, so a write
    // between two reads still sees the first read finished and blocks the second.
    const order: string[] = [];
    const track = (name: string) => async () => {
      order.push(`${name}-start`);
      await new Promise((r) => { setTimeout(r, 0); });
      order.push(`${name}-end`);
      return name;
    };
    const { model } = scriptedModel([
      [call('t1', 'p', {}), call('t2', 's', {}), call('t3', 'p', {}), finish('tool-calls')],
      [finish('stop')],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [
        { name: 'p', description: 'd', inputSchema: {}, parallel: true, execute: track('p') },
        { name: 's', description: 'd', inputSchema: {}, execute: track('s') },
      ],
      maxSteps: 5,
    });
    expect(order).toEqual(['p-start', 'p-end', 's-start', 's-end', 'p-start', 'p-end']);
    expect((out.messages[2].content as any[]).map((p) => p.toolCallId)).toEqual(['t1', 't2', 't3']);
  });

  it('turns a throwing parallel call into an isError result in position, sibling unaffected', async () => {
    const { model } = scriptedModel([
      [call('t1', 'boom', {}), call('t2', 'ok', {}), finish('tool-calls')],
      [finish('stop')],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [
        { name: 'boom', description: 'd', inputSchema: {}, parallel: true, execute: async () => { throw new Error('nope'); } },
        { name: 'ok', description: 'd', inputSchema: {}, parallel: true, execute: async () => ({ fine: 1 }) },
      ],
      maxSteps: 5,
    });
    expect(out.stopReason).toBe('end');
    // A rejection must not cancel the run (or the sibling) the way a bare Promise.all would.
    expect(out.messages[2].content).toEqual([
      { type: 'tool-result', toolCallId: 't1', toolName: 'boom', output: 'nope', isError: true },
      { type: 'tool-result', toolCallId: 't2', toolName: 'ok', output: { fine: 1 } },
    ]);
  });

  it('keeps an unknown tool name position-faithful inside a would-be parallel run', async () => {
    // A hallucinated name has no LoopTool, so it counts as NOT parallel-safe: the run splits
    // around it and its error result lands exactly where the call sat.
    const { model } = scriptedModel([
      [call('t1', 'p', { n: 1 }), call('t2', 'ghost', {}), call('t3', 'p', { n: 2 }), finish('tool-calls')],
      [finish('stop')],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [{ name: 'p', description: 'd', inputSchema: {}, parallel: true, execute: async (input) => input }],
      maxSteps: 5,
    });
    expect(out.messages[2].content).toEqual([
      { type: 'tool-result', toolCallId: 't1', toolName: 'p', output: { n: 1 } },
      { type: 'tool-result', toolCallId: 't2', toolName: 'ghost', output: 'unknown tool: ghost is not available on this turn. Available: p', isError: true },
      { type: 'tool-result', toolCallId: 't3', toolName: 'p', output: { n: 2 } },
    ]);
  });

  it('passes server tools to the model verbatim without ever executing or halting on them', async () => {
    const { model, requests } = scriptedModel([[finish('stop')]]);
    const serverTool = { type: 'web_search_20260209', name: 'web_search', max_uses: 8 };
    const out = await runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => 'r' }],
      serverTools: [serverTool],
      maxSteps: 5,
    });
    expect(out.stopReason).toBe('end');
    expect(requests[0].tools).toEqual([
      { name: 'lookup', description: 'd', inputSchema: {} },
      serverTool,
    ]);
  });

  it('echoes an interleaved web-search step in arrival order, server blocks in place', async () => {
    // The owner's failing turn: one response ran thinking, two server web searches with thinking
    // between them, then a client tool. Regrouping it as all-thinking/text/calls and dropping the
    // server blocks made the next step 400 ("thinking blocks in the latest assistant message
    // cannot be modified"); the transcript must match the stream block for block.
    const results = [{ type: 'web_search_result', url: 'https://a.example', encrypted_content: 'enc1' }];
    const { model, requests } = scriptedModel([
      [
        { type: 'thinking-start', id: '0' },
        { type: 'thinking-end', id: '0', text: '', signature: 'sig_a' },
        { type: 'text-start', id: '1' },
        { type: 'text-delta', id: '1', text: 'Let me look.' },
        { type: 'text-end', id: '1' },
        { type: 'server-tool-call', toolCallId: 'srv_1', toolName: 'web_search', input: { query: 'spacing effect' } },
        { type: 'server-tool-result', toolCallId: 'srv_1', toolName: 'web_search', output: results },
        { type: 'thinking-start', id: '4' },
        { type: 'thinking-end', id: '4', text: '', signature: 'sig_b' },
        { type: 'server-tool-call', toolCallId: 'srv_2', toolName: 'web_search', input: { query: 'retrieval practice' } },
        { type: 'server-tool-result', toolCallId: 'srv_2', toolName: 'web_search', output: results },
        { type: 'thinking-start', id: '7' },
        { type: 'thinking-end', id: '7', text: '', signature: 'sig_c' },
        { type: 'text-start', id: '8' },
        { type: 'text-delta', id: '8', text: 'Reading one.' },
        { type: 'text-end', id: '8' },
        call('t1', 'lookup', { url: 'https://a.example' }),
        finish('tool-calls'),
      ],
      [finish('stop')],
    ]);
    await runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => 'page text' }],
      serverTools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 8 }],
      maxSteps: 5,
    });
    expect(requests[1].messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', text: '', signature: 'sig_a' },
        { type: 'text', text: 'Let me look.' },
        { type: 'server-tool-call', toolCallId: 'srv_1', toolName: 'web_search', input: { query: 'spacing effect' } },
        { type: 'server-tool-result', toolCallId: 'srv_1', toolName: 'web_search', output: results },
        { type: 'thinking', text: '', signature: 'sig_b' },
        { type: 'server-tool-call', toolCallId: 'srv_2', toolName: 'web_search', input: { query: 'retrieval practice' } },
        { type: 'server-tool-result', toolCallId: 'srv_2', toolName: 'web_search', output: results },
        { type: 'thinking', text: '', signature: 'sig_c' },
        { type: 'text', text: 'Reading one.' },
        { type: 'tool-call', toolCallId: 't1', toolName: 'lookup', input: { url: 'https://a.example' } },
      ],
    });
  });

  // A provider whose tool-call arguments do not parse (truncated at the output cap, or simply
  // malformed) used to throw inside the adapter's stream generator, before the call ever reached
  // this loop — so the whole turn died. These pin the recovery path instead.
  it('answers a malformed tool call with an error result instead of executing it', async () => {
    let ran = false;
    const { model } = scriptedModel([
      [
        { type: 'tool-call', toolCallId: 't1', toolName: 'lookup', input: {},
          inputError: 'Unexpected end of JSON input — received: {"q": "un' },
        finish('tool-calls'),
      ],
      [{ type: 'text-start', id: '0' }, { type: 'text-delta', id: '0', text: 'ok' },
        { type: 'text-end', id: '0' }, finish('stop')],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [{ name: 'lookup', description: 'd', inputSchema: {}, execute: async () => { ran = true; return null; } }],
      maxSteps: 5,
    });
    expect(ran).toBe(false);
    expect(out.stopReason).toBe('end');
    const result = out.messages.flatMap((m) => m.content as any[])
      .find((p) => p.type === 'tool-result');
    expect(result.isError).toBe(true);
    expect(result.output).toContain('malformed JSON');
    expect(result.output).toContain('Re-issue the call');
  });

  it('does not halt on a block tool when a sibling call in the step is malformed', async () => {
    const { model } = scriptedModel([
      [
        { type: 'tool-call', toolCallId: 't1', toolName: 'lookup', input: {},
          inputError: 'Unexpected token' },
        call('b1', 'show_block', { kind: 'quiz' }),
        finish('tool-calls'),
      ],
      [{ type: 'text-start', id: '0' }, { type: 'text-delta', id: '0', text: 'ok' },
        { type: 'text-end', id: '0' }, finish('stop')],
    ]);
    const out = await runLoop({
      model,
      messages: START,
      tools: [
        { name: 'show_block', description: 'block tool', inputSchema: {} },
        { name: 'lookup', description: 'd', inputSchema: {}, execute: async () => null },
      ],
      maxSteps: 5,
    });
    // Both calls are answered — the wire demands a result per call — and neither stages a block.
    expect(out.stopReason).toBe('end');
    const results = out.messages.flatMap((m) => m.content as any[])
      .filter((p) => p.type === 'tool-result');
    expect(results.map((r) => r.toolCallId)).toEqual(['t1', 'b1']);
    expect(results.every((r) => r.isError)).toBe(true);
    expect(results[1].output).toContain('was not staged');
  });
});
