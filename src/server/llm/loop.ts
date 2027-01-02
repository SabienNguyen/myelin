// The tool loop the harness owns: call → execute → append → continue. This is where the
// block-pause semantics live (external tools halt the run) and where rails mode, guardrail
// hooks, and context assembly plug in later.
import {
  zeroUsage,
  type ChatMessage, type ChatModel, type ContentPart, type ServerTool, type StreamEvent,
  type ToolCallPart, type ToolDecl, type Usage,
} from './types.js';

export type LoopTool = ToolDecl & {
  /** Absent means external (block tools): the loop halts after the assistant's call so an outer
   * layer — the client, for block tools — supplies the result on resubmit. */
  execute?: (input: unknown) => Promise<unknown>;
  /** Safe to run concurrently with other parallel-safe tools in the same step — set it ONLY on
   * tools that never write the vault (or anything else): reads can interleave, writes cannot.
   * Absent/false preserves strict sequencing, so a tool that mutates state costs nothing to leave
   * unmarked. */
  parallel?: boolean;
};

export type LoopEvent =
  | StreamEvent
  | { type: 'step-start' | 'step-finish' }
  // A step's exact assistant content (raw provider blocks, arrival order), emitted when it holds
  // something only an exact echo can resume: thinking, a server tool, or provider call fields. The
  // wire persists it so a block resubmit resumes the in-flight turn as the provider sent it.
  | { type: 'step-content'; content: ContentPart[] }
  // Emitted as each loop-executed tool settles, so the wire layer can round-trip the output to
  // the client's already-rendered tool part (the provider stream itself never carries results).
  | { type: 'tool-result'; toolCallId: string; toolName: string; output: unknown; isError?: boolean };

export interface RunLoopOptions {
  model: ChatModel;
  system?: string;
  messages: ChatMessage[];
  tools: LoopTool[];
  /** Provider-executed tools (e.g. Anthropic web search), forwarded to the model verbatim.
   * They run inside the provider's own turn — never executed or halted on here. */
  serverTools?: ServerTool[];
  maxSteps: number;
  cache?: boolean;
  /** Passed through to every model request; see ChatRequest.cacheTtl. */
  cacheTtl?: '5m' | '1h';
  /** Caller abort (client disconnect, supersession): forwarded into every model request — an
   * abort cancels the in-flight provider call — and checked between steps and before tool
   * execution, so an abandoned run stops burning tokens and tool side effects. */
  signal?: AbortSignal;
  onEvent?: (e: LoopEvent) => void;
  /** Fires after every step with the running total so far. A step's model call can throw (a
   * provider error, an abort) AFTER usage for that step already landed on the wire but BEFORE
   * runLoop returns — session.ts's usage ledger needs that spend recorded even when the turn
   * never reaches a normal return, so it tracks this instead of only reading the final result. */
  onUsage?: (usage: Usage) => void;
}

export interface LoopStep {
  toolCalls: ToolCallPart[];
  text: string;
}

export interface LoopResult {
  /** Full transcript: the input messages plus everything the loop appended. */
  messages: ChatMessage[];
  steps: LoopStep[];
  usage: Usage;
  stopReason: 'end' | 'external-tool' | 'max-steps';
}

export async function runLoop(opts: RunLoopOptions): Promise<LoopResult> {
  const messages = [...opts.messages];
  const steps: LoopStep[] = [];
  const usage = zeroUsage();
  // The wire sees plain declarations; execute stays loop-side.
  const decls: (ToolDecl | ServerTool)[] = [
    ...opts.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    ...(opts.serverTools ?? []),
  ];
  const byName = new Map(opts.tools.map((t) => [t.name, t]));
  let stopReason: LoopResult['stopReason'] = 'max-steps';

  for (let step = 0; step < opts.maxSteps; step++) {
    opts.signal?.throwIfAborted();
    opts.onEvent?.({ type: 'step-start' });
    let text = '';
    // The step's assistant content IN ARRIVAL ORDER. One Anthropic response with web search runs
    // thinking, server_tool_use, its result, more thinking, another search, then a client tool_use;
    // the API checks the in-flight turn's thinking against exactly that sequence, so regrouping
    // (all thinking, then text, then calls) or dropping the server blocks made the next step 400
    // with "thinking blocks in the latest assistant message cannot be modified". Content blocks
    // never overlap on any wire, so the order blocks start in is the order they belong in.
    const ordered: ContentPart[] = [];
    const textBlocks = new Map<string, { type: 'text'; text: string }>();
    const toolCalls: ToolCallPart[] = [];
    for await (const ev of opts.model.stream({
      system: opts.system,
      messages,
      tools: decls.length ? decls : undefined,
      cache: opts.cache,
      cacheTtl: opts.cacheTtl,
      signal: opts.signal,
    })) {
      opts.onEvent?.(ev);
      if (ev.type === 'text-start') {
        const block = { type: 'text' as const, text: '' };
        textBlocks.set(ev.id, block);
        ordered.push(block);
      } else if (ev.type === 'text-delta') {
        text += ev.text;
        let block = textBlocks.get(ev.id);
        if (!block) { // a wire that streamed text without opening the block first
          block = { type: 'text', text: '' };
          textBlocks.set(ev.id, block);
          ordered.push(block);
        }
        block.text += ev.text;
      } else if (ev.type === 'thinking-end') {
        // thinking-end carries the assembled block (text+signature, or the redacted payload), so
        // no delta re-accumulation here. Collected even when empty: a signature with no visible
        // text (display-omitted thinking) must still round-trip.
        ordered.push({
          type: 'thinking', text: ev.text,
          ...(ev.signature !== undefined ? { signature: ev.signature } : {}),
          ...(ev.redacted !== undefined ? { redacted: ev.redacted } : {}),
        });
      } else if (ev.type === 'tool-call') {
        const call: ToolCallPart = {
          type: 'tool-call', toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.input,
          ...(ev.inputError !== undefined ? { inputError: ev.inputError } : {}),
          ...(ev.extra !== undefined ? { extra: ev.extra } : {}),
        };
        toolCalls.push(call);
        ordered.push(call);
      } else if (ev.type === 'server-tool-call') {
        ordered.push({
          type: 'server-tool-call', toolCallId: ev.toolCallId, toolName: ev.toolName, input: ev.input,
          ...(ev.block !== undefined ? { block: ev.block } : {}),
        });
      } else if (ev.type === 'server-tool-result') {
        ordered.push({
          type: 'server-tool-result', toolCallId: ev.toolCallId, toolName: ev.toolName, output: ev.output,
          ...(ev.block !== undefined ? { block: ev.block } : {}),
        });
      } else if (ev.type === 'finish') {
        usage.inputTokens += ev.usage.inputTokens;
        usage.outputTokens += ev.usage.outputTokens;
        usage.cacheReadTokens += ev.usage.cacheReadTokens;
        usage.cacheWriteTokens += ev.usage.cacheWriteTokens;
      }
    }
    // Empty text blocks are dropped: the wire rejects an empty text block, and one carries nothing.
    const content = ordered.filter((p) => p.type !== 'text' || p.text !== '');
    if (content.some((p) => p.type === 'thinking' || p.type === 'server-tool-call'
      || p.type === 'server-tool-result' || (p.type === 'tool-call' && p.extra !== undefined))) {
      opts.onEvent?.({ type: 'step-content', content });
    }
    opts.onEvent?.({ type: 'step-finish' });
    opts.onUsage?.({ ...usage });
    steps.push({ toolCalls, text });

    // A no-text no-tool-call step appends nothing: an empty content array is invalid on the
    // Anthropic wire and would poison the transcript for any later request built from it.
    if (content.length) messages.push({ role: 'assistant', content });

    if (toolCalls.length === 0) {
      stopReason = 'end';
      break;
    }

    // A malformed call anywhere in the step cancels the halt below. A block tool's arguments ARE
    // the block — a quick_check whose JSON truncated has no question — so halting would stage an
    // empty card and wait forever for the learner to answer it. Falling through instead answers
    // every call in the step with a result (the wire demands one per call) and lets the model
    // re-issue.
    const malformed = toolCalls.some((c) => c.inputError !== undefined);

    // A declared tool without execute pauses the run after the assistant message — but only AFTER
    // the step's executable siblings have run. The wire demands a result for every call in the
    // next message, and the block's resubmit supplies only the block's. Halting before a sibling
    // ran (a read_page next to a quick_check) left its tool_use open in the in-flight turn, so
    // the learner's answer was refused with "tool_use ids were found without tool_result" and
    // the grade was lost. The siblings' results are already in the transcript when the resubmit
    // arrives, so the paused turn is complete except for the block.
    const halting = (c: ToolCallPart) => {
      const t = byName.get(c.toolName);
      return t !== undefined && t.execute === undefined;
    };
    const pauses = !malformed && toolCalls.some(halting);
    const toRun = pauses ? toolCalls.filter((c) => !halting(c)) : toolCalls;

    // Checked once more here: the abort may have landed while the stream above drained. Tool
    // execution has side effects (vault writes via MCP) — an abandoned run must not commit them.
    // Deliberately NOT re-checked between the settlements below: once an execute has started (a
    // write may already have landed), its result must still reach the transcript.
    opts.signal?.throwIfAborted();
    // Runs one call and emits its tool-result the moment it settles (the client sees outputs as
    // they arrive); the caller owns result ORDERING. Never throws — a tool failure is an isError
    // result the model can recover from, and under Promise.all a throw would also cancel nothing
    // yet abandon the siblings' results.
    const execCall = async (call: ToolCallPart): Promise<ContentPart> => {
      const tool = byName.get(call.toolName);
      let output: unknown;
      let isError = false;
      if (call.inputError) {
        // The provider sent arguments that are not valid JSON — usually a call truncated at the
        // output cap. Executing is impossible (there are no arguments), but so is continuing
        // silently: every wire demands a result per call. Answering with the parse error gives
        // the model the same one-step recovery the unknown-tool branch gives, instead of the
        // adapter throwing and costing the learner the whole turn.
        output = `invalid tool arguments: ${call.toolName} was called with malformed JSON `
          + `(${call.inputError}). Re-issue the call with valid JSON arguments.`;
        isError = true;
        console.error(`[loop] ${call.toolName} sent unparseable arguments: ${call.inputError}`);
      } else if (!tool) {
        // A hallucinated tool name is reported as a failed result so the model can recover,
        // rather than halting the run as if a client were going to answer it.
        //
        // Mostly this is not hallucination: session.ts offers a different registry per turn (block
        // tools withheld on a grading turn, web tools and write_page only on a vault gap), while
        // the transcript still shows the model calling those names a turn ago — so it calls them
        // again. Naming what IS on offer lets it recover in one step instead of retrying the same
        // name, and the log line is the only trace this leaves: it never reproduces on a fresh
        // thread, because a fresh thread has no such history to imitate.
        const offered = [...byName.keys(), ...(opts.serverTools ?? []).map((t) => t.name)].join(', ') || 'none';
        output = `unknown tool: ${call.toolName} is not available on this turn. Available: ${offered}`;
        isError = true;
        console.error(`[loop] model called ${call.toolName}, which this turn does not offer (offered: ${offered})`);
      } else if (!tool.execute) {
        // Reached only when a SIBLING call in this step was malformed (see `malformed` above):
        // the halt was cancelled, so this block tool never went to the client. Say that, rather
        // than let it vanish with no result at all.
        output = `${call.toolName} was not staged: another tool call in the same step had `
          + 'malformed JSON arguments. Re-issue both calls.';
        isError = true;
      } else {
        try {
          output = await tool.execute(call.input);
        } catch (e) {
          output = e instanceof Error ? e.message : String(e);
          isError = true;
        }
      }
      opts.onEvent?.({
        type: 'tool-result',
        toolCallId: call.toolCallId, toolName: call.toolName, output,
        ...(isError ? { isError: true } : {}),
      });
      return {
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output,
        ...(isError ? { isError: true } : {}),
      };
    };
    // Parallel-safe (LoopTool.parallel) calls fan out; everything else keeps today's strict
    // sequencing. Partitioned IN CALL ORDER into maximal runs of consecutive safe calls, so a
    // write between two reads still sees the first read finished and blocks the second — and
    // results land in the results message in ORIGINAL call order regardless of settlement order
    // (both provider wires demand a result per call; order stability keeps transcripts
    // deterministic). An unknown tool name is NOT safe: its error result stays position-faithful.
    const isSafe = (c: ToolCallPart) => byName.get(c.toolName)?.parallel === true;
    const results: ContentPart[] = [];
    for (let i = 0; i < toRun.length;) {
      let j = i;
      while (j < toRun.length && isSafe(toRun[j])) j++;
      if (j - i > 1) {
        results.push(...await Promise.all(toRun.slice(i, j).map(execCall)));
        i = j;
      } else {
        results.push(await execCall(toRun[i]));
        i++;
      }
    }
    // Pushed even when the step pauses: the transcript then matches what the wire replays for it.
    if (results.length > 0) messages.push({ role: 'user', content: results });
    if (pauses) {
      stopReason = 'external-tool';
      break;
    }
  }

  return { messages, steps, usage, stopReason };
}
