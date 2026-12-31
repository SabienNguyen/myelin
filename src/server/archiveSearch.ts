// Recall of last resort: a read-only lexical search over the Markdown archives "Start fresh"
// leaves under vault/.harness/archive. Engram stays the source of truth for what was learned and
// the carry-over covers what the next chat needs; this exists for the learner who says "remember
// what we worked out about X" when neither does.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { LoopTool } from './llm/index.js';
import { zodTool } from './zodTool.js';
import { archiveDir } from './archive.js';

export const SNIPPET_CHARS = 400;
export const MAX_SNIPPETS = 5;
const MAX_PER_FILE = 2;

export interface PastChatSnippet {
  /** The archive's file name, e.g. `2026-12-31T22-15-04.123Z.md`. */
  file: string;
  /** The day the chat was archived. */
  date: string;
  snippet: string;
}

const terms = (query: string): string[] =>
  [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2))];

export function archiveFiles(vault: string): string[] {
  const dir = archiveDir(vault);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
}

/** Windows of SNIPPET_CHARS around matches, best first. A window scores by how many of the query's
 *  distinct words it holds, then by how often they occur; a file's own front matter and carry-over
 *  are searched like the rest, since the summary often names the thing being asked about. */
function windowsOf(text: string, words: string[]): { start: number; score: number }[] {
  const lower = text.toLowerCase();
  const starts = new Set<number>();
  for (const w of words) {
    for (let at = lower.indexOf(w); at >= 0; at = lower.indexOf(w, at + w.length)) {
      starts.add(Math.max(0, at - Math.floor(SNIPPET_CHARS / 4)));
    }
  }
  const scored = [...starts].map((start) => {
    const win = lower.slice(start, start + SNIPPET_CHARS);
    const distinct = words.filter((w) => win.includes(w)).length;
    const total = words.reduce((n, w) => n + win.split(w).length - 1, 0);
    return { start, score: distinct * 100 + total };
  });
  return scored.sort((a, b) => b.score - a.score || a.start - b.start);
}

export function searchPastChats(vault: string, query: string): PastChatSnippet[] {
  const words = terms(query);
  if (words.length === 0) return [];
  const hits: (PastChatSnippet & { score: number })[] = [];
  for (const file of archiveFiles(vault)) {
    let text: string;
    try {
      text = readFileSync(join(archiveDir(vault), file), 'utf8');
    } catch (e) {
      console.error('[archive-search] could not read', file, e instanceof Error ? e.message : e);
      continue;
    }
    const taken: number[] = [];
    for (const w of windowsOf(text, words)) {
      if (taken.length >= MAX_PER_FILE) break;
      // Overlapping windows are the same passage twice.
      if (taken.some((t) => Math.abs(t - w.start) < SNIPPET_CHARS)) continue;
      taken.push(w.start);
      hits.push({
        file,
        date: /^archived: (\d{4}-\d{2}-\d{2})/m.exec(text)?.[1] ?? file.slice(0, 10),
        snippet: text.slice(w.start, w.start + SNIPPET_CHARS).replace(/\s+/g, ' ').trim(),
        score: w.score,
      });
    }
  }
  return hits
    .sort((a, b) => b.score - a.score || b.file.localeCompare(a.file))
    .slice(0, MAX_SNIPPETS)
    .map(({ score: _score, ...hit }) => hit);
}

/** The tool is on offer only once there is an archive to search; before the first reset it would
 *  be a schema on every turn with nothing behind it. */
export function buildRecallTools(vault: string): LoopTool[] {
  if (archiveFiles(vault).length === 0) return [];
  return [
    zodTool('search_past_chats', {
      description: 'Search the learner\'s archived earlier chats (from before they started fresh) for '
        + 'a word or phrase. Returns up to 5 short snippets, each with its date and archive file. '
        + 'Read-only. Use it only when the learner refers to something from before the reset that '
        + 'the knowledge graph and the carry-over summary do not answer.',
      input: z.object({
        query: z.string().min(2).describe('words the learner used, e.g. "monad laws"'),
      }),
      parallel: true,
      execute: async ({ query }) => {
        const results = searchPastChats(vault, query);
        return results.length
          ? { results }
          : { results: [], note: 'nothing in the archived chats matches that' };
      },
    }),
  ];
}
