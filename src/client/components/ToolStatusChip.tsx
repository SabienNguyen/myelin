import { panelBus, scrubModelArtifacts } from '../lib/panelBus.js';
import { usePageTitle } from '../lib/pageTitles.js';
import { toolFailure } from '../lib/workingSteps.js';

// Fallback UI for MCP (server-side) tool calls in the transcript. The learner should see a
// quiet status line — "✓ evidence recorded" — never raw JSON args, retries, or tool plumbing.
//
// Each entry is [done, failed]. The failed column exists because the audit caught the chip
// rendering "✗ evidence recorded" for a call that FAILED — success copy under a failure mark,
// in the one app that must never misreport whether progress was saved.
const LABELS: Record<string, [string, string]> = {
  record_evidence: ['evidence recorded', 'evidence not recorded'],
  get_student_state: ['checked your progress', 'could not check your progress'],
  next_lessons: ['picked next lessons', 'could not pick next lessons'],
  find_analogies: ['looked for analogies', 'analogy search failed'],
  read_page: ['read a page', 'could not read the page'],
  list_pages: ['listed your pages', 'could not list your pages'],
  working_set: ['checked what you are working on', 'could not check what you are working on'],
  author_affinity: ['checked related authors', 'could not check related authors'],
  search: ['searched your notes', 'could not search your notes'],
  list_paths: ['checked paths', 'could not check paths'],
  read_path: ['read a path', 'could not read the path'],
  write_page: ['wrote a page', 'the page did not save'],
  link_pages: ['linked pages', 'could not link pages'],
  unlink_pages: ['unlinked pages', 'could not unlink pages'],
  compile_source: ['compiled a source', 'compile failed'],
  create_path: ['created a path', 'the path did not save'],
  course_problems: ['fetched course problems', 'could not fetch course problems'],
  mark_course_problem: ['marked a course problem', 'could not mark the problem'],
  find_recent_papers: ['searched recent papers', 'paper search failed'],
  find_canonical_sources: ['searched canonical sources', 'source search failed'],
  ingest_paper: ['ingested a paper', 'ingest failed'],
  generate_exercise: ['generated an exercise', 'could not generate an exercise'],
  // ai-sdk route and Agent SDK spell their web tools differently; the learner sees one label.
  web_search: ['searched the web', 'web search failed'],
  read_url: ['read a web page', 'could not read the page'],
  WebSearch: ['searched the web', 'web search failed'],
  WebFetch: ['read a web page', 'could not read the page'],
  // Anthropic's web search runs code on its side to filter results; that is the call this names.
  code_execution: ['ran code', 'code run failed'],
};

// Tools that act on ONE page, and the verb their chip leads with. "read a page" twice in a row
// told the learner nothing about which pages the answer drew on; naming them, as a link into the
// Page tab, turns the marginalia into the answer's source list — what Perplexity and NotebookLM
// show under a reply.
const PAGE_VERBS: Record<string, string> = {
  read_page: 'read',
  write_page: 'wrote',
  record_evidence: 'evidence recorded on',
};

// A call still running — or one the learner stopped, whose outcome the server never reported.
// Done copy here claimed "evidence recorded" for a record_evidence nobody saw land.
const PENDING: Record<string, string> = {
  record_evidence: 'recording evidence…',
  read_page: 'reading a page…',
  write_page: 'writing a page…',
  search: 'searching your notes…',
  web_search: 'searching the web…',
  read_url: 'reading a web page…',
  code_execution: 'running code…',
};

/** The chip's wording for a call that is running, done or failed. The activity timeline reads the
 *  same table, so a step is never worded two ways. */
export function toolLabel(toolName: string, state: 'pending' | 'done' | 'failed'): string {
  const [done, notDone] = LABELS[toolName] ?? [toolName, `${toolName} failed`];
  return state === 'pending' ? (PENDING[toolName] ?? 'working…') : state === 'failed' ? notDone : done;
}

/** read_page's title from the MCP result as it arrives ({content:[{type:'text', text:<JSON>}]}). */
function readTitle(result: any): unknown {
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') return undefined;
  try {
    return JSON.parse(text)?.page?.meta?.title;
  } catch {
    return undefined; // not JSON (an engram error string) — the slug stands in
  }
}

/** Engram's record_evidence result says `promotionDeferred` when the evidence was recorded but the
 *  page's level did not move (one rung per page per day). Read from the parsed result or the MCP
 *  envelope around it. Without this the chip said "evidence recorded" for a third check of the day
 *  and the learner had no sign their standing stayed put. */
function promotionDeferred(result: any): boolean {
  if (result?.promotionDeferred === true) return true;
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') return false;
  try {
    return JSON.parse(text)?.promotionDeferred === true;
  } catch {
    return false; // not JSON (an engram error string): nothing was deferred
  }
}
const DEFERRED_NOTE = ' — standing moves tomorrow';

/** The title the call itself carries: read_page's result, or write_page's input. */
function carriedTitle(args: any, result: any): string | undefined {
  const title = readTitle(result) ?? args?.title;
  return typeof title === 'string' && title.trim() ? title : undefined;
}

/** The carried title, else the graph's title for that slug (record_evidence carries none), else
 *  the slug with its hyphens read as spaces — still recognisable, never invented. Titles are model
 *  or vault text, so they are scrubbed of leaked ChatML tokens like any other model output. */
function pageLabel(title: string | undefined, slug: string): string {
  const clean = title ? scrubModelArtifacts(title).trim() : '';
  return clean || slug.replace(/-/g, ' ');
}

/** `plain` drops the leading ✗ on a failure: inside the activity timeline the row's own marker
 *  carries the failure, and a second glyph would say it twice. */
export function ToolStatusChip({ toolName, args, result, isError, plain }: any) {
  // Every shape of failure (see toolFailure) must never render as success — least of all as a
  // link to the page it failed to touch.
  const { failed } = toolFailure(result, isError);
  const slug = typeof args?.slug === 'string' && args.slug ? args.slug : null;
  const verb = PAGE_VERBS[toolName];
  const carried = carriedTitle(args, result);
  // Asked only when the call carries no title of its own, and called before the early returns
  // below: React needs the same hooks in the same order on every render, and a pending call turns
  // into a finished one on the next render.
  const graphTitle = usePageTitle(verb && slug && !carried ? slug : null);
  if (result === undefined && !failed) {
    return <span className="tool-note" title={toolName}>{toolLabel(toolName, 'pending')}</span>;
  }
  const deferred = !failed && toolName === 'record_evidence' && promotionDeferred(result);
  if (!failed && verb && slug) {
    return (
      <span className="tool-note" title={toolName}>
        {verb}{' '}
        <button type="button" className="tool-note-page" onClick={() => panelBus.openPage(slug)}>
          {pageLabel(carried ?? graphTitle, slug)}
        </button>
        {deferred && DEFERRED_NOTE}
      </span>
    );
  }
  // Deliberately typographic, not a pill — reads as quiet marginalia, not UI chrome.
  return (
    <span className={`tool-note${failed ? ' failed' : ''}`} title={toolName}>
      {failed ? `${plain ? '' : '✗ '}${toolLabel(toolName, 'failed')}` : `${toolLabel(toolName, 'done')}${deferred ? DEFERRED_NOTE : ''}`}
    </span>
  );
}
