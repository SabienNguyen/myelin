// What counts as "working" in an assistant turn, and how a run of it is described. Pure, so the
// grouping rule and the summary copy are tested without mounting a transcript.
import { BLOCK_TOOL_NAMES } from '../../shared/blocks.js';
import { UI_TOOLS } from '../../shared/uiTools.js';
import { scrubModelArtifacts } from './panelBus.js';

/** The slice of an assistant-ui part these helpers read. */
export interface WorkingPartLike {
  type: string;
  /** A data part's name. */
  name?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  text?: string;
}

// Blocks and UI tools are things the learner acts on (an answer box, a button); folding one into a
// collapsed summary would hide the question the turn is waiting on.
const INTERACTIVE_TOOLS: ReadonlySet<string> = new Set([...BLOCK_TOOL_NAMES, ...Object.keys(UI_TOOLS)]);

/** The data part runtimeAdapter.ts emits for a thinking block whose display text is blank.
 *  assistant-ui discards blank reasoning parts during conversion; a data part survives it. */
export const EMPTY_THOUGHT = 'thought';

export const isThoughtPart = (part: WorkingPartLike): boolean =>
  part.type === 'reasoning' || (part.type === 'data' && part.name === EMPTY_THOUGHT);

/** Thoughts and status-chip tools are timeline steps; prose, blocks, UI tools and other data parts are not. */
export function isWorkingPart(part: WorkingPartLike): boolean {
  if (isThoughtPart(part)) return true;
  return part.type === 'tool-call' && !INTERACTIVE_TOOLS.has(part.toolName ?? '');
}

/** `groupBy` for MessagePrimitive.GroupedParts: adjacent parts that share a key coalesce, so each
 *  contiguous run of working steps becomes one group and any prose or block between runs splits them. */
export function workingGroupBy(part: WorkingPartLike): readonly ['group-working'] | readonly [] {
  return isWorkingPart(part) ? ['group-working'] : [];
}

export type StepKind = 'thought' | 'notes' | 'sources' | 'web' | 'page' | 'code' | 'other';

const KIND_BY_TOOL: Record<string, StepKind> = {
  search: 'notes',
  find_canonical_sources: 'sources',
  find_recent_papers: 'sources',
  web_search: 'web',
  WebSearch: 'web',
  read_url: 'page',
  WebFetch: 'page',
  code_execution: 'code',
};

export interface StepFacts {
  kind: StepKind;
  failed: boolean;
  /** Why it failed, when the call said. */
  errorText?: string;
  /** The query, topic or host the step worked on. */
  detail?: string;
  /** Hits a web search returned, when the provider reported them. */
  resultCount?: number;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** A call's failure, in every shape one arrives in: a tool that threw reaches the transcript as
 *  isError with `{ error }`, an MCP error as a result with `isError: true` and its message in
 *  `content`, read_url as a plain `{ error }` result, and a provider-executed tool (web search,
 *  code execution) as `{ type: '<tool>_tool_result_error', error_code }`. */
export function toolFailure(result: unknown, isError?: boolean): { failed: boolean; errorText?: string } {
  const r = asRecord(result);
  const mcpText = Array.isArray(r?.content) && typeof (r.content[0] as { text?: unknown } | undefined)?.text === 'string'
    ? (r.content[0] as { text: string }).text : undefined;
  const text = typeof r?.error === 'string' ? r.error
    : typeof r?.error_code === 'string' ? r.error_code
    : mcpText;
  // Provider-executed tools report their own failures as `{ type: '<tool>_tool_result_error', error_code }`.
  const providerError = typeof r?.type === 'string' && r.type.endsWith('_tool_result_error');
  const failed = isError === true || r?.isError === true || typeof r?.error === 'string' || providerError;
  return failed ? { failed, ...(text ? { errorText: scrubModelArtifacts(text).trim() } : {}) } : { failed };
}

/** `www.` is noise in a row that exists to say where the tutor looked. */
function hostOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '') || undefined;
  } catch {
    return undefined; // the URL is model output and may still be mid-stream; no host yet, no detail
  }
}

function resultCountOf(result: unknown): number | undefined {
  if (Array.isArray(result)) return result.length;
  const sources = asRecord(result)?.sources;
  return Array.isArray(sources) ? sources.length : undefined;
}

const firstString = (...values: unknown[]): string | undefined => {
  for (const v of values) if (typeof v === 'string' && v.trim()) return scrubModelArtifacts(v).trim();
  return undefined;
};

export function stepFacts(part: WorkingPartLike): StepFacts {
  if (isThoughtPart(part)) return { kind: 'thought', failed: false };
  const name = part.toolName ?? '';
  const kind = KIND_BY_TOOL[name] ?? 'other';
  const { failed, errorText } = toolFailure(part.result, part.isError);
  const args = asRecord(part.args);
  const detail = kind === 'page' ? hostOf(args?.url)
    : kind === 'other' ? undefined
    : firstString(args?.query, args?.topic);
  const count = kind === 'web' && !failed ? resultCountOf(part.result) : undefined;
  return {
    kind, failed,
    ...(errorText ? { errorText } : {}),
    ...(detail ? { detail } : {}),
    ...(count !== undefined ? { resultCount: count } : {}),
  };
}

/** The source a code run carries: `code`, or `command` for the shell flavour. */
export function codeOf(part: WorkingPartLike): string | undefined {
  const args = asRecord(part.args);
  const src = typeof args?.code === 'string' ? args.code : args?.command;
  return typeof src === 'string' && src.trim() ? scrubModelArtifacts(src).trimEnd() : undefined;
}

const isCodeRun = (part: WorkingPartLike): boolean =>
  part.type === 'tool-call' && KIND_BY_TOOL[part.toolName ?? ''] === 'code';

export interface Step<T extends WorkingPartLike = WorkingPartLike> {
  /** Message-content indices this step covers: its own part, plus any code runs folded into it. */
  indices: number[];
  part: T;
  /** Code runs the provider made to filter this web search's results. */
  code: T[];
}

/** Turns a run's working parts into rows. Anthropic's web search runs code to filter its results,
 *  and a turn then reads "code, search, code, search, ..." — listing each run as a step of its own
 *  doubled the step count and the summary read "3 web searches, 3 code runs" for three searches.
 *  A code run therefore folds into the web search that follows it. One with no search after it
 *  (the turn is still mid-search, or it filtered something else) stays a row of its own. */
export function buildSteps<T extends WorkingPartLike>(items: ReadonlyArray<{ index: number; part: T }>): Step<T>[] {
  const steps: Step<T>[] = [];
  let pending: Array<{ index: number; part: T }> = [];
  const standalone = (item: { index: number; part: T }) => steps.push({ indices: [item.index], part: item.part, code: [] });
  for (const item of items) {
    if (isCodeRun(item.part)) { pending.push(item); continue; }
    if (KIND_BY_TOOL[item.part.toolName ?? ''] === 'web') {
      steps.push({ indices: [...pending.map((p) => p.index), item.index], part: item.part, code: pending.map((p) => p.part) });
    } else {
      pending.forEach(standalone);
      standalone(item);
    }
    pending = [];
  }
  pending.forEach(standalone);
  return steps;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const BREAKDOWN: Array<[StepKind, (n: number) => string]> = [
  ['thought', (n) => plural(n, 'thought', 'thoughts')],
  ['notes', (n) => plural(n, 'note search', 'note searches')],
  ['sources', (n) => plural(n, 'source search', 'source searches')],
  ['web', (n) => plural(n, 'web search', 'web searches')],
  ['page', (n) => `read ${plural(n, 'page', 'pages')}`],
  ['code', (n) => plural(n, 'code run', 'code runs')],
  ['other', (n) => plural(n, 'other step', 'other steps')],
];

/** The collapsed row's two pieces: "Worked through 6 steps" and "2 thoughts, 3 web searches, read 1 page". */
export function summarizeSteps(steps: readonly StepFacts[], running: boolean): { title: string; breakdown: string } {
  const n = steps.length;
  const title = `${running ? 'Working through' : 'Worked through'} ${plural(n, 'step', 'steps')}`;
  const parts: string[] = [];
  for (const [kind, phrase] of BREAKDOWN) {
    const count = steps.filter((s) => s.kind === kind).length;
    if (count > 0) parts.push(phrase(count));
  }
  const failed = steps.filter((s) => s.failed).length;
  if (failed > 0) parts.push(`${failed} failed`);
  return { title, breakdown: parts.join(', ') };
}
