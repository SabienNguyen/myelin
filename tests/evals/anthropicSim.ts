// A strict local stand-in for the Anthropic Messages API, for the harness evals.
//
// Why it exists: every other test talks to a fake that accepts anything, so four real bugs reached
// the owner that a provider would have rejected on sight (a thinking block with no signature, a
// reshaped thinking turn, a forced tool_choice on a model that refuses it, a tool loop that rebuilt
// an interleaved assistant message). This server answers a request the way the API does: it
// validates the WHOLE request and returns a 400 carrying the API's own wording. A scenario passes
// only if the app can keep a conversation going against that.
//
// What it enforces (each rule names the failure it stands for):
//   - request shape: unknown fields, roles, empty content, empty text blocks, tool and cache shapes;
//   - every tool_use answered by a tool_result FIRST in the next user message, and the reverse;
//   - every thinking block carries a signature this server issued for that text and model
//     ("thinking.signature: Field required", "Invalid `signature`"), likewise redacted_thinking;
//   - the latest-assistant rule: in the in-flight tool loop (everything after the last user message
//     that holds more than tool results) an assistant message whose original response had thinking
//     must come back block for block, thinking identical, server_tool_use and its
//     web_search_tool_result still present ("cannot be modified"). Earlier turns may drop thinking;
//   - at most four cache_control breakpoints, and none on thinking;
//   - per-model quirks: a model that refuses a forced tool_choice answers with the real wording.
// Consecutive same-role messages are merged before the structural checks, as the API does.
//
// Responses are SCRIPTED (see reply()/thinking()/webSearch()...). A request nothing in the script
// covers is answered with a 400 and logged in `unscripted`; assertClean() fails the test.
// Cache accounting is simulated too: breakpoints write prefixes, a later request reads the longest
// one it shares (20-block lookback), so a scenario can assert that the prefix stayed stable.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

type Json = Record<string, any>;

// ── scripting DSL ───────────────────────────────────────────────────────────────────────────────

export type SimBlock =
  | { kind: 'thinking'; text: string }
  | { kind: 'redacted' }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; input: unknown; id?: string; caller?: Json }
  | { kind: 'search'; query: string; id?: string; results?: { url: string; title: string }[] }
  | { kind: 'codeSearch'; query: string; id?: string; results?: { url: string; title: string }[] };

export const thinking = (text: string): SimBlock => ({ kind: 'thinking', text });
/** An opaque redacted_thinking block; the payload is minted by the server so it can be checked. */
export const redacted = (): SimBlock => ({ kind: 'redacted' });
export const text = (t: string): SimBlock => ({ kind: 'text', text: t });
/** A client tool call. `caller` rides the block as the API sends it when a code-execution tool is
 *  in play (`{ type: 'direct' }`); the block must then come back with it. */
export const toolUse = (name: string, input: unknown = {}, opts: { id?: string; caller?: Json } = {}): SimBlock =>
  ({ kind: 'tool', name, input, id: opts.id, caller: opts.caller });
/** The basic server-executed web search (web_search_20250305): server_tool_use then its result. */
export const webSearch = (query: string, results?: { url: string; title: string }[], id?: string): SimBlock =>
  ({ kind: 'search', query, results, id });
/** The programmatic search web_search_20260209 does (dynamic filtering). One response carries
 *  four blocks: a code_execution server_tool_use whose code calls web_search; the web_search
 *  server_tool_use with a `caller` naming that execution and its input given WHOLE in
 *  content_block_start (no input_json_delta); the web_search_tool_result; and the
 *  code_execution_tool_result. */
export const programmaticSearch = (query: string, results?: { url: string; title: string }[], id?: string): SimBlock =>
  ({ kind: 'codeSearch', query, results, id });

/** What a `when` matcher and a dynamic turn get to look at. */
export interface SimRequest {
  model: string;
  body: Json;
  system: string;
  toolNames: string[];
  /** Name of the tool the request forces with tool_choice, if any. */
  forcedTool?: string;
  /** Text of the last user message (merged), tool results excluded. */
  lastUserText: string;
  stream: boolean;
}

export interface SimTurn {
  blocks: SimBlock[] | ((req: SimRequest) => SimBlock[]);
  /** Which requests this turn answers; absent means the next request in line. */
  when?: (req: SimRequest) => boolean;
  label?: string;
  stopReason?: 'end_turn' | 'tool_use' | 'max_tokens';
}

export const reply = (
  blocks: SimTurn['blocks'], opts: Pick<SimTurn, 'when' | 'label' | 'stopReason'> = {},
): SimTurn => ({ blocks, ...opts });

/** Matches the request that forces `name` (generateStructured's forced tool_choice). */
export const forcing = (name: string) => (r: SimRequest) => r.forcedTool === name;
/** Matches a request that declares tool `name`, forced or not: the retry a forced-tool fallback
 *  sends (tool_choice auto plus an instruction) still carries the schema tool. */
export const offering = (name: string) => (r: SimRequest) => r.toolNames.includes(name);
/** Matches a request whose tool_choice does not force anything (tutor turns, fallback retries). */
export const notForcing = (r: SimRequest) => r.forcedTool === undefined;

// ── models and quirks ───────────────────────────────────────────────────────────────────────────

export interface SimModelSpec {
  /** The Claude 5.5 and 5.6 families answer a forced tool_choice with a 400 (live-checked, see
   *  src/server/llm/forcedToolFallback.ts); sonnet-5 and haiku-5-5 accept it. */
  refusesForcedToolChoice?: boolean;
}

export const DEFAULT_MODELS: Record<string, SimModelSpec> = {
  'claude-sonnet-5': {},
  'claude-haiku-5-5': {},
  'claude-sonnet-5-5': { refusesForcedToolChoice: true },
  'claude-sonnet-5-6': { refusesForcedToolChoice: true },
  'claude-opus-5-5': { refusesForcedToolChoice: true },
  'claude-opus-5-6': { refusesForcedToolChoice: true },
};

// ── internals ───────────────────────────────────────────────────────────────────────────────────

class ApiError extends Error {
  constructor(readonly status: number, readonly errorType: string, message: string) { super(message); }
}
const invalid = (message: string) => new ApiError(400, 'invalid_request_error', message);

const stripCache = (b: Json): Json => { const { cache_control: _c, ...rest } = b; return rest; };
const tokensOf = (chars: number) => Math.ceil(chars / 4);

/** JSON with sorted keys: two blocks are the same block when every field matches, whatever order
 *  the serializer wrote them in. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** What identifies an assistant block as one this server issued. */
const keyOf = (b: Json): string | undefined => {
  if (b.type === 'thinking') return b.signature;
  if (b.type === 'redacted_thinking') return b.data;
  return b.type === 'tool_use' || b.type === 'server_tool_use' ? b.id : undefined;
};

interface IssuedResponse {
  id: string;
  model: string;
  /** The content array exactly as returned. */
  content: Json[];
  hasThinking: boolean;
}

export interface RecordedRequest {
  body: Json;
  model: string;
  stream: boolean;
  /** 200 when answered, otherwise the status of the 4xx. */
  status: number;
  error?: string;
  responseId?: string;
  turnLabel?: string;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface SimOptions {
  models?: Record<string, SimModelSpec>;
  apiKey?: string;
}

const CLIENT_BLOCKS_USER = new Set(['text', 'image', 'document', 'tool_result']);
const CLIENT_BLOCKS_ASSISTANT = new Set([
  'text', 'thinking', 'redacted_thinking', 'tool_use', 'server_tool_use', 'web_search_tool_result',
  'code_execution_tool_result',
]);
const SERVER_RESULT_BLOCKS = new Set(['web_search_tool_result', 'code_execution_tool_result']);
// Allowed fields per block type: anything else is "Extra inputs are not permitted", which is how
// the API answers a block carrying a field only our own types know about.
const BLOCK_FIELDS: Record<string, string[]> = {
  text: ['type', 'text', 'cache_control', 'citations'],
  image: ['type', 'source', 'cache_control'],
  document: ['type', 'source', 'cache_control', 'title', 'context', 'citations'],
  tool_result: ['type', 'tool_use_id', 'content', 'is_error', 'cache_control'],
  thinking: ['type', 'thinking', 'signature'],
  redacted_thinking: ['type', 'data'],
  tool_use: ['type', 'id', 'name', 'input', 'cache_control', 'caller'],
  server_tool_use: ['type', 'id', 'name', 'input', 'cache_control', 'caller'],
  web_search_tool_result: ['type', 'tool_use_id', 'content', 'cache_control', 'caller'],
  code_execution_tool_result: ['type', 'tool_use_id', 'content', 'cache_control'],
};
const TOP_FIELDS = new Set([
  'model', 'max_tokens', 'messages', 'system', 'stream', 'temperature', 'tools', 'tool_choice',
  'output_config', 'thinking', 'metadata', 'stop_sequences', 'top_p', 'top_k',
]);
const ID_RE = /^[a-zA-Z0-9_-]+$/;
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export class AnthropicSim {
  readonly apiKey: string;
  readonly requests: RecordedRequest[] = [];
  /** 400s the server issued for a malformed or illegal request (quirk refusals included). */
  readonly rejections: string[] = [];
  /** Requests no scripted turn covered. Always a test bug or a stray model call. */
  readonly unscripted: string[] = [];

  private readonly secret = randomBytes(16).toString('hex');
  private readonly models: Record<string, SimModelSpec>;
  private readonly queue: SimTurn[] = [];
  private readonly byKey = new Map<string, IssuedResponse>();
  private readonly writtenPrefixes = new Set<string>();
  private counter = 0;
  private server!: Server;
  url = '';

  private constructor(opts: SimOptions) {
    this.apiKey = opts.apiKey ?? 'sk-ant-sim-key';
    this.models = opts.models ?? DEFAULT_MODELS;
  }

  static async start(opts: SimOptions = {}): Promise<AnthropicSim> {
    const sim = new AnthropicSim(opts);
    sim.server = createServer((req, res) => { void sim.handle(req, res); });
    await new Promise<void>((resolve) => sim.server.listen(0, '127.0.0.1', resolve));
    sim.url = `http://127.0.0.1:${(sim.server.address() as AddressInfo).port}`;
    return sim;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Queue scripted turns. A request takes the first queued turn whose `when` accepts it. */
  script(...turns: SimTurn[]): this { this.queue.push(...turns); return this; }

  /** Turns the scenario scripted that no request ever claimed. */
  get pending(): SimTurn[] { return [...this.queue]; }

  /** The requests the server answered 200, in order. */
  get served(): RecordedRequest[] { return this.requests.filter((r) => r.status === 200); }

  /** Fails unless every request was legal, scripted, and every scripted turn was used. A scenario
   *  that expects the API to refuse something passes `allow`: rejections matching it are fine. */
  assertClean(opts: { allow?: RegExp } = {}): void {
    const bad = this.rejections.filter((m) => !(opts.allow?.test(m)));
    const problems = [
      ...bad.map((m) => `rejected: ${m}`),
      ...this.unscripted.map((m) => `unscripted: ${m}`),
      ...this.queue.map((t) => `scripted turn never used: ${t.label ?? '(unlabelled)'}`),
    ];
    if (problems.length) throw new Error(`anthropicSim saw problems:\n  ${problems.join('\n  ')}`);
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────────────────────────

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://sim');
    try {
      if (req.headers['x-api-key'] !== this.apiKey) {
        throw new ApiError(401, 'authentication_error', 'invalid x-api-key');
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') return this.listModels(res);
      if (req.method === 'POST' && url.pathname === '/v1/messages') return await this.messages(req, res);
      throw new ApiError(404, 'not_found_error', `${req.method} ${url.pathname}`);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      this.sendError(res, e);
    }
  }

  private listModels(res: ServerResponse): void {
    const data = Object.keys(this.models).map((id) => ({
      type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z',
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data, has_more: false, first_id: data[0]?.id, last_id: data.at(-1)?.id }));
  }

  private sendError(res: ServerResponse, e: ApiError): void {
    res.writeHead(e.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error', error: { type: e.errorType, message: e.message }, request_id: `req_sim_${++this.counter}`,
    }));
  }

  private async messages(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    const rec: RecordedRequest = { body: {}, model: '', stream: false, status: 200 };
    this.requests.push(rec);
    try {
      if (!req.headers['anthropic-version']) throw invalid('anthropic-version: header is required');
      if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
        throw invalid('Request body must be JSON (content-type: application/json)');
      }
      let body: Json;
      try { body = JSON.parse(raw); } catch { throw invalid('Request body is not valid JSON'); }
      rec.body = body;
      rec.model = String(body.model ?? '');
      rec.stream = body.stream === true;
      this.validate(body);
      const view = this.view(body);
      const turn = this.takeTurn(view);
      if (!turn) {
        const msg = `[anthropicSim] no scripted turn for this request (model ${view.model}, tools: `
          + `${view.toolNames.join(',') || 'none'}, forced: ${view.forcedTool ?? 'no'}, last user text: `
          + `${JSON.stringify(view.lastUserText.slice(0, 80))})`;
        this.unscripted.push(msg);
        throw invalid(msg);
      }
      rec.turnLabel = turn.label;
      const blocks = typeof turn.blocks === 'function' ? turn.blocks(view) : turn.blocks;
      const response = this.issue(body.model, blocks);
      rec.responseId = response.id;
      const cache = this.account(body);
      const outChars = JSON.stringify(response.content).length;
      rec.usage = { input: cache.uncached, output: tokensOf(outChars), cacheRead: cache.read, cacheWrite: cache.write };
      const stop = turn.stopReason ?? (response.content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
      if (rec.stream) await this.sendStream(res, response, stop, rec.usage);
      else this.sendJson(res, response, stop, rec.usage);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      rec.status = e.status;
      rec.error = e.message;
      this.rejections.push(e.message);
      this.sendError(res, e);
    }
  }

  private view(body: Json): SimRequest {
    const messages = this.merge(body.messages);
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const lastUserText = lastUser
      ? lastUser.content.filter((b: Json) => b.type === 'text').map((b: Json) => b.text).join('\n') : '';
    const system = typeof body.system === 'string' ? body.system
      : (body.system ?? []).map((b: Json) => b.text).join('\n');
    const forced = body.tool_choice?.type === 'tool' ? body.tool_choice.name : undefined;
    return {
      model: body.model, body, system, lastUserText, stream: body.stream === true,
      toolNames: (body.tools ?? []).map((t: Json) => t.name), forcedTool: forced,
    };
  }

  private takeTurn(view: SimRequest): SimTurn | undefined {
    const i = this.queue.findIndex((t) => !t.when || t.when(view));
    return i === -1 ? undefined : this.queue.splice(i, 1)[0];
  }

  // ── issuing responses ────────────────────────────────────────────────────────────────────────

  /** The signature this server issues for a thinking block; tests use it to build stored history
   *  that a real earlier response would have left behind. */
  sign(model: string, thinkingText: string): string {
    return `sig.${createHmac('sha256', this.secret).update(`${model}\n${thinkingText}`).digest('base64url')}`;
  }

  /** A redacted_thinking payload this server accepts. */
  redactedPayload(nonce: string): string {
    return `red.${nonce}.${createHmac('sha256', this.secret).update(nonce).digest('base64url')}`;
  }

  private redactedValid(data: unknown): boolean {
    const m = typeof data === 'string' ? /^red\.([^.]+)\.(.+)$/.exec(data) : null;
    return m !== null && this.redactedPayload(m[1]!) === data;
  }

  private issue(model: string, blocks: SimBlock[]): IssuedResponse {
    const n = ++this.counter;
    const content: Json[] = [];
    for (const b of blocks) {
      switch (b.kind) {
        case 'thinking':
          content.push({ type: 'thinking', thinking: b.text, signature: this.sign(model, b.text) });
          break;
        case 'redacted':
          content.push({ type: 'redacted_thinking', data: this.redactedPayload(randomBytes(6).toString('hex')) });
          break;
        case 'text':
          content.push({ type: 'text', text: b.text });
          break;
        case 'tool':
          content.push({
            type: 'tool_use', id: b.id ?? `toolu_sim_${n}_${content.length}`, name: b.name, input: b.input,
            ...(b.caller ? { caller: b.caller } : {}),
          });
          break;
        case 'codeSearch': {
          const codeId = `srvtoolu_sim_${n}_${content.length}_code`;
          const searchId = b.id ?? `srvtoolu_sim_${n}_${content.length}`;
          const results = b.results ?? [{ url: 'https://example.edu/source', title: 'Example source' }];
          const caller = { type: 'code_execution_20260120', tool_id: codeId };
          content.push({
            type: 'server_tool_use', id: codeId, name: 'code_execution',
            input: { code: `results = await web_search({"query": ${JSON.stringify(b.query)}})\nprint(results)` },
          });
          content.push({ type: 'server_tool_use', id: searchId, name: 'web_search', input: { query: b.query }, caller });
          content.push({
            type: 'web_search_tool_result', tool_use_id: searchId, caller,
            content: results.map((r) => ({
              type: 'web_search_result', url: r.url, title: r.title, page_age: null,
              encrypted_content: `enc.${createHash('sha1').update(`${searchId}${r.url}`).digest('hex')}`,
            })),
          });
          content.push({
            type: 'code_execution_tool_result', tool_use_id: codeId,
            content: { type: 'code_execution_result', stdout: `${results.length} results`, stderr: '', return_code: 0, content: [] },
          });
          break;
        }
        case 'search': {
          const id = b.id ?? `srvtoolu_sim_${n}_${content.length}`;
          content.push({ type: 'server_tool_use', id, name: 'web_search', input: { query: b.query } });
          content.push({
            type: 'web_search_tool_result', tool_use_id: id,
            content: (b.results ?? [{ url: 'https://example.edu/source', title: 'Example source' }]).map((r) => ({
              type: 'web_search_result', url: r.url, title: r.title, page_age: null,
              encrypted_content: `enc.${createHash('sha1').update(`${id}${r.url}`).digest('hex')}`,
            })),
          });
          break;
        }
      }
    }
    const response: IssuedResponse = {
      id: `msg_sim_${n}`, model, content,
      hasThinking: content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'),
    };
    for (const b of content) {
      const key = keyOf(b);
      if (key) this.byKey.set(key, response);
    }
    return response;
  }

  private message(r: IssuedResponse, stop: string, usage: NonNullable<RecordedRequest['usage']>): Json {
    return {
      id: r.id, type: 'message', role: 'assistant', model: r.model, content: r.content,
      stop_reason: stop, stop_sequence: null,
      usage: {
        input_tokens: usage.input, output_tokens: usage.output,
        cache_creation_input_tokens: usage.cacheWrite, cache_read_input_tokens: usage.cacheRead,
      },
    };
  }

  private sendJson(res: ServerResponse, r: IssuedResponse, stop: string, usage: NonNullable<RecordedRequest['usage']>): void {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(this.message(r, stop, usage)));
  }

  /** The SSE event shapes of the real stream, which src/server/llm/anthropic.ts parses: deltas are
   *  split so a parser that only handles whole blocks fails. */
  private async sendStream(
    res: ServerResponse, r: IssuedResponse, stop: string, usage: NonNullable<RecordedRequest['usage']>,
  ): Promise<void> {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const emit = (type: string, data: Json) => { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); };
    const split = (s: string, parts: number): string[] => {
      if (s.length < parts) return [s];
      const size = Math.ceil(s.length / parts);
      return Array.from({ length: Math.ceil(s.length / size) }, (_, i) => s.slice(i * size, (i + 1) * size));
    };
    const start = this.message(r, stop, usage);
    emit('message_start', {
      message: { ...start, content: [], stop_reason: null, usage: { ...start.usage, output_tokens: 1 } },
    });
    emit('ping', {});
    r.content.forEach((b, index) => {
      switch (b.type) {
        case 'text':
          emit('content_block_start', { index, content_block: { type: 'text', text: '' } });
          for (const piece of split(b.text, 3)) emit('content_block_delta', { index, delta: { type: 'text_delta', text: piece } });
          break;
        case 'thinking':
          emit('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
          for (const piece of split(b.thinking, 3)) emit('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: piece } });
          for (const piece of split(b.signature, 2)) emit('content_block_delta', { index, delta: { type: 'signature_delta', signature: piece } });
          break;
        case 'redacted_thinking':
          emit('content_block_start', { index, content_block: b });
          break;
        case 'tool_use':
        case 'server_tool_use':
          // A programmatic web_search call (it has a `caller`) arrives whole in content_block_start
          // with no input_json_delta; every other call streams its input as fragments.
          if (b.type === 'server_tool_use' && b.caller) {
            emit('content_block_start', { index, content_block: b });
            break;
          }
          emit('content_block_start', { index, content_block: { ...b, input: {} } });
          for (const piece of split(JSON.stringify(b.input), 3)) {
            emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: piece } });
          }
          break;
        case 'web_search_tool_result':
        case 'code_execution_tool_result':
          emit('content_block_start', { index, content_block: b });
          break;
      }
      emit('content_block_stop', { index });
    });
    emit('message_delta', {
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: usage.output },
    });
    emit('message_stop', {});
    await new Promise<void>((resolve) => res.end(resolve));
  }

  // ── validation ───────────────────────────────────────────────────────────────────────────────

  /** Consecutive same-role messages are one message to the API; validate on that view. */
  private merge(messages: Json[]): { role: string; content: Json[] }[] {
    const out: { role: string; content: Json[] }[] = [];
    for (const m of messages ?? []) {
      const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [];
      const last = out.at(-1);
      if (last && last.role === m.role) last.content.push(...content);
      else out.push({ role: m.role, content: [...content] });
    }
    return out;
  }

  private validate(body: Json): void {
    for (const k of Object.keys(body)) {
      if (!TOP_FIELDS.has(k)) throw invalid(`${k}: Extra inputs are not permitted`);
    }
    if (typeof body.model !== 'string') throw invalid('model: Field required');
    const spec = this.models[body.model];
    if (!spec) throw new ApiError(404, 'not_found_error', `model: ${body.model}`);
    if (body.max_tokens === undefined) throw invalid('max_tokens: Field required');
    if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1) {
      throw invalid('max_tokens: Input should be a valid integer, greater than or equal to 1');
    }
    if (body.thinking?.type === 'enabled') {
      throw invalid('thinking.type.enabled: not supported for this model; use `thinking.type: adaptive`');
    }
    if (body.output_config?.effort !== undefined
      && !['low', 'medium', 'high', 'max'].includes(body.output_config.effort)) {
      throw invalid("output_config.effort: Input should be 'low', 'medium', 'high' or 'max'");
    }
    this.validateSystem(body.system);
    const tools = this.validateTools(body.tools);
    this.validateToolChoice(body.tool_choice, tools, spec);
    this.validateMessages(body.messages);
    const messages = this.merge(body.messages);
    if (messages[0]?.role !== 'user') throw invalid('messages: first message must use the "user" role');
    this.validateSignatures(body.messages, body.model);
    this.validateCacheBudget(body);
    const usesTools = messages.some((m) => m.content.some((b) => b.type === 'tool_use' || b.type === 'tool_result'));
    if (usesTools && tools.length === 0) {
      throw invalid('Requests which include `tool_use` or `tool_result` blocks must define tools.');
    }
    this.validateToolPairing(messages);
    this.validateInFlight(messages);
    if (messages.at(-1)!.role === 'assistant') {
      throw invalid('This model does not support assistant message prefill. The conversation must end with a user message.');
    }
  }

  private validateCacheControl(cc: unknown, where: string): void {
    if (cc === undefined) return;
    const c = cc as Json;
    if (c === null || typeof c !== 'object' || c.type !== 'ephemeral') {
      throw invalid(`${where}.cache_control.type: Input should be 'ephemeral'`);
    }
    if (c.ttl !== undefined && c.ttl !== '5m' && c.ttl !== '1h') {
      throw invalid(`${where}.cache_control.ephemeral.ttl: Input should be '5m' or '1h'`);
    }
    for (const k of Object.keys(c)) {
      if (!['type', 'ttl'].includes(k)) throw invalid(`${where}.cache_control.${k}: Extra inputs are not permitted`);
    }
  }

  private validateSystem(system: unknown): void {
    if (system === undefined || typeof system === 'string') return;
    if (!Array.isArray(system)) throw invalid('system: Input should be a valid string or an array of text blocks');
    system.forEach((b: Json, i) => {
      if (b?.type !== 'text' || typeof b.text !== 'string') throw invalid(`system.${i}: Input should be a text block`);
      if (b.text.trim() === '') throw invalid(`system.${i}.text: text content blocks must be non-empty`);
      for (const k of Object.keys(b)) {
        if (!BLOCK_FIELDS.text!.includes(k)) throw invalid(`system.${i}.${k}: Extra inputs are not permitted`);
      }
      this.validateCacheControl(b.cache_control, `system.${i}`);
    });
  }

  private validateTools(tools: unknown): Json[] {
    if (tools === undefined) return [];
    if (!Array.isArray(tools)) throw invalid('tools: Input should be a valid list');
    const names = new Set<string>();
    tools.forEach((t: Json, i) => {
      if (typeof t?.name !== 'string' || !TOOL_NAME_RE.test(t.name)) {
        throw invalid(`tools.${i}.custom.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'`);
      }
      if (names.has(t.name)) throw invalid('tools: Tool names must be unique.');
      names.add(t.name);
      if (t.type === undefined || t.type === 'custom') {
        for (const k of Object.keys(t)) {
          if (!['name', 'description', 'input_schema', 'cache_control', 'type'].includes(k)) {
            throw invalid(`tools.${i}.custom.${k}: Extra inputs are not permitted`);
          }
        }
        if (t.input_schema?.type !== 'object') throw invalid(`tools.${i}.custom.input_schema.type: Input should be 'object'`);
        if (t.description !== undefined && typeof t.description !== 'string') {
          throw invalid(`tools.${i}.custom.description: Input should be a valid string`);
        }
      } else if (!/^web_search_\d{8}$/.test(t.type)) {
        throw invalid(`tools.${i}: Input tag '${t.type}' found using 'type' does not match any of the expected tags`);
      } else if (t.name !== 'web_search') {
        throw invalid(`tools.${i}.${t.type}.name: Input should be 'web_search'`);
      }
      this.validateCacheControl(t.cache_control, `tools.${i}`);
    });
    return tools;
  }

  private validateToolChoice(choice: unknown, tools: Json[], spec: SimModelSpec): void {
    if (choice === undefined) return;
    const c = choice as Json;
    if (!['auto', 'any', 'tool', 'none'].includes(c?.type)) {
      throw invalid("tool_choice.type: Input should be 'auto', 'any', 'tool' or 'none'");
    }
    if (tools.length === 0 && c.type !== 'none') throw invalid('tool_choice may only be specified while providing tools.');
    if (c.type === 'tool') {
      if (typeof c.name !== 'string') throw invalid('tool_choice.tool.name: Field required');
      if (!tools.some((t) => t.name === c.name)) throw invalid(`tool_choice.tool.name: Tool '${c.name}' not found in provided tools`);
    }
    // The wording the live API used for the 5.5 and 5.6 families; forcedToolFallback keys off it.
    if ((c.type === 'tool' || c.type === 'any') && spec.refusesForcedToolChoice) {
      throw invalid('tool_choice: type "tool" and "any" are not supported for this model.');
    }
  }

  private validateMessages(messages: unknown): void {
    if (messages === undefined) throw invalid('messages: Field required');
    if (!Array.isArray(messages) || messages.length === 0) throw invalid('messages: at least one message is required');
    messages.forEach((m: Json, n) => {
      if (m?.role !== 'user' && m?.role !== 'assistant') throw invalid(`messages.${n}.role: Input should be 'user' or 'assistant'`);
      for (const k of Object.keys(m)) {
        if (!['role', 'content'].includes(k)) throw invalid(`messages.${n}.${k}: Extra inputs are not permitted`);
      }
      const content = m.content;
      if (typeof content === 'string') {
        if (content === '') throw invalid(`messages.${n}: all messages must have non-empty content except for the optional final assistant message`);
        return;
      }
      if (!Array.isArray(content) || content.length === 0) {
        throw invalid(`messages.${n}: all messages must have non-empty content except for the optional final assistant message`);
      }
      const allowed = m.role === 'user' ? CLIENT_BLOCKS_USER : CLIENT_BLOCKS_ASSISTANT;
      content.forEach((b: Json, i) => this.validateBlock(b, `messages.${n}.content.${i}`, allowed));
    });
  }

  private validateBlock(b: Json, at: string, allowed: Set<string>): void {
    if (!b || typeof b !== 'object' || typeof b.type !== 'string') throw invalid(`${at}.type: Field required`);
    if (!allowed.has(b.type)) throw invalid(`${at}.type: Input should be ${[...allowed].map((t) => `'${t}'`).join(', ')}`);
    for (const k of Object.keys(b)) {
      if (!BLOCK_FIELDS[b.type]!.includes(k)) throw invalid(`${at}.${b.type}.${k}: Extra inputs are not permitted`);
    }
    this.validateCacheControl(b.cache_control, `${at}.${b.type}`);
    switch (b.type) {
      case 'text':
        if (typeof b.text !== 'string') throw invalid(`${at}.text.text: Field required`);
        if (b.text === '') throw invalid(`${at}.text: text content blocks must be non-empty`);
        if (b.text.trim() === '') throw invalid(`${at}.text: text content blocks must contain non-whitespace text`);
        break;
      case 'thinking':
        if (typeof b.thinking !== 'string') throw invalid(`${at}.thinking.thinking: Field required`);
        if (b.signature === undefined) throw invalid(`${at}.thinking.signature: Field required`);
        break;
      case 'redacted_thinking':
        if (typeof b.data !== 'string') throw invalid(`${at}.redacted_thinking.data: Field required`);
        break;
      case 'tool_use':
      case 'server_tool_use':
        if (typeof b.id !== 'string' || !ID_RE.test(b.id)) throw invalid(`${at}.${b.type}.id: String should match pattern '^[a-zA-Z0-9_-]+$'`);
        if (typeof b.name !== 'string' || !TOOL_NAME_RE.test(b.name)) {
          throw invalid(`${at}.${b.type}.name: String should match pattern '^[a-zA-Z0-9_-]{1,200}$'`);
        }
        if (b.input === undefined || b.input === null || typeof b.input !== 'object' || Array.isArray(b.input)) {
          throw invalid(`${at}.${b.type}.input: ${b.input === undefined ? 'Field required' : 'Input should be a valid dictionary'}`);
        }
        break;
      case 'tool_result':
        if (typeof b.tool_use_id !== 'string') throw invalid(`${at}.tool_result.tool_use_id: Field required`);
        if (b.content !== undefined && typeof b.content !== 'string' && !Array.isArray(b.content)) {
          throw invalid(`${at}.tool_result.content: Input should be a valid string or a list of content blocks`);
        }
        if (b.is_error === true && (b.content === undefined || b.content === '')) {
          throw invalid(`${at}.tool_result.content: content cannot be empty if \`is_error\` is true`);
        }
        break;
      case 'web_search_tool_result':
      case 'code_execution_tool_result':
        if (typeof b.tool_use_id !== 'string') throw invalid(`${at}.${b.type}.tool_use_id: Field required`);
        break;
    }
  }

  /** Every thinking block in the request, wherever it sits, must be one this server issued for
   *  that text and model. Indexes here are the request's own (unmerged) ones. */
  private validateSignatures(messages: Json[], model: string): void {
    messages.forEach((m, n) => {
      if (!Array.isArray(m.content)) return;
      m.content.forEach((b: Json, i: number) => {
        if (b.type === 'thinking' && b.signature !== this.sign(model, b.thinking)) {
          throw invalid(`messages.${n}.content.${i}: Invalid \`signature\` in \`thinking\` block`);
        }
        if (b.type === 'redacted_thinking' && !this.redactedValid(b.data)) {
          throw invalid(`messages.${n}.content.${i}: Invalid \`data\` in \`redacted_thinking\` block`);
        }
      });
    });
  }

  private validateCacheBudget(body: Json): void {
    let found = 0;
    const count = (b: Json) => { if (b?.cache_control) found++; };
    (body.tools ?? []).forEach(count);
    if (Array.isArray(body.system)) body.system.forEach(count);
    for (const m of body.messages) if (Array.isArray(m.content)) m.content.forEach(count);
    if (found > 4) throw invalid(`A maximum of 4 blocks with \`cache_control\` may be provided. Found ${found}.`);
  }

  private validateToolPairing(messages: { role: string; content: Json[] }[]): void {
    messages.forEach((m, n) => {
      if (m.role === 'assistant') {
        const ids = new Set<string>();
        // A server_tool_use is answered inside the same assistant message, by a result block that
        // comes after it (programmatic search puts the code execution's result last, after the
        // search it triggered). Both directions are checked.
        const serverCalls = new Map<string, number>();
        m.content.forEach((b, i) => {
          if (b.type === 'tool_use') {
            if (ids.has(b.id)) throw invalid(`messages.${n}.content.${i}: \`tool_use\` ids must be unique`);
            ids.add(b.id);
          } else if (b.type === 'server_tool_use') {
            serverCalls.set(b.id, i);
          } else if (SERVER_RESULT_BLOCKS.has(b.type)) {
            const at = serverCalls.get(b.tool_use_id);
            if (at === undefined || at > i) {
              throw invalid(`messages.${n}.content.${i}: unexpected \`tool_use_id\` found in \`${b.type}\` blocks: ${b.tool_use_id}. Each result block must have a corresponding \`server_tool_use\` block before it.`);
            }
            serverCalls.set(b.tool_use_id, -1);
          }
        });
        const unanswered = [...serverCalls].filter(([, at]) => at !== -1).map(([id]) => id);
        if (unanswered.length) {
          throw invalid(`messages.${n}: \`server_tool_use\` ids were found without result blocks after them: ${unanswered.join(', ')}. Each \`server_tool_use\` block must have a corresponding result block in the same message.`);
        }
        const wanted = [...ids];
        if (wanted.length === 0) return;
        const next = messages[n + 1];
        const results = next?.role === 'user' ? next.content : [];
        // tool_result blocks lead the user message; text may only follow them.
        const leading: string[] = [];
        for (const b of results) { if (b.type !== 'tool_result') break; leading.push(b.tool_use_id); }
        const missing = wanted.filter((id) => !leading.includes(id));
        if (missing.length) {
          throw invalid(`messages.${n}: \`tool_use\` ids were found without \`tool_result\` blocks immediately after: ${missing.join(', ')}. Each \`tool_use\` block must have a corresponding \`tool_result\` block in the next message.`);
        }
      } else {
        const prev = messages[n - 1];
        const offered = new Set((prev?.role === 'assistant' ? prev.content : []).filter((b) => b.type === 'tool_use').map((b) => b.id));
        m.content.forEach((b, i) => {
          if (b.type === 'tool_result' && !offered.has(b.tool_use_id)) {
            throw invalid(`messages.${n}.content.${i}: unexpected \`tool_use_id\` found in \`tool_result\` blocks: ${b.tool_use_id}. Each \`tool_result\` block must have a corresponding \`tool_use\` block in the previous message.`);
          }
        });
      }
    });
  }

  /** The latest-assistant rule. Two cases, both answered with the API's "cannot be modified":
   *  - an assistant message of the in-flight tool loop (after the last user message holding more
   *    than tool results) whose original response had thinking must come back BLOCK FOR BLOCK:
   *    same order, every field of every block (thinking, tool calls with their `caller`, server
   *    tool calls and results) deep-equal, nothing dropped;
   *  - the last assistant message of any request, in-flight or not, may omit its thinking (the API
   *    strips earlier turns') but whatever thinking it does send must equal the original's. */
  private validateInFlight(messages: { role: string; content: Json[] }[]): void {
    let loopStart = 0;
    messages.forEach((m, n) => {
      if (m.role === 'user' && m.content.some((b) => b.type !== 'tool_result')) loopStart = n;
    });
    const latest = messages.map((m) => m.role).lastIndexOf('assistant');
    for (let n = 0; n < messages.length; n++) {
      const m = messages[n]!;
      const inFlight = n > loopStart;
      if (m.role !== 'assistant' || !(inFlight || n === latest)) continue;
      const original = this.originalOf(m.content);
      if (!original?.hasThinking) continue;
      const sent = m.content.map(stripCache);
      const isThinking = (b: Json) => b.type === 'thinking' || b.type === 'redacted_thinking';
      const modified = (i: number) => invalid(`messages.${n}.content.${i}: \`thinking\` or \`redacted_thinking\` blocks in the latest \`assistant\` message cannot be modified. These blocks must remain as they were in the original response.`);
      if (!inFlight) {
        const sentThinking = sent.map((b, i) => ({ b, i })).filter(({ b }) => isThinking(b));
        const origThinking = original.content.filter(isThinking);
        for (const [k, { b, i }] of sentThinking.entries()) {
          if (canonical(b) !== canonical(origThinking[k])) throw modified(i);
        }
        continue;
      }
      const first = original.content[0]!;
      if (isThinking(first) && !isThinking(sent[0]!)) {
        throw invalid(`messages.${n}.content.0.type: Expected \`thinking\` or \`redacted_thinking\`, but found \`${sent[0]!.type}\`. When \`thinking\` is enabled, a final \`assistant\` message must start with a thinking block (preceeding the lastmost set of \`tool_use\` and \`tool_result\` blocks). We recommend you include thinking blocks from previous turns. To avoid this requirement, disable \`thinking\`.`);
      }
      for (let i = 0; i < Math.max(sent.length, original.content.length); i++) {
        if (canonical(sent[i]) !== canonical(original.content[i])) throw modified(i);
      }
    }
  }

  /** The response an echoed assistant message came from, found by any id it carries: a signature,
   *  a redacted payload, or a tool id. A message rebuilt from several responses points at the
   *  first one it touches; the block-for-block comparison then fails on it, which is the point. */
  private originalOf(content: Json[]): IssuedResponse | undefined {
    for (const b of content) {
      const key = keyOf(b);
      const hit = key ? this.byKey.get(key) : undefined;
      if (hit) return hit;
    }
    return undefined;
  }

  // ── cache accounting ─────────────────────────────────────────────────────────────────────────

  /** Order on the wire: tools, system, then messages. A breakpoint on a block makes the prefix
   *  through that block a cache entry; a request reads the longest entry found within 20 blocks
   *  before any of its breakpoints. */
  private account(body: Json): { uncached: number; read: number; write: number } {
    const items: { json: string; breakpoint: boolean }[] = [];
    const push = (b: Json) => items.push({ json: JSON.stringify(stripCache(b)), breakpoint: Boolean(b.cache_control) });
    (body.tools ?? []).forEach(push);
    if (Array.isArray(body.system)) body.system.forEach(push);
    else if (typeof body.system === 'string') push({ type: 'text', text: body.system });
    for (const m of body.messages) {
      const blocks: Json[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
      // The role rides each block's key so a prefix that differs only in who spoke never matches.
      blocks.forEach((b) => push({ ...b, __role: m.role }));
    }
    const chars: number[] = [];
    const hashes: string[] = [];
    let running = createHash('sha1').update(String(body.model));
    let total = 0;
    for (const it of items) {
      running = running.copy().update(it.json);
      total += it.json.length;
      chars.push(total);
      hashes.push(running.copy().digest('hex'));
    }
    let read = 0;
    let written = 0;
    items.forEach((it, i) => {
      if (!it.breakpoint) return;
      for (let j = i; j >= Math.max(0, i - 20); j--) {
        if (this.writtenPrefixes.has(hashes[j]!)) { read = Math.max(read, chars[j]!); break; }
      }
      written = Math.max(written, chars[i]!);
    });
    items.forEach((it, i) => { if (it.breakpoint) this.writtenPrefixes.add(hashes[i]!); });
    return { read: tokensOf(read), write: tokensOf(Math.max(0, written - read)), uncached: tokensOf(total - Math.max(read, written)) };
  }
}
