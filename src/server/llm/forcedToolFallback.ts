// Some Claude models refuse a forced tool_choice. generateStructured forces a tool for every
// one-shot structured role (rubric grading, card_gen, history compaction, the compile agent), so on
// such a model all of those fail while a plain chat turn — which never forces a tool — works fine.
// Live-checked: the Claude 5.5 and 5.6 families (sonnet, opus, fable) answer
// `tool_choice: {type:"tool"|"any"}` with a 400, while sonnet-5, haiku-5-5 and the 4.x models accept it.
import { LlmHttpError } from './types.js';
import type { ChatModel, ChatRequest, StreamEvent } from './types.js';

/** Models that refused, remembered for the life of the process so later calls go straight to the
 *  working shape instead of paying a failed round trip first. Module-level because chatModelFor
 *  builds a fresh model per call. */
const refusing = new Set<string>();
const REFUSAL = /tool_choice.*not supported/i;

/** Test seam: forget what the process learned. */
export function resetForcedToolFallback(): void { refusing.clear(); }

const isRefusal = (e: unknown): boolean =>
  e instanceof LlmHttpError && e.status === 400 && REFUSAL.test(e.message);

/** `auto` plus an instruction naming the tool. `auto` alone answered with the tool call in every
 *  live probe, but nothing obliges the model to; the instruction stands in for the constraint, and
 *  a reply without the call still fails loudly in generateStructured's schema parse. */
function downgraded(req: ChatRequest): ChatRequest {
  const forced = typeof req.toolChoice === 'object' ? req.toolChoice : undefined;
  if (!forced) return req;
  const nudge = `Respond only by calling the \`${forced.name}\` tool, once, with the complete result.`;
  return { ...req, toolChoice: 'auto', system: req.system ? `${req.system}\n\n${nudge}` : nudge };
}

/** Wrap an Anthropic-wire model: a forced tool_choice that the model refuses is retried once as
 *  `auto` plus an instruction. Keyed off the API's own refusal rather than a model-id pattern, so
 *  the next family needs no code change. Requests that do not force a tool pass through untouched. */
export function withForcedToolFallback(model: ChatModel, modelId: string): ChatModel {
  const forces = (req: ChatRequest) => typeof req.toolChoice === 'object';
  const learn = () => {
    refusing.add(modelId);
    console.error(`anthropic: ${modelId} refuses a forced tool_choice; using tool_choice auto with an instruction`);
  };
  return {
    ...(model.supportsResponseFormat !== undefined ? { supportsResponseFormat: model.supportsResponseFormat } : {}),
    async generate(req) {
      if (!forces(req)) return model.generate(req);
      if (refusing.has(modelId)) return model.generate(downgraded(req));
      try {
        return await model.generate(req);
      } catch (e) {
        if (!isRefusal(e)) throw e;
        learn();
        return model.generate(downgraded(req));
      }
    },
    async *stream(req): AsyncIterable<StreamEvent> {
      if (!forces(req)) { yield* model.stream(req); return; }
      if (refusing.has(modelId)) { yield* model.stream(downgraded(req)); return; }
      let started = false;
      try {
        for await (const ev of model.stream(req)) { started = true; yield ev; }
        return;
      } catch (e) {
        // A 400 arrives before any body, so nothing has streamed; after the first event this is
        // some other failure and replaying would duplicate output.
        if (started || !isRefusal(e)) throw e;
        learn();
      }
      yield* model.stream(downgraded(req));
    },
  };
}
