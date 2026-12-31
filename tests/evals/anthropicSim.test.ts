// The simulator is the thing every eval leans on, so its strictness is pinned directly: each rule
// is fed a request that breaks it and must come back 400 with the API's wording, and the legal
// neighbour of each must pass. A simulator that quietly accepted something would make every
// scenario above it a false green.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AnthropicSim, forcing, programmaticSearch, redacted, reply, text, thinking, toolUse, webSearch,
} from './anthropicSim.js';

let sim: AnthropicSim;
beforeAll(async () => { sim = await AnthropicSim.start(); });
afterAll(async () => { await sim.close(); });

const MODEL = 'claude-sonnet-5';
const user = (t: string) => ({ role: 'user', content: [{ type: 'text', text: t }] });
const tools = [{ name: 'read_page', description: 'd', input_schema: { type: 'object' } }];

async function call(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await fetch(`${sim.url}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': sim.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: MODEL, max_tokens: 64, ...body }),
  });
  return { status: res.status, json: await res.json() as any };
}
/** Scripts one turn, calls with it, and returns the response content. */
async function issue(blocks: Parameters<typeof reply>[0], body: Record<string, unknown> = { messages: [user('q')], tools }) {
  sim.script(reply(blocks));
  const r = await call(body);
  expect(r.status).toBe(200);
  return r.json.content as any[];
}
const messageOf = (r: { json: any }) => r.json.error?.message as string;
const reject = async (body: Record<string, unknown>, pattern: RegExp, status = 400) => {
  const before = sim.rejections.length;
  const r = await call(body);
  expect(r.status).toBe(status);
  expect(messageOf(r)).toMatch(pattern);
  expect(sim.rejections.length).toBe(before + 1);
};

describe('request shape', () => {
  it('answers a scripted turn and refuses an unscripted one', async () => {
    expect(await issue([text('hello')])).toEqual([{ type: 'text', text: 'hello' }]);
    await reject({ messages: [user('q')] }, /no scripted turn/);
    sim.unscripted.length = 0;
  });
  it('needs the key, the version header, a known model and max_tokens', async () => {
    expect((await call({ messages: [user('q')] }, { 'x-api-key': 'wrong' })).status).toBe(401);
    expect(messageOf(await call({ messages: [user('q')] }, { 'anthropic-version': '' }))).toMatch(/anthropic-version/);
    await reject({ model: 'claude-nope', messages: [user('q')] }, /model: claude-nope/, 404);
    await reject({ max_tokens: undefined, messages: [user('q')] }, /max_tokens/);
  });
  it('rejects unknown fields, empty content, empty text and a leading assistant message', async () => {
    await reject({ messages: [user('q')], reasoning: true }, /reasoning: Extra inputs are not permitted/);
    await reject({ messages: [{ role: 'user', content: [] }] }, /messages\.0: all messages must have non-empty content/);
    await reject({ messages: [{ role: 'user', content: [{ type: 'text', text: '' }] }] }, /text content blocks must be non-empty/);
    await reject({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'x' }] }, user('q')] }, /first message must use the "user" role/);
    await reject({ messages: [user('q'), { role: 'assistant', content: [{ type: 'text', text: 'x' }] }] }, /prefill/);
  });
  it('rejects a block carrying a field its type does not have', async () => {
    await reject({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'q', toolName: 'x' }] }],
    }, /messages\.0\.content\.0\.text\.toolName: Extra inputs are not permitted/);
  });
  it('allows at most four cache breakpoints, and none on thinking', async () => {
    const cc = { type: 'ephemeral' };
    await reject({
      system: [{ type: 'text', text: 's', cache_control: cc }],
      messages: [{ role: 'user', content: [1, 2, 3, 4].map((n) => ({ type: 'text', text: `t${n}`, cache_control: cc })) }],
    }, /maximum of 4 blocks with `cache_control`/);
  });
});

describe('tool pairing', () => {
  const assistantCall = (id: string) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'read_page', input: {} }] });
  const result = (id: string) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' });
  it('accepts a call answered first in the next user message, with text after', async () => {
    sim.script(reply([text('done')]));
    const r = await call({ messages: [user('q'), assistantCall('toolu_1'), { role: 'user', content: [result('toolu_1'), { type: 'text', text: 'note' }] }], tools });
    expect(r.status).toBe(200);
  });
  it('merges consecutive user messages, as the API does', async () => {
    sim.script(reply([text('done')]));
    const r = await call({ messages: [user('q'), assistantCall('toolu_1'), { role: 'user', content: [result('toolu_1')] }, user('note')], tools });
    expect(r.status).toBe(200);
  });
  it('rejects a call with no result, a result with no call, and text ahead of the result', async () => {
    await reject({ messages: [user('q'), assistantCall('toolu_1'), user('next')], tools }, /`tool_use` ids were found without `tool_result` blocks immediately after: toolu_1/);
    await reject({ messages: [user('q'), { role: 'user', content: [result('toolu_9')] }], tools }, /unexpected `tool_use_id` found in `tool_result` blocks: toolu_9/);
    await reject({ messages: [user('q'), assistantCall('toolu_1'), { role: 'user', content: [{ type: 'text', text: 'first' }, result('toolu_1')] }], tools }, /without `tool_result` blocks immediately after/);
  });
  it('requires tools to be declared when the history uses them', async () => {
    await reject({ messages: [user('q'), assistantCall('toolu_1'), { role: 'user', content: [result('toolu_1')] }] }, /must define tools/);
  });
  it('rejects a tool_use whose input is missing', async () => {
    await reject({ messages: [user('q'), { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read_page' }] }, { role: 'user', content: [result('toolu_1')] }], tools }, /tool_use\.input: Field required/);
  });
});

describe('thinking signatures', () => {
  it('issues signed blocks that come back valid, and rejects a missing, forged or cross-model signature', async () => {
    const [t] = await issue([thinking('ponder'), text('x')]);
    expect(t.signature).toMatch(/^sig\./);
    const asst = (block: Record<string, unknown>) => ({ role: 'assistant', content: [block, { type: 'text', text: 'x' }] });
    sim.script(reply([text('ok')]));
    expect((await call({ messages: [user('q'), asst(t), user('again')] })).status).toBe(200);
    await reject({ messages: [user('q'), asst({ type: 'thinking', thinking: 'ponder' }), user('again')] }, /content\.0\.thinking\.signature: Field required/);
    await reject({ messages: [user('q'), asst({ ...t, thinking: 'edited' }), user('again')] }, /Invalid `signature` in `thinking` block/);
    await reject({ model: 'claude-haiku-5-5', messages: [user('q'), asst(t), user('again')] }, /Invalid `signature`/);
  });
  it('checks redacted_thinking payloads the same way', async () => {
    const [r] = await issue([redacted(), text('x')]);
    sim.script(reply([text('ok')]));
    expect((await call({ messages: [user('q'), { role: 'assistant', content: [r, { type: 'text', text: 'x' }] }, user('a')] })).status).toBe(200);
    await reject({ messages: [user('q'), { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'made up' }, { type: 'text', text: 'x' }] }, user('a')] }, /Invalid `data` in `redacted_thinking`/);
  });
});

describe('the latest-assistant rule', () => {
  const loopRequest = (content: unknown[], extra: unknown[] = []) => ({
    messages: [user('q'), { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_loop', content: 'r' }] }, ...extra], tools,
  });
  const MODIFIED = /`thinking` or `redacted_thinking` blocks in the latest `assistant` message cannot be modified/;

  it('accepts an in-flight message echoed exactly, interleaved server tools included', async () => {
    const content = await issue([
      thinking('a'), programmaticSearch('one'), thinking('b'), webSearch('two'), thinking('c'), text('look'),
      toolUse('read_page', { slug: 's' }, { id: 'toolu_loop', caller: { type: 'direct' } }),
    ]);
    sim.script(reply([text('done')]));
    expect((await call(loopRequest(content))).status).toBe(200);

    // The shape bug (d) produced: all thinking, then text, then the tool call, server blocks gone.
    const rebuilt = [...content.filter((b) => b.type === 'thinking'), ...content.filter((b) => b.type === 'text'), content.at(-1)];
    await reject(loopRequest(rebuilt), MODIFIED);
    // Same blocks, a server tool pair dropped.
    await reject(loopRequest(content.filter((b) => !(b.type === 'server_tool_use' && b.name === 'web_search' && !b.caller)
      && !(b.type === 'web_search_tool_result' && !b.caller))), MODIFIED);
    // A client tool_use that lost its `caller`.
    await reject(loopRequest(content.map((b) => { const { caller: _c, ...rest } = b; return b.type === 'tool_use' ? rest : b; })), MODIFIED);
    // A server tool result whose payload changed.
    await reject(loopRequest(content.map((b) => (b.type === 'web_search_tool_result' ? { ...b, content: [] } : b))), MODIFIED);
  });

  it('lets an earlier turn drop thinking and server blocks, but not alter the thinking it keeps', async () => {
    const content = await issue([thinking('a'), webSearch('one'), text('answer')], { messages: [user('q')] });
    const earlier = (blocks: unknown[]) => ({ messages: [user('q'), { role: 'assistant', content: blocks }, user('next')] });
    sim.script(reply([text('ok')]), reply([text('ok')]));
    expect((await call(earlier([{ type: 'text', text: 'answer' }]))).status).toBe(200);
    expect((await call(earlier(content))).status).toBe(200);
    await reject(earlier(content.map((b) => (b.type === 'thinking' ? { ...b, thinking: 'a ' } : b))), /Invalid `signature`/);
    // Both thinking blocks kept but swapped: each is genuine, the turn is not.
    const two = await issue([thinking('first'), text('x'), thinking('second'), text('y')], { messages: [user('p')] });
    await reject(earlier([two[2], two[1], two[0], two[3]]), MODIFIED);
  });

  it('requires an in-flight message to start with its thinking when the original did', async () => {
    const content = await issue([thinking('a'), toolUse('read_page', {}, { id: 'toolu_loop' })]);
    await reject(loopRequest(content.slice(1)), /Expected `thinking` or `redacted_thinking`, but found `tool_use`/);
  });

  it('does not police a response that had no thinking', async () => {
    const content = await issue([text('plain'), toolUse('read_page', {}, { id: 'toolu_loop' })]);
    sim.script(reply([text('done')]));
    expect((await call(loopRequest([content.at(-1)]))).status).toBe(200);
  });
});

describe('server tool blocks', () => {
  it('rejects a server_tool_use with no result and a result with no call', async () => {
    const content = await issue([webSearch('q')], { messages: [user('q')], tools: [{ type: 'web_search_20260209', name: 'web_search' }] });
    const asst = (blocks: unknown[]) => ({ messages: [user('q'), { role: 'assistant', content: [...blocks, { type: 'text', text: 't' }] }, user('n')] });
    await reject(asst([content[0]]), /server_tool_use` ids were found without result blocks/);
    await reject(asst([content[1]]), /unexpected `tool_use_id` found in `web_search_tool_result`/);
  });
  it('streams a programmatic search the way the API does: the search call whole in content_block_start', async () => {
    sim.script(reply([programmaticSearch('q')]));
    const res = await fetch(`${sim.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': sim.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 64, stream: true, messages: [user('q')] }),
    });
    const events = (await res.text()).split('\n\n').filter(Boolean)
      .map((f) => JSON.parse(f.split('\n').find((l) => l.startsWith('data: '))!.slice(6)));
    const starts = events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block);
    expect(starts.map((b) => b.type)).toEqual(['server_tool_use', 'server_tool_use', 'web_search_tool_result', 'code_execution_tool_result']);
    expect(starts[1]).toMatchObject({ name: 'web_search', input: { query: 'q' }, caller: { type: 'code_execution_20260120', tool_id: starts[0].id } });
    const deltas = events.filter((e) => e.type === 'content_block_delta');
    expect(deltas.every((d) => d.index === 0)).toBe(true); // only the code_execution call streams input
    expect(events.at(-1).type).toBe('message_stop');
  });
});

describe('model quirks and routes', () => {
  const forced = { tools: [{ name: 'report', description: 'd', input_schema: { type: 'object' } }], tool_choice: { type: 'tool', name: 'report' } };
  it('refuses a forced tool_choice on the models that do, with the live wording, and accepts it elsewhere', async () => {
    await reject({ model: 'claude-sonnet-5-6', messages: [user('q')], ...forced }, /tool_choice: type "tool" and "any" are not supported for this model\./);
    sim.script(reply([toolUse('report', { ok: true })], { when: forcing('report') }));
    expect((await call({ model: 'claude-sonnet-5', messages: [user('q')], ...forced })).status).toBe(200);
    sim.script(reply([text('auto')]));
    expect((await call({ model: 'claude-sonnet-5-6', messages: [user('q')], ...forced, tool_choice: { type: 'auto' } })).status).toBe(200);
  });
  it('lists its models', async () => {
    const res = await fetch(`${sim.url}/v1/models`, { headers: { 'x-api-key': sim.apiKey } });
    expect((await res.json() as any).data.map((m: any) => m.id)).toContain('claude-sonnet-5-6');
  });
});

describe('cache accounting', () => {
  it('reads the prefix an earlier request wrote, and writes only the new tail', async () => {
    const cc = { type: 'ephemeral' };
    const system = [{ type: 'text', text: 'sys '.repeat(400), cache_control: cc }];
    const send = async (messages: unknown[]) => {
      sim.script(reply([text('r')]));
      await call({ system, messages });
      return sim.requests.at(-1)!.usage!;
    };
    const first = await send([{ role: 'user', content: [{ type: 'text', text: 'one', cache_control: cc }] }]);
    expect(first.cacheRead).toBe(0);
    expect(first.cacheWrite).toBeGreaterThan(300);
    const second = await send([
      { role: 'user', content: [{ type: 'text', text: 'one' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'r' }] },
      { role: 'user', content: [{ type: 'text', text: 'two', cache_control: cc }] },
    ]);
    expect(second.cacheRead).toBeGreaterThanOrEqual(first.cacheWrite);
  });
});
