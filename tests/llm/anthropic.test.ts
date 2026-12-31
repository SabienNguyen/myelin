import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { anthropicModel, LlmHttpError, type StreamEvent } from '../../src/server/llm/index.js';

// Same pattern as webtools.test.ts: a fake Anthropic endpoint capturing what actually leaves
// the process, since request shaping is exactly the part reading the adapter cannot verify.
let server: Server;
let base: string;
let captured: { url: string; headers: IncomingHttpHeaders; body: any }[] = [];
let respond: (res: ServerResponse) => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      captured.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(body) });
      respond(res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => { captured = []; });

const json = (status: number, obj: unknown) => (res: ServerResponse) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(obj));
};

// Writes the SSE payload in the exact network chunks given, with a pause between writes so each
// arrives as a separate read on the client side.
const sse = (chunks: string[]) => (res: ServerResponse) => {
  res.setHeader('content-type', 'text/event-stream');
  void (async () => {
    for (const c of chunks) {
      res.write(c);
      await new Promise((r) => setTimeout(r, 5));
    }
    res.end();
  })();
};

const okText = json(200, {
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

async function collect(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const ev of iter) events.push(ev);
  return events;
}

// Zero-delay retries: the taxonomy tests below assert errors that now surface only after the
// adapter's retry budget (retry.ts) is spent, and the real 2s/4s backoff would time tests out.
const model = () => anthropicModel({ modelId: 'claude-x', apiKey: 'k', baseUrl: base, retry: { delayMs: () => 0 } });
const USER_Q = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'q' }] }];

describe('anthropic request shaping', () => {
  it('sends the Messages API shape: headers, system array, tools, forced tool_choice', async () => {
    respond = okText;
    await model().generate({
      system: 'sys',
      messages: USER_Q,
      tools: [
        { name: 'lookup', description: 'd', inputSchema: { type: 'object' } },
        { type: 'web_search_20260209', name: 'web_search', max_uses: 8 },
      ],
      toolChoice: { name: 'lookup' },
    });
    const sent = captured[0];
    expect(sent.url).toBe('/v1/messages');
    expect(sent.headers['x-api-key']).toBe('k');
    expect(sent.headers['anthropic-version']).toBe('2023-06-01');
    expect(sent.headers['content-type']).toBe('application/json');
    expect(sent.body.model).toBe('claude-x');
    expect(sent.body.max_tokens).toBe(4096); // wire requires it; harness default when unset
    expect(sent.body.stream).toBe(false);
    expect(sent.body.system).toEqual([{ type: 'text', text: 'sys' }]);
    expect(sent.body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'q' }] }]);
    expect(sent.body.tools).toEqual([
      { name: 'lookup', description: 'd', input_schema: { type: 'object' } },
      // The server tool travels verbatim — this exact object is what webTools will hand over.
      { type: 'web_search_20260209', name: 'web_search', max_uses: 8 },
    ]);
    expect(sent.body.tool_choice).toEqual({ type: 'tool', name: 'lookup' });
  });

  it('resolves ANTHROPIC_API_KEY per request, so a key saved after construction takes effect', async () => {
    respond = okText;
    const m = anthropicModel({ modelId: 'claude-x', baseUrl: base });
    process.env.ANTHROPIC_API_KEY = 'late-key';
    try {
      await m.generate({ messages: USER_Q });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    expect(captured[0].headers['x-api-key']).toBe('late-key');
  });

  it('cache: true places the four breakpoints — tools tail, system, penultimate and last message tails', async () => {
    respond = okText;
    await model().generate({
      system: 'sys',
      cache: true,
      tools: [
        { name: 'first', description: 'd', inputSchema: { type: 'object' } },
        { name: 'last', description: 'd', inputSchema: { type: 'object' } },
      ],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'a' }] },
        // Penultimate breakpoint: the block-resubmit shape patches grading INTO the last
        // assistant message between requests, so the last-message entry misses — this one,
        // written by the previous request, still saves the whole prefix.
        { role: 'assistant', content: [{ type: 'text', text: 'b1' }, { type: 'text', text: 'b2' }] },
        { role: 'user', content: [{ type: 'text', text: 'c1' }, { type: 'text', text: 'c2' }] },
      ],
    });
    const body = captured[0].body;
    expect(body.system).toEqual([{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
    expect(body.tools[0].cache_control).toBeUndefined();
    expect(body.tools[1].cache_control).toEqual({ type: 'ephemeral' });
    const marked = body.messages
      .flatMap((m: any) => m.content)
      .filter((b: any) => b.cache_control)
      .map((b: any) => b.text);
    expect(marked).toEqual(['b2', 'c2']); // tail block of the penultimate and last messages only
  });

  it('a single-message history takes one history breakpoint, not a phantom penultimate', async () => {
    respond = okText;
    await model().generate({ system: 'sys', cache: true, messages: USER_Q });
    const marked = captured[0].body.messages.flatMap((m: any) => m.content).filter((b: any) => b.cache_control);
    expect(marked).toHaveLength(1);
  });

  it("cacheTtl: '1h' rides every breakpoint; absent means the bare 5m default object", async () => {
    respond = okText;
    await model().generate({
      system: 'sys', cache: true, cacheTtl: '1h',
      tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }],
      messages: USER_Q,
    });
    const body = captured[0].body;
    expect(body.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(body.tools[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    const marked = body.messages.flatMap((m: any) => m.content).filter((b: any) => b.cache_control);
    expect(marked[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    // ttl is opt-in: no cacheTtl → no ttl key anywhere (the wire's 5m default).
    respond = okText;
    await model().generate({ system: 'sys', cache: true, messages: USER_Q });
    expect(JSON.stringify(captured[1].body)).not.toContain('ttl');
  });

  it('places no cache_control anywhere without cache: true', async () => {
    respond = okText;
    await model().generate({
      system: 'sys',
      tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }],
      messages: USER_Q,
    });
    expect(JSON.stringify(captured[0].body)).not.toContain('cache_control');
  });

  it('serializes tool_use and tool_result history blocks, temperature, and auto tool_choice', async () => {
    respond = okText;
    await model().generate({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'q' }] },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tu_1', toolName: 'lookup', input: { topic: 'x' } }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'tu_1', toolName: 'lookup', output: { found: true }, isError: true }] },
      ],
      toolChoice: 'auto',
      temperature: 0.3,
      maxTokens: 100,
    });
    const body = captured[0].body;
    expect(body.messages[1].content).toEqual([{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: { topic: 'x' } }]);
    expect(body.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'tu_1', content: '{"found":true}', is_error: true },
    ]);
    expect(body.tool_choice).toEqual({ type: 'auto' });
    expect(body.temperature).toBe(0.3);
    expect(body.max_tokens).toBe(100);
  });

  it('serializes server tool parts as server_tool_use plus web_search_tool_result, verbatim and in place', async () => {
    respond = okText;
    const results = [{ type: 'web_search_result', url: 'https://a.example', encrypted_content: 'enc1' }];
    await model().generate({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'q' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', text: '', signature: 'sig_a' },
            { type: 'server-tool-call', toolCallId: 'srv_1', toolName: 'web_search', input: { query: 'x' } },
            { type: 'server-tool-result', toolCallId: 'srv_1', toolName: 'web_search', output: results },
            { type: 'thinking', text: '', signature: 'sig_b' },
            { type: 'tool-call', toolCallId: 'tu_1', toolName: 'lookup', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'tu_1', toolName: 'lookup', output: 'ok' }] },
      ],
    });
    expect(captured[0].body.messages[1].content).toEqual([
      { type: 'thinking', thinking: '', signature: 'sig_a' },
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'x' } },
      { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: results },
      { type: 'thinking', thinking: '', signature: 'sig_b' },
      { type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} },
    ]);
  });

  it('serializes thinking parts back in position — signature intact, redacted as its wire block', async () => {
    respond = okText;
    await model().generate({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'q' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'reasoning...', signature: 'sig_1' },
            { type: 'thinking', text: '', redacted: { data: 'opaque==' } },
            { type: 'tool-call', toolCallId: 'tu_1', toolName: 'lookup', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'tu_1', toolName: 'lookup', output: 'ok' }] },
      ],
    });
    // Thinking leads the assistant turn, exactly as it arrived: with thinking active the API
    // rejects a tool_use whose preceding thinking block is missing from the echo.
    expect(captured[0].body.messages[1].content).toEqual([
      { type: 'thinking', thinking: 'reasoning...', signature: 'sig_1' },
      { type: 'redacted_thinking', data: 'opaque==' },
      { type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} },
    ]);
  });

  it('echoes thinking only for the in-flight tool loop, and never a block it cannot sign', async () => {
    // Earlier turns' thinking is stripped by the API anyway, and a stale block there (older
    // storage shape, reshaped turn) fails the whole request ("cannot be modified"). Inside the
    // loop, an unsigned block (another provider's reasoning, a lost signature) is dropped too:
    // the API rejects it with "thinking.signature: Field required". A turn left empty is dropped.
    respond = okText;
    await model().generate({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'q' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'old turn', signature: 'sig_old' },
            { type: 'text', text: 'answer' },
          ],
        },
        { role: 'assistant', content: [{ type: 'thinking', text: 'only reasoning', signature: 'sig_x' }] },
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'unsigned reasoning' },
            { type: 'thinking', text: 'signed', signature: 'sig_1' },
            { type: 'tool-call', toolCallId: 'tu_1', toolName: 'lookup', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'tu_1', toolName: 'lookup', output: 'ok' }] },
      ],
    });
    const sent = captured[0].body.messages;
    expect(sent.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(sent[1].content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(sent[3].content).toEqual([
      { type: 'thinking', thinking: 'signed', signature: 'sig_1' },
      { type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} },
    ]);
  });

  it('serializes file parts by mediaType: image block, document block, unknown type → named text block', async () => {
    respond = okText;
    await model().generate({
      messages: [{
        role: 'user',
        content: [
          { type: 'file', mediaType: 'image/png', data: 'aW1n', filename: 'shot.png' },
          { type: 'file', mediaType: 'application/pdf', data: 'cGRm', filename: 'notes.pdf' },
          { type: 'file', mediaType: 'text/csv', data: 'Y3N2', filename: 'data.csv' },
          { type: 'text', text: 'what does this show?' },
        ],
      }],
    });
    expect(captured[0].body.messages[0].content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1n' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'cGRm' } },
      // Unknown mediaType degrades to a text block naming the file — never a mid-request throw.
      { type: 'text', text: '[attached file data.csv (type text/csv) — format not supported by this model]' },
      { type: 'text', text: 'what does this show?' },
    ]);
  });

  it('sends output_config.effort when effort is set — and never a thinking or budget_tokens field', async () => {
    respond = okText;
    await model().generate({ messages: USER_Q, effort: 'high' });
    expect(captured[0].body.output_config).toEqual({ effort: 'high' });
    // Adaptive thinking is the default the request must not disturb; budget_tokens is rejected
    // outright on current models.
    expect(captured[0].body.thinking).toBeUndefined();
    expect(JSON.stringify(captured[0].body)).not.toContain('budget_tokens');

    respond = okText;
    await model().generate({ messages: USER_Q });
    expect(captured[1].body.output_config).toBeUndefined();
  });
});

describe('anthropic generate', () => {
  it('maps content blocks, usage incl. cache fields, and tool_use stop_reason', async () => {
    respond = json(200, {
      content: [
        { type: 'text', text: 'Checking. ' },
        { type: 'tool_use', id: 'tu_1', name: 'lookup', input: { topic: 'x' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 },
    });
    const out = await model().generate({ messages: USER_Q });
    expect(out.text).toBe('Checking. ');
    expect(out.toolCalls).toEqual([
      { type: 'tool-call', toolCallId: 'tu_1', toolName: 'lookup', input: { topic: 'x' } },
    ]);
    expect(out.usage).toEqual({ inputTokens: 100, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 10 });
    expect(out.finishReason).toBe('tool-calls');
  });

  it('parses thinking blocks into result.thinking, never into text', async () => {
    respond = json(200, {
      content: [
        { type: 'thinking', thinking: 'quietly reasoning', signature: 'sig_1' },
        { type: 'redacted_thinking', data: 'opaque==' },
        { type: 'text', text: 'Answer.' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 2 },
    });
    const out = await model().generate({ messages: USER_Q });
    expect(out.text).toBe('Answer.');
    expect(out.thinking).toEqual([
      { type: 'thinking', text: 'quietly reasoning', signature: 'sig_1' },
      { type: 'thinking', text: '', redacted: { data: 'opaque==' } },
    ]);
    // Absent entirely when the model did not think — one-shot callers see no shape change.
    respond = okText;
    expect((await model().generate({ messages: USER_Q })).thinking).toBeUndefined();
  });

  it('maps max_tokens to length and an unknown stop_reason to other', async () => {
    respond = json(200, { content: [], stop_reason: 'max_tokens', usage: {} });
    expect((await model().generate({ messages: USER_Q })).finishReason).toBe('length');
    respond = json(200, { content: [], stop_reason: 'refusal', usage: {} });
    const out = await model().generate({ messages: USER_Q });
    expect(out.finishReason).toBe('other');
    expect(out.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
});

describe('anthropic streaming', () => {
  it('parses the full event sequence even when frames split mid-token across network chunks', async () => {
    const full = [
      frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me check.' } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"topic":' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"derivatives"}' } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 25 } }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('');
    // Cut INSIDE the second input_json_delta's data line — a frame boundary never seen by the
    // parser unless it buffers to \n\n.
    const cut = full.indexOf('derivatives') + 4;
    respond = sse([full.slice(0, cut), full.slice(cut)]);

    const events = await collect(model().stream({ messages: USER_Q }));
    expect(events).toEqual([
      { type: 'text-start', id: '0' },
      { type: 'text-delta', id: '0', text: 'Let me check.' },
      { type: 'text-end', id: '0' },
      { type: 'tool-input-start', toolCallId: 'tu_1', toolName: 'lookup' },
      { type: 'tool-input-delta', toolCallId: 'tu_1', delta: '{"topic":' },
      { type: 'tool-input-delta', toolCallId: 'tu_1', delta: '"derivatives"}' },
      { type: 'tool-call', toolCallId: 'tu_1', toolName: 'lookup', input: { topic: 'derivatives' } },
      {
        type: 'finish', reason: 'tool-calls',
        usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 10 },
      },
    ]);
    expect(captured[0].body.stream).toBe(true);
  });

  it('buffers server_tool_use into server-tool-call and surfaces web_search_tool_result', async () => {
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 5 } } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"llm"}' } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [{ url: 'https://a.example' }] } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')]);

    const events = await collect(model().stream({ messages: USER_Q }));
    // No tool-input-start/delta for a provider-executed tool: it is announced whole, with the
    // provider's raw block alongside so the in-flight turn can be echoed exactly.
    expect(events).toEqual([
      {
        type: 'server-tool-call', toolCallId: 'srv_1', toolName: 'web_search', input: { query: 'llm' },
        block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'llm' } },
      },
      {
        type: 'server-tool-result', toolCallId: 'srv_1', toolName: 'web_search', output: [{ url: 'https://a.example' }],
        block: { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [{ url: 'https://a.example' }] },
      },
      {
        type: 'finish', reason: 'stop',
        usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
  });

  it('keeps a programmatic web search exactly: raw server blocks, code_execution results, caller on tool_use', async () => {
    // The owner's failing turn: web_search_20260209 filters results by running code, so the code
    // execution calls web_search (with a `caller`, input whole on content_block_start), and the
    // code_execution_tool_result arrives after the search result. Every block must come back raw.
    const caller = { type: 'code_execution_20260120', tool_id: 'srv_ce' };
    const ws = { type: 'server_tool_use', id: 'srv_ws', name: 'web_search', input: { query: 'flow state' }, caller };
    const wsResult = { type: 'web_search_tool_result', tool_use_id: 'srv_ws', content: [{ type: 'web_search_result', url: 'https://a.example', encrypted_content: 'enc' }], caller };
    const ceResult = { type: 'code_execution_tool_result', tool_use_id: 'srv_ce', content: { type: 'code_execution_result', stdout: '3 hits', return_code: 0 } };
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: {} } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_ce', name: 'code_execution', input: {} } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"code":"r = await web_search()"}' } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('content_block_start', { type: 'content_block_start', index: 1, content_block: ws }),
      frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
      frame('content_block_start', { type: 'content_block_start', index: 2, content_block: wsResult }),
      frame('content_block_stop', { type: 'content_block_stop', index: 2 }),
      frame('content_block_start', { type: 'content_block_start', index: 3, content_block: ceResult }),
      frame('content_block_stop', { type: 'content_block_stop', index: 3 }),
      frame('content_block_start', { type: 'content_block_start', index: 4, content_block: { type: 'tool_use', id: 'tu_1', name: 'read_url', input: {}, caller: { type: 'direct' } } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '{"url":"https://a.example"}' } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 4 }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')]);
    const events = (await collect(model().stream({ messages: USER_Q })))
      .filter((e) => e.type !== 'finish' && e.type !== 'tool-input-start' && e.type !== 'tool-input-delta');
    expect(events).toEqual([
      {
        type: 'server-tool-call', toolCallId: 'srv_ce', toolName: 'code_execution', input: { code: 'r = await web_search()' },
        block: { type: 'server_tool_use', id: 'srv_ce', name: 'code_execution', input: { code: 'r = await web_search()' } },
      },
      { type: 'server-tool-call', toolCallId: 'srv_ws', toolName: 'web_search', input: { query: 'flow state' }, block: ws },
      { type: 'server-tool-result', toolCallId: 'srv_ws', toolName: 'web_search', output: wsResult.content, block: wsResult },
      { type: 'server-tool-result', toolCallId: 'srv_ce', toolName: 'code_execution', output: ceResult.content, block: ceResult },
      { type: 'tool-call', toolCallId: 'tu_1', toolName: 'read_url', input: { url: 'https://a.example' }, extra: { caller: { type: 'direct' } } },
    ]);
  });

  it('echoes raw server blocks for the in-flight turn and drops them, with thinking, from earlier turns', async () => {
    respond = okText;
    const block = { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'x' }, caller: { type: 'direct' } };
    const result = { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] };
    const turn = (sig: string) => [
      { type: 'thinking' as const, text: '', signature: sig },
      { type: 'server-tool-call' as const, toolCallId: 'srv_1', toolName: 'web_search', input: { query: 'x' }, block },
      { type: 'server-tool-result' as const, toolCallId: 'srv_1', toolName: 'web_search', output: [], block: result },
      { type: 'text' as const, text: 'Found it.' },
    ];
    await model().generate({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'q1' }] },
        { role: 'assistant', content: turn('sig_old') },
        { role: 'user', content: [{ type: 'text', text: 'q2' }] },
        { role: 'assistant', content: [...turn('sig_new'), { type: 'tool-call', toolCallId: 'tu_1', toolName: 'lookup', input: {}, extra: { caller: { type: 'direct' } } }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'tu_1', toolName: 'lookup', output: 'ok' }] },
      ],
    });
    const sent = captured[0].body.messages;
    expect(sent[1].content).toEqual([{ type: 'text', text: 'Found it.' }]);
    expect(sent[3].content).toEqual([
      { type: 'thinking', thinking: '', signature: 'sig_new' },
      block,
      result,
      { type: 'text', text: 'Found it.' },
      { caller: { type: 'direct' }, type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} },
    ]);
  });

  it('streams a thinking block: deltas out, signature silent, assembled block on thinking-end', async () => {
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 7 } } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'First, ' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'check.' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'abc' } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done.' } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')]);
    const events = await collect(model().stream({ messages: USER_Q }));
    expect(events).toEqual([
      { type: 'thinking-start', id: '0' },
      { type: 'thinking-delta', id: '0', text: 'First, ' },
      { type: 'thinking-delta', id: '0', text: 'check.' },
      // signature_delta fragments never surface as deltas; the end event carries the whole
      // assembled block so the loop echoes without re-accumulating.
      { type: 'thinking-end', id: '0', text: 'First, check.', signature: 'sig_abc' },
      { type: 'text-start', id: '1' },
      { type: 'text-delta', id: '1', text: 'Done.' },
      { type: 'text-end', id: '1' },
      {
        type: 'finish', reason: 'stop',
        usage: { inputTokens: 7, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
  });

  it('brackets a redacted_thinking block (whole on arrival) as start plus end with the payload', async () => {
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: {} } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'opaque==' } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')]);
    const events = await collect(model().stream({ messages: USER_Q }));
    expect(events.slice(0, 2)).toEqual([
      { type: 'thinking-start', id: '0' },
      { type: 'thinking-end', id: '0', text: '', redacted: { data: 'opaque==' } },
    ]);
  });

  it('treats a tool_use block with no input deltas as {} input', async () => {
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: {} } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'ping', input: {} } }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')]);
    const events = await collect(model().stream({ messages: USER_Q }));
    expect(events).toContainEqual({ type: 'tool-call', toolCallId: 'tu_1', toolName: 'ping', input: {} });
  });

  it('throws a retryable LlmHttpError on a mid-stream overloaded error event', async () => {
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: {} } }),
      frame('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
    ].join('')]);
    const err = await collect(model().stream({ messages: USER_Q })).then(
      () => { throw new Error('stream did not throw'); },
      (e: unknown) => e as LlmHttpError,
    );
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(err.status).toBe(529);
    expect(err.retryable).toBe(true);
    expect(err.message).toBe('Overloaded');
  });

  it('skips a non-JSON SSE frame (proxy keepalive or HTML error page) instead of killing the turn', async () => {
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 3 } } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
      // A keepalive/proxy comment or an HTML error body riding the SSE channel as one frame's
      // data — not valid JSON, and must not abort the whole stream.
      'event: ping\ndata: <html>502 Bad Gateway</html>\n\n',
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')]);
    const events = await collect(model().stream({ messages: USER_Q }));
    expect(events).toEqual([
      { type: 'text-start', id: '0' },
      { type: 'text-delta', id: '0', text: 'ok' },
      { type: 'text-end', id: '0' },
      {
        type: 'finish', reason: 'stop',
        usage: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
  });

  it('closes open blocks and finishes as other when the body ends without message_stop', async () => {
    // A proxy that terminates the response cleanly mid-turn: no error, just a missing terminator.
    // Without a flush this reads as a clean short answer, which is the silent failure.
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 9 } } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Half a ' } }),
      frame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'The answer is' } }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } }),
    ].join('')]);

    const events = await collect(model().stream({ messages: USER_Q }));
    expect(events).toEqual([
      { type: 'thinking-start', id: '0' },
      { type: 'thinking-delta', id: '0', text: 'Half a ' },
      { type: 'text-start', id: '1' },
      { type: 'text-delta', id: '1', text: 'The answer is' },
      // Flushed in wire order, so the loop assembles the partial turn instead of dropping it.
      { type: 'thinking-end', id: '0', text: 'Half a ' },
      { type: 'text-end', id: '1' },
      // 'other', not the 'stop' that message_delta claimed: the terminator never arrived, so a
      // truncated turn must never present as a completed one.
      {
        type: 'finish', reason: 'other',
        usage: { inputTokens: 9, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    ]);
  });

  it('flushes a tool call cut mid-arguments as an inputError rather than dropping it', async () => {
    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 4 } } }),
      frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_9', name: 'lookup', input: {} } }),
      frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"topic":"deriv' } }),
    ].join('')]);

    const events = await collect(model().stream({ messages: USER_Q }));
    const call = events.find((e) => e.type === 'tool-call');
    // The call survives the truncation so the loop can report a failed tool step; half-parsed
    // arguments must not be passed off as the model's input.
    expect(call).toMatchObject({ toolCallId: 'tu_9', toolName: 'lookup' });
    expect((call as { inputError?: string }).inputError).toBeTruthy();
    expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'other' });
  });
});

describe('anthropic abort listener lifecycle', () => {
  it('removes the per-attempt abort listener once the request is done, on both generate() and stream()', async () => {
    respond = okText;
    const ctrl = new AbortController();
    let added = 0;
    let removed = 0;
    const realAdd = ctrl.signal.addEventListener.bind(ctrl.signal);
    const realRemove = ctrl.signal.removeEventListener.bind(ctrl.signal);
    ctrl.signal.addEventListener = ((...args: Parameters<typeof realAdd>) => {
      added++;
      return realAdd(...args);
    }) as typeof realAdd;
    ctrl.signal.removeEventListener = ((...args: Parameters<typeof realRemove>) => {
      removed++;
      return realRemove(...args);
    }) as typeof realRemove;

    await model().generate({ messages: USER_Q, signal: ctrl.signal });
    expect(added).toBe(1);
    expect(removed).toBe(1);

    respond = sse([[
      frame('message_start', { type: 'message_start', message: { usage: {} } }),
      frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')]);
    await collect(model().stream({ messages: USER_Q, signal: ctrl.signal }));
    expect(added).toBe(2);
    expect(removed).toBe(2);
  });
});

describe('anthropic error taxonomy', () => {
  it('extracts the provider message and marks 429 retryable', async () => {
    respond = json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } });
    const err = await model().generate({ messages: USER_Q }).then(
      () => { throw new Error('did not throw'); },
      (e: unknown) => e as LlmHttpError,
    );
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(err.provider).toBe('anthropic');
    expect(err.status).toBe(429);
    expect(err.retryable).toBe(true);
    expect(err.message).toBe('rate limited');
  });

  it('marks 529 overloaded retryable, also on the stream path', async () => {
    respond = json(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    const err = await collect(model().stream({ messages: USER_Q })).then(
      () => { throw new Error('did not throw'); },
      (e: unknown) => e as LlmHttpError,
    );
    expect(err.status).toBe(529);
    expect(err.retryable).toBe(true);
  });

  it('keeps a status-line message for a non-JSON body and marks 400 non-retryable', async () => {
    respond = (res) => { res.statusCode = 400; res.end('bad gateway page'); };
    const err = await model().generate({ messages: USER_Q }).then(
      () => { throw new Error('did not throw'); },
      (e: unknown) => e as LlmHttpError,
    );
    expect(err.status).toBe(400);
    expect(err.retryable).toBe(false);
    expect(err.message).toBe('anthropic HTTP 400');
  });
});
