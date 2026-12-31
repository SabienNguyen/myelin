/**
 * Every read here used to be `fetch(path).then((r) => r.json())` with no status check. When the
 * dev proxy answers 502 with an empty or HTML body — which happens whenever the backend is
 * restarting — `.json()` rejects with "Unexpected end of JSON input", and that surfaced to the
 * learner either as an uncaught pageerror or as a panel stuck on "Loading…" forever. A failed
 * request and a slow one looked identical.
 *
 * `getJson` collapses all three failure modes (unreachable, non-2xx, unparseable) into one typed
 * error whose MESSAGE is written for a learner: it names what could not be loaded, never an HTTP
 * method and path. design.md's copy rule wants "what failed and what the user can do", and
 * "GET /api/graph failed: 502" is neither. The method, path and status stay on the error object
 * for anyone logging it — they are diagnostics, not copy.
 */
import type { AsideRequest, AsidePart, AsideResponse } from '../../shared/aside.js';

export class ApiError extends Error {
  constructor(readonly path: string, readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

async function getJson<T>(path: string, subject: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path);
  } catch {
    // Nothing answered at all — a different problem from a server that answered badly, and the
    // only one where the user has an obvious action.
    throw new ApiError(path, 0, `Can’t reach the harness — check that the server is running.`);
  }
  if (!res.ok) {
    // 404 is not a malfunction — for a page it means nobody has written that page yet, which is a
    // normal state in a vault whose graph can name a prereq before it exists. Saying so beats
    // reporting a status code the learner can do nothing with.
    if (res.status === 404) throw new ApiError(path, 404, `Nothing written for ${subject} yet.`);
    // The server's own {error} names the actual problem ("no such source: X"); the status copy is
    // for bodies that carry none — an HTML proxy page or an empty 502.
    const reason = await res.json().then((b) => b?.error, () => undefined);
    if (typeof reason === 'string' && reason) {
      throw new ApiError(path, res.status, `Couldn’t load ${subject}: ${reason.replace(/\.$/, '')}.`);
    }
    throw new ApiError(path, res.status, res.status >= 500
      ? `Couldn’t load ${subject} — the harness hit an error (${res.status}).`
      : `Couldn’t load ${subject} — the harness returned ${res.status}.`);
  }
  try {
    return await res.json() as T;
  } catch {
    // A 2xx with a body that isn't JSON: almost always a proxy or dev-server page standing in for
    // the real backend. Saying "not readable" beats leaking a JSON parser's error text.
    throw new ApiError(path, res.status, `Couldn’t load ${subject} — the reply wasn’t readable.`);
  }
}

// restRoutes.ts fetchGraph. `mastery` is the learner's get_student_state record for the page.
export interface GraphNode {
  slug: string; title: string; difficulty?: number; status?: string;
  prereqs: string[]; deepens: string[];
  mastery: { level?: string; effective?: string; last_reinforced?: string; misconceptions?: string[] } | null;
}
export interface GraphPayload { nodes: GraphNode[]; goal: string | null; summary: unknown }

// The Stage, Graph, Page and Library panels each want the graph within ~50 ms of a load; callers that ask
// while a request is in flight share it. Nothing is kept after it settles — a panel refetching
// after a turn must see that turn's evidence, not a result from a moment before it.
let graphInFlight: Promise<GraphPayload> | null = null;
export function getGraph(): Promise<GraphPayload> {
  if (graphInFlight) return graphInFlight;
  const promise = getJson<GraphPayload>('/api/graph', 'the concept graph');
  graphInFlight = promise;
  const clear = () => { if (graphInFlight === promise) graphInFlight = null; };
  promise.then(clear, clear);
  return promise;
}

// restRoutes.ts GET /api/page/:slug: engram's read_page plus the harness's derived fields.
export interface PageEdge { src: string; dst: string; type: string }
export interface PageStanding {
  level: string; effective: string; lastReinforced: string;
  applied: number; explained: number; rubric: number; struggled: number;
  daysLeft: number | null; slipped: boolean;
  misconceptions: string[]; repaired: { date: string; text: string }[];
}
export interface PagePayload {
  page: {
    slug: string; body?: string; domain?: string; warnings?: string[];
    meta: { title?: string; difficulty?: number; status?: string; prereqs?: string[]; deepens?: string[] };
  };
  edges?: { out?: PageEdge[]; in?: PageEdge[] };
  neighbors: Record<string, { title: string | null; mastery: string | null }>;
  standing: PageStanding | null;
  routes: { block: string; ask: string; why: string }[];
  noLadder: boolean;
}
// Encoded: a slug is model- and hash-supplied, and `..%2Fstatus` unencoded fetched /api/status.
// Subject includes the slug so the panel needs no prefix of its own — see PagePanel.
export const getPage = (slug: string) => getJson<PagePayload>(`/api/page/${encodeURIComponent(slug)}`, `“${slug}”`);
export const getStatus = () => getJson<any>('/api/status', 'the harness status');
// The chat store's saved turns for one thread. Runtime.tsx used to fetch this with a bare
// `fetch().then(r => r.json()).catch(() => setInitial([]))`, which folded "the server is down"
// and "this thread is empty" into the same silent empty transcript — a learner reopening a
// conversation with real history saw a blank chat and no sign anything had gone wrong.
export const getThread = (threadId: string) => getJson<any[]>(`/api/thread/${threadId}`, 'this conversation');

/** Start fresh: the server archives the one chat and clears it (chatRoute.ts, archive.ts). Its own
 *  error text wins — "a turn is still running" is something the learner can act on. */
export async function startFresh(): Promise<{ archived: boolean }> {
  const path = '/api/thread/reset';
  let res: Response;
  try {
    res = await fetch(path, { method: 'POST' });
  } catch {
    throw new ApiError(path, 0, 'Can’t reach the harness — this chat is unchanged.');
  }
  const body = await res.json().catch(() => null) as { error?: unknown; archived?: unknown } | null;
  if (!res.ok) {
    throw new ApiError(path, res.status, typeof body?.error === 'string' && body.error
      ? body.error
      : `Couldn’t start fresh (${res.status}) — this chat is unchanged.`);
  }
  return { archived: body?.archived === true };
}

// The review queue (restRoutes.ts /api/due): pages already slipped or close to it, slipped first,
// list capped — `total` is the count BEFORE the cap.
export interface DueRow {
  slug: string; title: string; effective: string; level: string;
  daysLeft: number | null; slipped: boolean;
}
export interface DuePayload { due: DueRow[]; total: number }
export const getDue = () => getJson<DuePayload>('/api/due', 'your review queue');

// Honest progress (restRoutes.ts /api/progress): what you know now by decayed level, positive
// graded evidence earned in the last 7 days, and how many pages are slipping (a review opportunity).
export interface Progress {
  byLevel: { mastered: number; practicing: number; exposed: number };
  earnedThisWeek: number;
  slipping: number;
  /** TODAY's evidence by outcome; `repaired` counts misconceptions cleared today. */
  today: { applied: number; explained: number; rubric: number; struggled: number; repaired: number };
  /** The not-yet-slipped page whose decay window closes soonest; null when nothing is on a clock. */
  nextSlip: { slug: string; title: string; daysLeft: number } | null;
  /** Of the quick-check answers rated "sure" before answering, how many graded positive. Null
   *  until at least one sure-rating exists in the ledger. */
  calibration: { sureRight: number; sureTotal: number } | null;
}
export const getProgress = () => getJson<Progress>('/api/progress', 'your progress');

// Paths + goal (goalStore.ts / restRoutes.ts). `known` counts EFFECTIVE practicing-or-better, so
// these numbers move down when mastery decays, not only up.
export interface PathRow {
  slug: string; title: string; pages: string[];
  known: number; total: number; nextSlug: string | null;
  /** Resolved title of nextSlug's page, when the server could read it — display sugar only. */
  nextTitle?: string | null;
}
export interface Goal { kind: 'path' | 'page'; slug: string; setOn: string }
export interface PathsPayload { goal: Goal | null; paths: PathRow[] }

export const getPaths = (): Promise<PathsPayload> => getJson<PathsPayload>('/api/paths', 'your learning paths');

// An inline aside: a separate small model call grounded in the anchored tutor message (never a
// chat turn — see src/shared/aside.ts's wire contract and asideRoute.ts). Errors carry the
// server's own message (validation / unknown message / model failure), matching getJson's rule
// that a caught fetch failure gets its own text since there is no server response to read.
export async function askAside(req: AsideRequest): Promise<AsidePart> {
  let res: Response;
  try {
    res = await fetch('/api/aside', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
  } catch {
    throw new Error('Can’t reach the harness — the aside wasn’t asked.');
  }
  let body: AsideResponse;
  try {
    body = await res.json() as AsideResponse;
  } catch {
    throw new Error(`Couldn’t ask that aside — the reply wasn’t readable (${res.status}).`);
  }
  if (!res.ok || 'error' in body) throw new Error('error' in body ? body.error : `Couldn’t ask that aside (${res.status}).`);
  return body.part;
}

export const setGoal = async (goal: { kind: 'path' | 'page'; slug: string } | null): Promise<Goal | null> => {
  let res: Response;
  try {
    res = await fetch('/api/goal', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goal),
    });
  } catch {
    throw new ApiError('/api/goal', 0, `Can’t reach the harness — your goal wasn’t saved.`);
  }
  // A goal that silently failed to save is worse than one that visibly did (restRoutes.ts makes the
  // same argument for answering 400 rather than no-opping), so this stays an error, not a shrug.
  if (!res.ok) throw new ApiError('/api/goal', res.status, `Couldn’t save your goal (${res.status}).`);
  try {
    return await res.json() as Goal | null;
  } catch {
    throw new ApiError('/api/goal', res.status, `Couldn’t save your goal — the reply wasn’t readable.`);
  }
};
