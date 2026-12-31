// Anthropic Messages API adapter over plain fetch. Native rather than via a proxy so prompt-cache
// placement and cache-hit accounting stay first-party (the Tier-2 efficiency program).
import {
  errorFromResponse, isServerTool, parseToolArguments, zeroUsage, LlmHttpError,
  type ChatModel, type ChatRequest, type ContentPart, type FinishReason,
  type GenerateResult, type StreamEvent, type ThinkingPart, type ToolCallPart, type Usage,
} from './types.js';
import { sseFrames } from './sse.js';
import { withRetries, type RetryOptions } from './retry.js';

export interface AnthropicModelOptions {
  modelId: string;
  /** Defaults to ANTHROPIC_API_KEY, read PER REQUEST: the setup panel saves a key at runtime and
   * the next call must see it without a restart (the constraint models.ts documents). */
  apiKey?: string;
  baseUrl?: string;
  /** Request-initiation retry knobs (retry.ts). Tests shrink the delays; callers rarely should. */
  retry?: RetryOptions;
  /** Milliseconds allowed for the provider to return response HEADERS, per attempt. Deliberately
   * not a whole-request deadline: a long stream reads for minutes, but a healthy endpoint answers
   * with headers fast — hanging there means a dead connection. Expiry surfaces as a retryable
   * 408, so withRetries gets its shot. Default 120s. */
  timeoutMs?: number;
}

const PROVIDER = 'anthropic';
const DEFAULT_TIMEOUT_MS = 120_000;
const CACHE = { type: 'ephemeral' } as const;

type Json = Record<string, unknown>;

interface WireUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

type WireBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  // Redacted thinking is opaque: no deltas, the whole payload rides content_block_start.
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'server_tool_use'; id: string; name: string; input: unknown }
  // Every server tool's result type is `<tool>_tool_result` (web_search, code_execution,
  // bash_code_execution, web_fetch…); matched by isServerToolResult and kept verbatim.
  | { type: `${string}_tool_result`; tool_use_id: string; content: unknown };

type WireEvent =
  | { type: 'message_start'; message?: { usage?: WireUsage } }
  | { type: 'content_block_start'; index: number; content_block: WireBlock }
  | { type: 'content_block_delta'; index: number;
      delta:
        | { type: 'text_delta'; text: string }
        | { type: 'input_json_delta'; partial_json: string }
        | { type: 'thinking_delta'; thinking: string }
        | { type: 'signature_delta'; signature: string } }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_delta'; delta?: { stop_reason?: string | null }; usage?: WireUsage }
  | { type: 'message_stop' }
  | { type: 'ping' }
  | { type: 'error'; error?: { type?: string; message?: string } };

/** A thinking part this wire can send back. The API verifies each echoed thinking block by its
 * signature and rejects the whole request when one is missing, so a block with neither a
 * signature nor a redacted payload (reasoning from another provider's turn, e.g. an OpenRouter or
 * DeepSeek model earlier in the same thread, or a signature lost in storage) is dropped instead.
 * Dropping is safe: the API ignores previous turns' thinking anyway, so only the reasoning is lost. */
function echoable(part: ContentPart): boolean {
  return part.type !== 'thinking' || part.redacted !== undefined || part.signature !== undefined;
}

/** Index of the last user message that is a real turn (any content besides tool results). Thinking
 * is echoed only from there on: that is the in-flight tool loop, the one place the API needs it
 * (a tool_use must keep its preceding thinking block) and the one place it checks the blocks are
 * byte-identical to what it sent. Earlier turns' thinking is stripped by the API anyway, so
 * omitting it changes nothing the model sees, and a stale block (an older storage shape, a
 * reshaped turn, another provider's reasoning) can no longer fail the whole request. */
function currentLoopStart(messages: ChatRequest['messages']): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && m.content.some((p) => p.type !== 'tool-result')) return i;
  }
  return 0;
}

/** Parts sent only for the in-flight tool loop. Thinking, because the API strips earlier turns'
 * thinking anyway. Server tool blocks, because a saved turn can hold them only partly (a
 * programmatic web search's code_execution call whose result an older build never kept, or a
 * `caller` reference to a block that isn't there), and an earlier turn gains nothing from them:
 * the model's own prose already says what the search found. */
const loopOnly = (p: ContentPart): boolean =>
  p.type === 'thinking' || p.type === 'server-tool-call' || p.type === 'server-tool-result';

function contentBlock(part: ContentPart): Json {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text };
    case 'thinking':
      // Serialized in its original position (thinking leads an assistant turn): with thinking
      // active the API rejects a tool_use whose preceding thinking block is missing, so echoing
      // these — signature and redacted payload intact — is what keeps the tool loop alive.
      return part.redacted
        ? { type: 'redacted_thinking', data: part.redacted.data }
        : {
          type: 'thinking', thinking: part.text,
          ...(part.signature !== undefined ? { signature: part.signature } : {}),
        };
    case 'tool-call':
      return { ...(part.extra ?? {}), type: 'tool_use', id: part.toolCallId, name: part.toolName, input: part.input };
    case 'server-tool-call':
      // Copies, not the stored objects: buildBody's cache marker writes cache_control onto a
      // message's last block, and on the stored block it would leak into every later request.
      return part.block ? { ...part.block } : { type: 'server_tool_use', id: part.toolCallId, name: part.toolName, input: part.input };
    case 'server-tool-result':
      // The provider's own block, verbatim (encrypted result content included): the in-flight turn
      // is verified against what the API sent, so nothing here may be reshaped. The fallback (a
      // part saved before blocks were kept) follows the `<tool>_tool_result` naming every server
      // tool uses.
      return part.block ? { ...part.block } : { type: `${part.toolName}_tool_result`, tool_use_id: part.toolCallId, content: part.output };
    case 'tool-result':
      return {
        type: 'tool_result',
        tool_use_id: part.toolCallId,
        content: typeof part.output === 'string' ? part.output : JSON.stringify(part.output),
        ...(part.isError ? { is_error: true } : {}),
      };
    case 'file':
      // Branch on mediaType: PDFs are document blocks, images image blocks, both base64-source.
      // Anything else serializes as a text block NAMING the file — the composer's accept list
      // should make that unreachable, but a stray part from persisted history must degrade to a
      // lost attachment the model can acknowledge, never a thrown mid-request 400.
      if (part.mediaType === 'application/pdf') {
        return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: part.data } };
      }
      if (part.mediaType.startsWith('image/')) {
        return { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } };
      }
      return {
        type: 'text',
        text: `[attached file ${part.filename ?? 'unnamed'} (type ${part.mediaType}) — format not supported by this model]`,
      };
  }
}

function buildBody(modelId: string, req: ChatRequest, stream: boolean): Json {
  // req.responseSchema is deliberately ignored: this wire has no response_format, and the
  // forced-tool mechanism generateStructured uses here already constrains tool input to the
  // schema. The adapter never sets supportsResponseFormat, so the field never arrives anyway.
  // req.sampler is ignored too: current Claude models reject top_p/top_k alongside adaptive
  // thinking, and the harness's Claude routes need no sampler tuning — that block exists for
  // local/compat models, so it stops here rather than 400 every request that carries it.
  // The wire's default entry lifetime is 5m; '1h' is only serialized when asked for, so the body
  // stays byte-identical for callers that never set cacheTtl.
  const cacheCtl = req.cacheTtl === '1h' ? { ...CACHE, ttl: '1h' } : CACHE;
  const loopStart = currentLoopStart(req.messages);
  const messages = req.messages
    .map((m, i) => ({
      role: m.role,
      content: m.content.filter((p) => echoable(p) && (i >= loopStart || !loopOnly(p))).map(contentBlock),
    }))
    // A message left empty by the filter (an assistant turn that was only reasoning) would 400 on
    // its own; the API accepts the consecutive same-role turns dropping it leaves.
    .filter((m) => m.content.length > 0);
  if (req.cache) {
    // Two history breakpoints of the wire's four-breakpoint budget (tools and system below take
    // the other two). The LAST message's tail makes the growing history reusable turn to turn.
    // The PENULTIMATE message's tail exists for the block-resubmit shape: grading is patched INTO
    // the last assistant message between requests, so the tail entry misses — the penultimate
    // breakpoint, written by the previous request, still matches and saves the whole prefix.
    const mark = (index: number) => {
      const content = messages[index]?.content;
      const block = content?.[content.length - 1];
      if (block) block.cache_control = cacheCtl;
    };
    mark(messages.length - 1);
    if (messages.length >= 2) mark(messages.length - 2);
  }
  const body: Json = {
    model: modelId,
    // The wire requires max_tokens; 4096 is the harness default when the caller has no opinion.
    max_tokens: req.maxTokens ?? 4096,
    messages,
    stream,
  };
  if (req.system !== undefined) {
    body.system = [{ type: 'text', text: req.system, ...(req.cache ? { cache_control: cacheCtl } : {}) }];
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  // Effort is the ONLY thinking control sent: current Claude models run adaptive thinking by
  // default when the request has no `thinking` field, and budget_tokens is rejected with a 400 —
  // so neither is ever serialized here.
  if (req.effort !== undefined) body.output_config = { effort: req.effort };
  if (req.tools?.length) {
    const tools = req.tools.map((t) => isServerTool(t)
      ? { ...t } // provider-executed: the provider-shaped object goes to the wire verbatim (copied so a breakpoint never mutates the caller's tool)
      : { name: t.name, description: t.description, input_schema: t.inputSchema } as Json);
    // Third breakpoint: the tools tail. Tools serialize AHEAD of system on this wire, and the
    // tool set is stable across modes while the system prompt is not — so a mode switch keeps a
    // tools-prefix hit instead of missing from byte zero.
    if (req.cache) tools[tools.length - 1]!.cache_control = cacheCtl;
    body.tools = tools;
  }
  if (req.toolChoice) {
    body.tool_choice = req.toolChoice === 'auto'
      ? { type: 'auto' }
      : { type: 'tool', name: req.toolChoice.name };
  }
  return body;
}

/** A successful post() hands the caller both the response and `release`: the caller MUST call it
 * in a `finally` once it is done reading `res.body` (or `res.json()`). Releasing any earlier would
 * unwire the caller's abort signal from `ctrl` while the body is still streaming in — see the
 * comment below on why the listener has to outlive the headers. */
interface PostResult { res: Response; release: () => void }

function post(opts: AnthropicModelOptions, body: Json, signal?: AbortSignal): Promise<PostResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return withRetries(async () => {
    // Per-attempt controller so the header timeout can be cleared once headers arrive — a plain
    // AbortSignal.timeout on the fetch would kill a healthy long stream mid-body. The caller's
    // signal stays wired for the response's whole life: an abort after headers cancels body reads.
    const ctrl = new AbortController();
    const forwardAbort = () => ctrl.abort(signal!.reason);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(
      () => ctrl.abort(new LlmHttpError(PROVIDER, 408, `no response headers within ${timeoutMs}ms`)),
      timeoutMs,
    );
    try {
      const base = (opts.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
      const res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': opts.apiKey ?? process.env.ANTHROPIC_API_KEY ?? '',
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) throw await errorFromResponse(PROVIDER, res);
      return { res, release: () => signal?.removeEventListener('abort', forwardAbort) };
    } catch (e) {
      signal?.removeEventListener('abort', forwardAbort);
      // fetch wraps its signal's reason; unwrap so the timeout's retryable 408 reaches withRetries.
      throw ctrl.signal.aborted ? ctrl.signal.reason : e;
    } finally {
      clearTimeout(timer);
    }
  }, { ...opts.retry, signal });
}

function usageOf(u?: WireUsage): Usage {
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
  };
}

function mapStop(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'end_turn': case 'stop_sequence': return 'stop';
    case 'max_tokens': return 'length';
    case 'tool_use': return 'tool-calls';
    default: return 'other';
  }
}

/** Per-index state for an open content block. tool_use input arrives as string fragments and is
 * only parseable once the block stops, so it accumulates here — as do a thinking block's text and
 * signature fragments, since thinking-end promises the assembled block. */
interface OpenBlock {
  kind: 'text' | 'tool' | 'server-tool' | 'thinking';
  id: string; name: string; json: string;
  thinking: string; signature?: string; redacted?: { data: string };
  /** The raw content_block_start block for tool_use / server_tool_use, kept so the call can be
   *  echoed with every provider field it arrived with (`caller` on a programmatic call). */
  start?: Record<string, unknown>;
}

/** A result block for a server tool: web_search_tool_result, code_execution_tool_result,
 *  bash_code_execution_tool_result, web_fetch_tool_result… — every server tool's result type is
 *  `<tool>_tool_result`. The client tool's own `tool_result` never streams back, so it can't match. */
const isServerToolResult = (type: string): boolean => type.endsWith('_tool_result') && type !== 'tool_result';

/** The block's input when the wire sent no input_json_delta: a programmatic call (code execution
 *  invoking a tool) carries its input whole on content_block_start instead. */
function startInput(st: OpenBlock): unknown {
  const input = st.start?.input;
  return input !== null && typeof input === 'object' ? input : {};
}

/** The events that close one open block. Shared by content_block_stop and the truncated-stream
 * flush so a block the wire never closed reaches the loop in exactly the same shape. */
function* closeBlock(st: OpenBlock): Generator<StreamEvent> {
  if (st.kind === 'text') {
    yield { type: 'text-end', id: st.id };
  } else if (st.kind === 'thinking') {
    yield {
      type: 'thinking-end', id: st.id, text: st.thinking,
      ...(st.signature !== undefined ? { signature: st.signature } : {}),
      ...(st.redacted !== undefined ? { redacted: st.redacted } : {}),
    };
  } else {
    // A no-argument tool streams no input_json_delta at all: empty accumulation is {} (or the
    // start block's input, see startInput). Truncated/malformed JSON rides as inputError rather
    // than throwing — see parseToolArguments; a dead turn is the worse answer on every provider.
    const parsed = st.json === '' ? { input: startInput(st) } : parseToolArguments(st.json);
    if (st.kind === 'tool') {
      const { type: _t, id: _i, name: _n, input: _in, ...rest } = st.start ?? {};
      yield {
        type: 'tool-call', toolCallId: st.id, toolName: st.name, ...parsed,
        ...(Object.keys(rest).length ? { extra: rest } : {}),
      };
    } else {
      yield {
        type: 'server-tool-call', toolCallId: st.id, toolName: st.name, input: parsed.input,
        ...(st.start ? { block: { ...st.start, input: parsed.input } } : {}),
      };
    }
  }
}

export function anthropicModel(opts: AnthropicModelOptions): ChatModel {
  return {
    async generate(req: ChatRequest): Promise<GenerateResult> {
      const { res, release } = await post(opts, buildBody(opts.modelId, req, false), req.signal);
      try {
        const msg = await res.json() as {
          content?: WireBlock[];
          stop_reason?: string | null;
          usage?: WireUsage;
        };
        let text = '';
        const toolCalls: ToolCallPart[] = [];
        const thinking: ThinkingPart[] = [];
        for (const block of msg.content ?? []) {
          if (block.type === 'text') text += block.text;
          else if (block.type === 'tool_use') {
            toolCalls.push({ type: 'tool-call', toolCallId: block.id, toolName: block.name, input: block.input });
          } else if (block.type === 'thinking') {
            // Kept out of `text`: one-shot callers read prose, and reasoning leaking into a graded
            // answer or a generated card would be a correctness bug, not a display nit.
            thinking.push({
              type: 'thinking', text: block.thinking,
              ...(block.signature !== undefined ? { signature: block.signature } : {}),
            });
          } else if (block.type === 'redacted_thinking') {
            thinking.push({ type: 'thinking', text: '', redacted: { data: block.data } });
          }
          // server_tool_use / web_search_tool_result are provider-side artifacts; the one-shot
          // generate() callers never request server tools, so they are ignored here.
        }
        return {
          text, toolCalls,
          ...(thinking.length ? { thinking } : {}),
          usage: usageOf(msg.usage), finishReason: mapStop(msg.stop_reason),
        };
      } finally {
        release();
      }
    },

    async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
      const { res, release } = await post(opts, buildBody(opts.modelId, req, true), req.signal);
      try {
        if (!res.body) throw new LlmHttpError(PROVIDER, res.status, 'response had no body');
        const usage = zeroUsage();
        let stopReason: string | null | undefined;
        const blocks = new Map<number, OpenBlock>();
        const serverToolNames = new Map<string, string>();

        for await (const frame of sseFrames(res.body)) {
          let ev: WireEvent;
          try {
            ev = JSON.parse(frame.data) as WireEvent;
          } catch {
            // A proxy keepalive or an HTML error page can ride the SSE channel as a non-JSON
            // frame; throwing here would kill the whole turn over a frame that carries no signal.
            console.error('anthropic: skipping non-JSON SSE frame:', frame.data.slice(0, 200));
            continue;
          }
          switch (ev.type) {
            case 'message_start': {
              const u = usageOf(ev.message?.usage);
              usage.inputTokens = u.inputTokens;
              usage.cacheReadTokens = u.cacheReadTokens;
              usage.cacheWriteTokens = u.cacheWriteTokens;
              break;
            }
            case 'content_block_start': {
              const block = ev.content_block;
              if (block.type === 'text') {
                const id = String(ev.index);
                blocks.set(ev.index, { kind: 'text', id, name: '', json: '', thinking: '' });
                yield { type: 'text-start', id };
              } else if (block.type === 'thinking') {
                const id = String(ev.index);
                blocks.set(ev.index, { kind: 'thinking', id, name: '', json: '', thinking: '' });
                yield { type: 'thinking-start', id };
              } else if (block.type === 'redacted_thinking') {
                // Opaque and whole on arrival: start/end bracket it anyway so downstream sees the
                // one thinking shape, with the payload riding thinking-end's `redacted`.
                const id = String(ev.index);
                blocks.set(ev.index, {
                  kind: 'thinking', id, name: '', json: '', thinking: '', redacted: { data: block.data },
                });
                yield { type: 'thinking-start', id };
              } else if (block.type === 'tool_use') {
                blocks.set(ev.index, {
                  kind: 'tool', id: block.id, name: block.name, json: '', thinking: '',
                  start: { ...(block as unknown as Record<string, unknown>) },
                });
                yield { type: 'tool-input-start', toolCallId: block.id, toolName: block.name };
              } else if (block.type === 'server_tool_use') {
                // Buffered silently: a provider-executed call is announced whole at block stop.
                blocks.set(ev.index, {
                  kind: 'server-tool', id: block.id, name: block.name, json: '', thinking: '',
                  start: { ...(block as unknown as Record<string, unknown>) },
                });
                serverToolNames.set(block.id, block.name);
              } else if (isServerToolResult(block.type)) {
                // Arrives whole. Kept verbatim (`block`): the in-flight turn is echoed back to the
                // API exactly as sent, and a code_execution_tool_result dropped here left its
                // call unanswered and the turn reshaped ("thinking blocks … cannot be modified").
                const raw = block as unknown as Record<string, unknown> & { tool_use_id: string; content?: unknown };
                yield {
                  type: 'server-tool-result',
                  toolCallId: raw.tool_use_id,
                  toolName: serverToolNames.get(raw.tool_use_id) ?? block.type.slice(0, -'_tool_result'.length),
                  output: raw.content,
                  block: { ...raw },
                };
              } else {
                // A block type this adapter doesn't know. Said out loud: it can't be echoed, so a
                // turn that needs it back will fail, and the log names why.
                console.error(`anthropic: unhandled content block type '${(block as { type: string }).type}'`);
              }
              break;
            }
            case 'content_block_delta': {
              const st = blocks.get(ev.index);
              if (!st) break;
              if (ev.delta.type === 'text_delta') {
                yield { type: 'text-delta', id: st.id, text: ev.delta.text };
              } else if (ev.delta.type === 'thinking_delta') {
                st.thinking += ev.delta.thinking;
                yield { type: 'thinking-delta', id: st.id, text: ev.delta.thinking };
              } else if (ev.delta.type === 'signature_delta') {
                // Accumulated silently: the signature is echo plumbing, not display, and it is
                // announced whole on thinking-end.
                st.signature = (st.signature ?? '') + ev.delta.signature;
              } else if (ev.delta.type === 'input_json_delta') {
                st.json += ev.delta.partial_json;
                if (st.kind === 'tool') yield { type: 'tool-input-delta', toolCallId: st.id, delta: ev.delta.partial_json };
              }
              break;
            }
            case 'content_block_stop': {
              const st = blocks.get(ev.index);
              if (!st) break;
              blocks.delete(ev.index);
              yield* closeBlock(st);
              break;
            }
            case 'message_delta': {
              if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
              if (ev.usage?.output_tokens !== undefined) usage.outputTokens = ev.usage.output_tokens;
              break;
            }
            case 'message_stop':
              yield { type: 'finish', reason: mapStop(stopReason), usage };
              return;
            case 'ping':
              break;
            case 'error': {
              // Mid-stream fault: the HTTP status was already 200, so a status is reconstructed —
              // overloaded_error is the streaming face of HTTP 529; anything else reports as 500.
              const status = ev.error?.type === 'overloaded_error' ? 529 : 500;
              throw new LlmHttpError(PROVIDER, status, ev.error?.message ?? 'stream error');
            }
          }
        }
        // Only reachable when the body ended without message_stop — undici throws on a truly
        // premature close, so this is an intermediary (proxy, or a baseUrl shim) ending the
        // response cleanly mid-turn. The generator used to just return: open text, assembled tool
        // calls and usage vanished and the turn read as a clean short answer. Flush them and
        // finish as 'other' — the terminator never arrived, so a stop_reason from message_delta is
        // not completeness this adapter can vouch for, and 'other' is the one member of the union
        // that asserts nothing about how the turn ended. Nothing downstream branches on it
        // (wire.ts's closing guarantee keys on whether parts were produced, not on the reason), so
        // the stderr line below is the loud channel here; the flush is what makes the partial turn
        // reach the learner at all.
        console.error('anthropic: SSE stream ended without message_stop; flushing a partial turn');
        for (const [, st] of [...blocks].sort(([a], [b]) => a - b)) yield* closeBlock(st);
        yield { type: 'finish', reason: 'other', usage };
      } finally {
        release();
      }
    },
  };
}
