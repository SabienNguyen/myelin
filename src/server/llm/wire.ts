// Wire layer (own-harness phase C): translates first-party loop events into the exact UIMessage
// stream chunks the existing client consumes. THE LOAD-BEARING CONSTRAINT: the client's bundled
// ai@6 validates every SSE chunk against a STRICT zod union (unknown chunk types AND unknown
// fields are rejected), so every chunk emitted here carries only fields that schema allows —
// see "The wire contract, pinned" in docs/superpowers/specs/2026-07-30-own-harness-design.md.
import { BLOCK_TOOLS, BLOCK_TOOL_NAMES } from '../../shared/blocks.js';
import { UI_TOOLS } from '../../shared/uiTools.js';
import type { LoopEvent } from './loop.js';
import type { ChatMessage, ContentPart, FinishReason } from './types.js';
import {
  getToolName, isToolUIPart, PROVIDER_TURN,
  type UIMessage, type UIPart,
} from '../../shared/uiMessages.js';
import {
  generateMessageId, MessageAssembler, turnFailed, type UiChunk, type UiFinishReason,
} from '../../shared/uiMessageReducer.js';

// Message assembly and the chunk vocabulary moved to src/shared/uiMessageReducer.ts (phase E1)
// so the client's chatCore drives the identical reducer; re-exported here so the server surface
// (src/server/llm/index.ts) is unchanged.
export { generateMessageId, type UiChunk, type UiFinishReason };

// Headers the client's transport expects on a UIMessage stream response, byte for byte.
const UI_STREAM_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-vercel-ai-ui-message-stream': 'v1',
  'x-accel-buffering': 'no',
} as const;

function mapFinishReason(reason: FinishReason): UiFinishReason {
  // First-party FinishReason values are all valid wire values verbatim.
  return reason;
}

export interface UiStreamWriter {
  /** Emit a raw chunk: the pre-model tool-output-available grading writes, the transient
   * data-guardrail warning — anything the loop does not produce itself. */
  write(chunk: UiChunk): void;
  /** Translate a first-party loop event into its wire chunk. The loop's per-step 'finish'
   * event emits nothing — it only records the finishReason for the single stream-level
   * 'finish' chunk written at close. */
  forward(event: LoopEvent): void;
}

export interface CreateUiStreamOptions {
  /** The incoming history. Decides message-id continuity: the outgoing 'start' chunk carries
   * the LAST message's id iff that message is an assistant message (block resubmit — the
   * client continues it in place), else a freshly generated id. */
  originalMessages: UIMessage[];
  /** The turn body. May forward events from SEVERAL sequential loop runs (the guardrail retry
   * merges two runs into one HTTP stream); 'start' is emitted once before it begins and
   * 'finish' once after it settles, never per run. A throw becomes an 'error' chunk via
   * onError — the response stays a 200 and the stream still terminates cleanly.
   *
   * The second argument aborts when the client is gone — the HTTP request's own signal fired or
   * the response stream was cancelled. Thread it into runLoop/generate so the in-flight provider
   * request is cancelled too, instead of streaming tokens nobody will see. An execute that throws
   * BECAUSE of that abort produces no error chunk (there is no one to show it to); onEnd still
   * fires so the partial turn persists. */
  execute: (writer: UiStreamWriter, signal: AbortSignal) => Promise<void>;
  /** Upstream abort — pass the HTTP request's `signal` here so a client disconnect detected by
   * the server runtime propagates into execute's signal. */
  signal?: AbortSignal;
  /** Fires after the stream closes with the full final history (originals plus the assembled
   * assistant message, merged into the continued message on a resubmit) — the server-side
   * saveThread hook. */
  onEnd?: (result: { messages: UIMessage[]; responseMessage: UIMessage }) => void;
  /** Maps an execute() throw to the errorText the client shows, and to the text note the turn
   * closes on. Defaults to the message. */
  onError?: (error: unknown) => string;
  /** The note a turn closes on when it ends having produced NOTHING the learner can see — no
   * text, no block — and did not throw. See the closing guarantee in createUiStream. */
  emptyText?: string;
  /** Given the abort reason, the note an ABORTED turn closes on — or undefined to stay silent,
   * which is the default and the right answer for the learner's own Stop or a superseding send.
   * A stalled provider killed by an idle watchdog is the case that needs words. */
  abortText?: (reason: unknown) => string | undefined;
}

export function createUiStream(opts: CreateUiStreamOptions): Response {
  const last = opts.originalMessages[opts.originalMessages.length - 1];
  const messageId = last?.role === 'assistant' ? last.id : generateMessageId();
  const assembler = new MessageAssembler(opts.originalMessages, messageId);
  // How many parts the assembler was SEEDED with. On a block resubmit it clones the assistant
  // message being continued, so message.parts already holds the previous turn's text and block
  // before this turn has emitted anything — see producedSomething below.
  const seededParts = assembler.message.parts.length;
  const onError = opts.onError ?? ((e: unknown) => (e instanceof Error ? e.message : String(e)));
  const emptyText = opts.emptyText
    ?? 'The model returned nothing for this turn. Nothing was lost — send again to retry.';
  const encoder = new TextEncoder();
  let finishReason: UiFinishReason | undefined;

  // The signal execute() receives: fired by the upstream request signal (server runtime noticed
  // the disconnect) OR by the ReadableStream's cancel (the consumer let go of the body). Either
  // way the client is gone, and the provider request downstream should stop.
  const abort = new AbortController();
  const linkUpstream = () => abort.abort(opts.signal!.reason);
  if (opts.signal?.aborted) abort.abort(opts.signal.reason);
  else opts.signal?.addEventListener('abort', linkUpstream, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    cancel(reason) {
      abort.abort(reason);
    },
    start(controller) {
      const emit = (chunk: UiChunk) => {
        assembler.apply(chunk);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      };
      const writer: UiStreamWriter = {
        write: emit,
        forward(event) {
          switch (event.type) {
            case 'step-start': return emit({ type: 'start-step' });
            case 'step-finish': return emit({ type: 'finish-step' });
            case 'text-start': return emit({ type: 'text-start', id: event.id });
            case 'text-delta': return emit({ type: 'text-delta', id: event.id, delta: event.text });
            case 'text-end': return emit({ type: 'text-end', id: event.id });
            case 'thinking-start': return emit({ type: 'reasoning-start', id: event.id });
            case 'thinking-delta': return emit({ type: 'reasoning-delta', id: event.id, delta: event.text });
            case 'thinking-end': {
              // The assembled text is dropped (the reducer accumulated the deltas); what must
              // survive the round trip is the echo plumbing — signature / redacted payload —
              // which rides providerMetadata for uiMessagesToChatMessages to read back.
              const meta: Record<string, unknown> = {};
              if (event.signature !== undefined) meta.signature = event.signature;
              if (event.redacted !== undefined) meta.redactedData = event.redacted.data;
              return emit({
                type: 'reasoning-end', id: event.id,
                ...(Object.keys(meta).length ? { providerMetadata: meta } : {}),
              });
            }
            case 'tool-input-start':
              return emit({ type: 'tool-input-start', toolCallId: event.toolCallId, toolName: event.toolName });
            case 'tool-input-delta':
              return emit({ type: 'tool-input-delta', toolCallId: event.toolCallId, inputTextDelta: event.delta });
            case 'tool-call': {
              // Validate a BLOCK's args here, where the input is COMPLETE. (Never on
              // tool-input-delta: a streaming input is partial by definition and would fail every
              // schema mid-flight.) The loop used to forward raw model args straight to the
              // client, so a `speak` with no `lang` threw out of pickVoice and white-screened the
              // page. Checked against 38 real block inputs from
              // live sessions: only genuinely broken ones fail.
              emit({
                type: 'tool-input-available',
                toolCallId: event.toolCallId, toolName: event.toolName, input: event.input,
              });
              // UI tools render components too — `speak` is one, and a `speak` with no `lang`
              // is precisely the crash this exists to stop, so both registries are checked.
              const schema = (BLOCK_TOOL_NAMES as readonly string[]).includes(event.toolName)
                ? BLOCK_TOOLS[event.toolName as keyof typeof BLOCK_TOOLS].input
                : (UI_TOOLS as Record<string, { input?: { safeParse: (v: unknown) => any } }>)[event.toolName]?.input;
              if (schema) {
                const parsed = schema.safeParse(event.input);
                if (!parsed.success) {
                  // The part is emitted FIRST and errored second on purpose: the assembler can
                  // only attach output to a part it already holds ("no tool part for toolCallId").
                  // The learner gets an honest broken card instead of a blank screen.
                  const why = parsed.error.issues
                    .map((i: { path: (string | number)[]; message: string }) => `${i.path.join('.') || 'input'}: ${i.message}`)
                    .slice(0, 3).join('; ');
                  console.error(`[block-args] ${event.toolName} rejected — ${why}`);
                  emit({
                    type: 'tool-output-error', toolCallId: event.toolCallId,
                    errorText: `this ${event.toolName} arrived malformed (${why}) — it cannot be answered`,
                  });
                }
              }
              return;
            }
            case 'server-tool-call':
              return emit({
                type: 'tool-input-available',
                toolCallId: event.toolCallId, toolName: event.toolName, input: event.input,
                providerExecuted: true,
              });
            case 'server-tool-result':
              return emit({
                type: 'tool-output-available',
                toolCallId: event.toolCallId, output: event.output, providerExecuted: true,
              });
            case 'step-content':
              // The step's exact provider-facing content (raw blocks, arrival order), persisted as
              // a hidden data part so a block resubmit can resume the in-flight turn byte for byte.
              // UI parts can't carry it: a code_execution result arrives after the web_search it
              // ran, so one-part-per-tool reorders the blocks. Never displayed.
              return emit({ type: `data-${PROVIDER_TURN}`, data: { content: event.content } });
            case 'tool-result':
              return emit(event.isError
                ? {
                  type: 'tool-output-error', toolCallId: event.toolCallId,
                  errorText: typeof event.output === 'string' ? event.output : JSON.stringify(event.output),
                }
                : { type: 'tool-output-available', toolCallId: event.toolCallId, output: event.output });
            case 'finish':
              finishReason = mapFinishReason(event.reason);
              return;
          }
        },
      };
      // 'start' opens the stream immediately so the client flips to "running" before any slow
      // turn work (grading, bootstrap) begins inside execute.
      emit({ type: 'start', messageId });
      // THE CLOSING GUARANTEE: a turn never ends silently.
      //
      // The 'error' chunk alone does not survive: the reducer drops it (uiMessageReducer's
      // `case 'error'`), so it is live UI only — reload the thread and the failed turn is simply
      // gone, leaving the learner's own message with nothing after it. A turn that produced no
      // text and no block is the same hole reached without an exception.
      //
      // So whatever happened, the assistant message ends on a TEXT PART saying so. It rides the
      // normal text chunks, which means it persists through the assembler into onEnd's
      // saveThread exactly like any other prose, and reads as the tutor speaking rather than as
      // a bubble that disappears.
      const closeWith = (text: string) => {
        const id = generateMessageId();
        // Assembled first, enqueued best-effort: a turn ended by the idle watchdog has already
        // had its reader cancelled, so the enqueue throws while the note still has to reach the
        // saved thread. Splitting them is what makes the note survive a client that is gone.
        for (const chunk of [
          { type: 'text-start', id },
          { type: 'text-delta', id, delta: text },
          { type: 'text-end', id },
        ] as UiChunk[]) {
          assembler.apply(chunk);
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          } catch { /* client gone; onEnd below still persists the note */ }
        }
      };
      // Anything the learner can actually see, counting only what THIS turn appended. Judging the
      // whole message made the guarantee dead on every grading turn: the seeded block tool part
      // answered producedSomething before the model had said a word, so a resubmit that came back
      // empty ended silently — the exact hole, on the most common turn in the app. A count is the
      // right test rather than a compare of parts: the pre-model grading write PATCHES the seeded
      // block part in place (session.ts) and pushes nothing, which is not new content, and the
      // reducer only ever appends. Reasoning and step markers do not count either: a turn whose
      // only output was thinking is a silent turn from where they sit.
      const producedSomething = () => assembler.message.parts.slice(seededParts).some(
        (p) => (p.type === 'text' && p.text.trim() !== '') || isToolUIPart(p),
      );
      void (async () => {
        try {
          await opts.execute(writer, abort.signal);
          // An empty turn is a failed turn, and says so in its finish reason as well as its note:
          // with a plain 'stop' the client took the note for an answer — it offered "check my
          // understanding" of "returned nothing", and a graded block's auto-resubmit could loop on
          // a model that keeps returning nothing.
          if (!abort.signal.aborted && !producedSomething()) {
            closeWith(emptyText);
            finishReason = 'error';
          }
        } catch (e) {
          // No error chunk on an aborted turn: the client is gone, and were it somehow still
          // reading, "aborted" is not a turn failure worth an error bubble. The closing note is
          // withheld for the same reason, and because an abort is usually the learner's own Stop
          // or a superseding send — neither is a failure to report.
          if (abort.signal.aborted) {
            // Aborts are silent by default — Stop and a superseding send need no words. The one
            // that does is a stall the watchdog ended, which abortText recognizes by reason.
            const note = opts.abortText?.(abort.signal.reason);
            if (note !== undefined && !producedSomething()) {
              closeWith(note);
              finishReason = 'error'; // a stall the watchdog ended is a failure, as above
            }
          } else {
            closeWith(onError(e));
            // No 'error' chunk beside the note: the client renders one as an ⚠ bubble UNDER the
            // message's own parts, so emitting both showed the learner the same sentence twice.
            // The finish reason carries the failure instead — it is what the client needs the
            // error state for (blocking the auto-resubmit of a graded block, which would
            // otherwise retry a failing turn in a loop). The 'error' chunk stays the signal for
            // failures with no stream to write into: an HTTP refusal, a dead fetch, a dropped
            // connection — see the client's consumeChatStream.
            finishReason = 'error';
          }
        }
        try {
          emit({ type: 'finish', ...(finishReason !== undefined ? { finishReason } : {}) });
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        } catch { /* client disconnected mid-stream — persistence below still happens */ }
        opts.signal?.removeEventListener('abort', linkUpstream);
        opts.onEnd?.({ messages: assembler.finalMessages(), responseMessage: assembler.message });
      })();
    },
  });

  return new Response(stream, { headers: UI_STREAM_HEADERS });
}

/** The echo plumbing on a persisted reasoning part. This wire writes FLAT keys
 * ({ signature } / { redactedData }), but history saved by the ai@6 stack this module replaced
 * nests them per provider ({ anthropic: { signature } }). Reading only the flat shape dropped
 * every older signature, and the Anthropic API then rejected the whole next turn with
 * "thinking.signature: Field required". Flat wins when both are present. */
export function echoMetadata(meta: Record<string, unknown> | undefined): { signature?: string; redactedData?: string } {
  const nested = meta?.anthropic !== null && typeof meta?.anthropic === 'object'
    ? meta.anthropic as Record<string, unknown> : {};
  const pick = (key: string) => {
    const flat = meta?.[key];
    if (typeof flat === 'string') return flat;
    const old = nested[key];
    return typeof old === 'string' ? old : undefined;
  };
  const signature = pick('signature');
  const redactedData = pick('redactedData');
  return {
    ...(signature !== undefined ? { signature } : {}),
    ...(redactedData !== undefined ? { redactedData } : {}),
  };
}

/** The result replayed for a tool call that never got one (see the flush in uiMessagesToChatMessages). */
export const UNANSWERED = { skipped: true, note: 'The learner did not answer this and moved on.' };

/** A step's recorded provider content (the `data-provider-turn` part the loop's step-content event
 * became), or undefined when the step has none or it doesn't have the shape this wire wrote. A
 * malformed record falls back to rebuilding from parts rather than sending junk. */
const CONTENT_TYPES = new Set(['text', 'thinking', 'tool-call', 'server-tool-call', 'server-tool-result']);
function providerTurnContent(block: UIPart[]): ContentPart[] | undefined {
  const part = block.find((p) => p.type === `data-${PROVIDER_TURN}`) as { data?: { content?: unknown } } | undefined;
  const content = part?.data?.content;
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const ok = content.every((c) => c !== null && typeof c === 'object' && CONTENT_TYPES.has((c as { type?: unknown }).type as string));
  return ok ? structuredClone(content) as ContentPart[] : undefined;
}

/** History saved by the ai@6 stack stores MCP (Engram) calls as `{ type: 'dynamic-tool',
 * toolName, … }` rather than `tool-<name>`. Unconverted, every such call and its result vanished
 * from the replay, which hid the model's own reads from it and split the thinking that preceded
 * each call into a reshaped turn the Anthropic API rejects. Read as the tool part it always was. */
function fromLegacyDynamicTool(part: UIPart): UIPart {
  const legacy = part as unknown as { type: string; toolName?: unknown };
  if (legacy.type !== 'dynamic-tool' || typeof legacy.toolName !== 'string') return part;
  const { toolName, ...rest } = legacy;
  return { ...rest, type: `tool-${toolName}` } as unknown as UIPart;
}

/** First-party replacement for the SDK's convertToModelMessages, matched to how session.ts
 * uses it: text parts become text, reasoning parts become thinking parts (signature restored
 * from providerMetadata), tool parts with results become assistant tool-call plus user
 * tool-result pairs, and step-start parts split an assistant message so each step's calls
 * are grouped with THEIR results (the transcript shape both provider wires demand).
 *
 * Deliberate narrowings against the SDK version:
 * - system messages throw: the system prompt rides ChatRequest.system, and silently dropping
 *   one from a transcript would change the prompt.
 * - provider-executed tool parts become server-tool-call/server-tool-result parts in place, on
 *   the assistant side: only the Anthropic wire serializes them (as server_tool_use plus
 *   web_search_tool_result, verbatim); the OpenAI-compatible wires skip them, and the model's own
 *   prose keeps what it learned.
 * - data-* parts, step-start markers, and never-completed (input-streaming) calls are skipped.
 *   A paused block tool (input-available) keeps its tool-call; the resubmit supplies the result.
 * - file parts convert on USER messages only (attachments ride the request direction); a file
 *   part on an assistant message has no producer in this app and is ignored. */
export function uiMessagesToChatMessages(messages: UIMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  // Everything after the last user message is the in-flight turn (a block resubmit continues it).
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  for (const [index, msg] of messages.entries()) {
    const inFlight = index > lastUser;
    switch (msg.role) {
      case 'system':
        throw new Error('system messages ride ChatRequest.system, not the transcript');
      case 'user': {
        const content: ContentPart[] = [];
        for (const part of msg.parts) {
          if (part.type === 'text') {
            content.push({ type: 'text', text: part.text });
          } else if (part.type === 'file') {
            // The UI part carries a data: URL; the wire part wants bare base64 plus mediaType —
            // both read from the URL itself (the prefix is what the encoder actually wrote; the
            // part's mediaType field is display metadata). A non-data: URL or malformed prefix
            // is SKIPPED with a console.error: history read back from disk must degrade to a
            // lost attachment, never kill the turn.
            const parsed = /^data:([^;,]+);base64,(.*)$/s.exec(part.url);
            if (!parsed) {
              console.error(`uiMessagesToChatMessages: unparseable file-part URL on message ${msg.id}`
                + ` (${part.filename ?? part.mediaType}) — attachment dropped`);
              continue;
            }
            content.push({
              type: 'file', mediaType: parsed[1]!, data: parsed[2]!,
              ...(part.filename !== undefined ? { filename: part.filename } : {}),
            });
          }
        }
        if (content.length) out.push({ role: 'user', content });
        break;
      }
      case 'assistant': {
        // A failed turn that is ONLY its closing note ("The tutor hit an error…") stays on screen
        // but is not the tutor speaking: replayed, it reads to the model as its own earlier
        // answer, and a run of retries stacks the same error text into every later prompt. A
        // failed message that also holds real work (a block, tool calls) keeps all of it.
        if (turnFailed(msg) && msg.parts.every((p) => p.type === 'text' || p.type === 'step-start')) break;
        // A failed turn that did real work keeps it, minus its closing note: the note is always
        // the message's last part (wire.ts closeWith appends it), and it isn't the tutor speaking.
        const lastPart = msg.parts.at(-1);
        const parts = turnFailed(msg) && lastPart?.type === 'text' ? msg.parts.slice(0, -1) : msg.parts;
        let block: UIPart[] = [];
        const flush = () => {
          if (block.length === 0) return;
          const calls: ContentPart[] = [];
          const results: ContentPart[] = [];
          for (const part of block) {
            if (part.type === 'text') {
              calls.push({ type: 'text', text: part.text });
            } else if (part.type === 'reasoning') {
              // Back to a ThinkingPart, in position: reasoning sits before its step's tool call
              // in parts order, and the Anthropic wire rejects a resubmitted tool_use whose
              // preceding thinking block is missing while thinking is active. Mapped even with
              // empty text — a display-omitted block still carries a signature to echo.
              const { signature, redactedData } = echoMetadata(part.providerMetadata);
              calls.push({
                type: 'thinking', text: part.text,
                ...(signature !== undefined ? { signature } : {}),
                ...(redactedData !== undefined ? { redacted: { data: redactedData } } : {}),
              });
            } else if (isToolUIPart(part) && part.providerExecuted === true) {
              // A server tool (web search) goes back IN PLACE as the provider's own call+result
              // pair, inside the assistant turn: a block resubmit continues the in-flight turn,
              // and the API checks that turn's thinking against the exact block sequence it sent.
              // A call with no result yet (still streaming, or cut) has nothing valid to echo.
              if (part.state !== 'output-available') continue;
              const toolName = getToolName(part);
              calls.push({ type: 'server-tool-call', toolCallId: part.toolCallId, toolName, input: part.input });
              calls.push({ type: 'server-tool-result', toolCallId: part.toolCallId, toolName, output: part.output });
            } else if (isToolUIPart(part)) {
              if (part.state === 'input-streaming') continue;
              const toolName = getToolName(part);
              calls.push({ type: 'tool-call', toolCallId: part.toolCallId, toolName, input: part.input });
              if (part.state === 'output-available') {
                results.push({ type: 'tool-result', toolCallId: part.toolCallId, toolName, output: part.output });
              } else if (part.state === 'output-error') {
                results.push({
                  type: 'tool-result', toolCallId: part.toolCallId, toolName,
                  output: part.errorText ?? 'unknown error', isError: true,
                });
              } else if (!inFlight) {
                // A call in an EARLIER turn that never got a result: a block the learner left
                // unanswered and moved on from, or a turn stopped while a block waited. The API
                // refuses a tool_use with no tool_result after it, and since the call is stored,
                // every later turn in the thread failed the same way. Answer it as skipped, which
                // is also the truth the tutor should see. (In the in-flight turn a paused block
                // stays open: the resubmit supplies its answer.)
                results.push({ type: 'tool-result', toolCallId: part.toolCallId, toolName, output: UNANSWERED });
              }
            }
          }
          // The in-flight turn resumes from the step's recorded provider content when it has one:
          // the exact blocks, in the order the provider sent them (see PROVIDER_TURN). The parts
          // above are a display model and can't reproduce that order; results still come from the
          // tool parts, because a block resubmit writes the learner's answer there.
          const exact = inFlight ? providerTurnContent(block) : undefined;
          const sent = exact ?? calls;
          if (sent.length) out.push({ role: 'assistant', content: sent });
          if (results.length) out.push({ role: 'user', content: results });
          block = [];
        };
        for (const part of parts) {
          if (part.type === 'step-start') flush();
          else block.push(fromLegacyDynamicTool(part));
        }
        flush();
        break;
      }
    }
  }
  return out;
}
