// "Start fresh": the one chat is archived, never deleted, and the next chat starts with a summary of
// it. These pin what lands on disk, that a failure leaves the chat alone, the 409 while a turn runs,
// the chained carry-over, the mechanical fallback, and recall over the archive.
import { describe, it, expect, vi } from 'vitest';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CompactionDeps } from '../src/server/historyCompaction.js';
import { readQueue } from '../src/server/queueStore.js';

// A turn that stays open until released, so a reset can be attempted while it runs.
const turn = vi.hoisted(() => ({ release: null as null | (() => void), hold: false }));
vi.mock('../src/server/session.js', () => ({
  createTutorSession: () => ({
    respond: async () => {
      if (!turn.hold) return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
      return new Response(new ReadableStream({
        start(controller) { turn.release = () => { controller.close(); }; },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  }),
}));

const { buildChatRoute } = await import('../src/server/chatRoute.js');
const { resetThread, readCarryover, renderArchiveMarkdown } = await import('../src/server/archive.js');
const { searchPastChats, buildRecallTools } = await import('../src/server/archiveSearch.js');
const { writeBlocks } = await import('../src/server/historyCompaction.js');
const { loadThread, saveThread } = await import('../src/server/sessionStore.js');
const { enqueueLessonNotes } = await import('../src/server/lessonNotes.js');
const { readStance, setStance } = await import('../src/server/stanceStore.js');

const text = (id: string, role: 'user' | 'assistant', t: string) => ({ id, role, parts: [{ type: 'text', text: t }] });
const CHAT = [
  text('u1', 'user', 'Why does the chain rule multiply derivatives?'),
  {
    id: 'a1', role: 'assistant', parts: [
      { type: 'reasoning', text: 'PRIVATE-REASONING should never reach the markdown' },
      { type: 'tool-read_page', toolCallId: 't1', state: 'output-available', input: { slug: 'chain-rule' }, output: { body: 'RAW-PAYLOAD-BODY' } },
      { type: 'text', text: 'Because nested rates of change compose: the outer rate scales the inner one.' },
      {
        type: 'tool-quick_check', toolCallId: 't2', state: 'output-available',
        input: { question: 'What is d/dx of sin(x^2)?', mode: 'text', pageSlug: 'chain-rule' },
        output: { answer: '2x cos(x^2)', grading: { verdict: 'correct' } },
      },
    ],
  },
  text('u2', 'user', 'I prefer worked examples before definitions, and I want to reach Fourier series by spring.'),
  {
    id: 'a2', role: 'assistant', parts: [
      { type: 'text', text: 'Noted. Next we planned the product rule.' },
      { type: 'tool-quick_check', toolCallId: 't3', state: 'input-available', input: { question: 'Differentiate x*sin(x).', mode: 'text', pageSlug: 'product-rule' } },
    ],
  },
];

const NOW = new Date('2026-12-31T22:15:04.123Z');
const STAMP = '2026-12-31T22-15-04.123Z';

const summarizer = (summary = 'SUMMARY-ONE', openThreads: string[] = []) => {
  const prompts: string[] = [];
  const deps: CompactionDeps = { summarize: async (prompt) => { prompts.push(prompt); return { summary, openThreads }; } };
  return { deps, prompts };
};
const failingSummarizer: CompactionDeps = { summarize: async () => { throw new Error('no model configured'); } };

function vaultWith(messages: unknown[] = CHAT) {
  const vault = mkdtempSync(join(tmpdir(), 'lwh-fresh-'));
  mkdirSync(join(vault, '.harness', 'sessions'), { recursive: true });
  writeFileSync(join(vault, '.harness', 'sessions', 'default.json'), JSON.stringify(messages));
  return vault;
}
const cfgFor = (vault: string) => ({ vault, student: 'kid', models: { tutor: { model: 'claude-sonnet-5' } } } as any);
const lwStub = {} as any;
const post = (app: ReturnType<typeof buildChatRoute>, path: string, body?: unknown) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
});

describe('POST /api/thread/reset — the chat is archived, not deleted', () => {
  it('stores the transcript byte for byte, its compaction blocks and a readable .md, and clears the live chat', async () => {
    const vault = vaultWith();
    const live = join(vault, '.harness', 'sessions', 'default.json');
    const original = readFileSync(live);
    writeBlocks(vault, 'default', [{ throughId: 'u1', messages: 1, summary: 'older turns', openThreads: [], createdAt: 'x' }]);
    const blocks = readFileSync(join(vault, '.harness', 'compaction', 'default.json'));
    const { deps } = summarizer('The student studied the chain rule and wants worked examples first.');
    const app = buildChatRoute(lwStub, cfgFor(vault), { summarizer: deps, now: () => NOW });

    const res = await post(app, '/api/thread/reset');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, archived: true, archive: STAMP });

    const archive = join(vault, '.harness', 'archive');
    expect(readFileSync(join(archive, `${STAMP}.json`)).equals(original)).toBe(true);
    expect(readFileSync(join(archive, `${STAMP}.compaction.json`)).equals(blocks)).toBe(true);
    expect(existsSync(live)).toBe(false);
    expect(existsSync(join(vault, '.harness', 'compaction', 'default.json'))).toBe(false);
    expect(await (await app.request('/api/thread/default')).json()).toEqual([]);

    const md = readFileSync(join(archive, `${STAMP}.md`), 'utf8');
    // Carry-over first, then the transcript.
    expect(md.indexOf('## Carry-over summary')).toBeLessThan(md.indexOf('## Transcript'));
    expect(md).toContain('The student studied the chain rule and wants worked examples first.');
    expect(md).toContain('Why does the chain rule multiply derivatives?');
    expect(md).toContain('the outer rate scales the inner one');
    // A block: its question, the learner's answer and the grade. An unanswered one says so.
    expect(md).toContain('**quick_check** — What is d/dx of sin(x^2)?');
    expect(md).toContain('You answered: 2x cos(x^2)');
    expect(md).toContain('Graded: correct');
    expect(md).toContain('Not answered.');
    // A tool call is one line naming it; reasoning and raw payloads stay out.
    expect(md).toContain('*Used read_page*');
    expect(md).not.toContain('PRIVATE-REASONING');
    expect(md).not.toContain('RAW-PAYLOAD-BODY');
    expect(md).toContain(`transcript: ${STAMP}.json`);
  });

  it('writes carryover.json with the archive it came from, and stale tabs cannot resurrect the chat', async () => {
    const vault = vaultWith();
    setStance(vault, 'default', 'beginner');
    const { deps } = summarizer('SUMMARY-ONE');
    const app = buildChatRoute(lwStub, cfgFor(vault), { summarizer: deps, now: () => NOW });
    await post(app, '/api/thread/reset');

    const carry = JSON.parse(readFileSync(join(vault, '.harness', 'carryover.json'), 'utf8'));
    expect(carry.fromArchive).toBe(STAMP);
    expect(carry.createdAt).toBe(NOW.toISOString());
    expect(carry.summary).toContain('SUMMARY-ONE');
    // The deterministic facts ride along whatever the model said: pages worked on, where we stopped.
    expect(carry.summary).toContain('chain-rule');
    expect(carry.summary).toContain('Differentiate x*sin(x).');
    // A fresh chat starts at the default teaching level.
    expect(readStance(vault, 'default')).toBeNull();

    // A second tab still holding the old messages saves them back: refused, not merged in.
    const stale = await app.request('/api/thread/default', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(CHAT),
    });
    expect(stale.status).toBe(409);
    expect(loadThread(vault, 'default')).toEqual([]);
  });

  it('an empty chat is a no-op that still answers ok', async () => {
    const vault = vaultWith([]);
    const { deps, prompts } = summarizer();
    const app = buildChatRoute(lwStub, cfgFor(vault), { summarizer: deps, now: () => NOW });
    const res = await post(app, '/api/thread/reset');
    expect(await res.json()).toEqual({ ok: true, archived: false });
    expect(prompts).toEqual([]);
    expect(existsSync(join(vault, '.harness', 'archive'))).toBe(false);
    expect(existsSync(join(vault, '.harness', 'carryover.json'))).toBe(false);
  });

  it('a failure part-way leaves the live chat, its blocks and the old carry-over exactly as they were', async () => {
    const vault = vaultWith();
    const live = join(vault, '.harness', 'sessions', 'default.json');
    const before = readFileSync(live);
    writeBlocks(vault, 'default', [{ throughId: 'u1', messages: 1, summary: 'older turns', openThreads: [], createdAt: 'x' }]);
    writeFileSync(join(vault, '.harness', 'carryover.json'), JSON.stringify({ fromArchive: 'older', createdAt: '2026-01-01T00:00:00.000Z', summary: 'OLD-CARRYOVER' }));
    const carryBefore = readFileSync(join(vault, '.harness', 'carryover.json'));
    // The .md cannot be written: a directory already sits at its path.
    mkdirSync(join(vault, '.harness', 'archive', `${STAMP}.md`), { recursive: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const { deps } = summarizer();
    const app = buildChatRoute(lwStub, cfgFor(vault), { summarizer: deps, now: () => NOW });
    const res = await post(app, '/api/thread/reset');
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/unchanged/);

    expect(readFileSync(live).equals(before)).toBe(true);
    expect(existsSync(join(vault, '.harness', 'compaction', 'default.json'))).toBe(true);
    expect(readFileSync(join(vault, '.harness', 'carryover.json')).equals(carryBefore)).toBe(true);
    // Nothing half-archived is left behind, and the chat still saves.
    expect(readdirSync(join(vault, '.harness', 'archive'))).toEqual([`${STAMP}.md`]);
    saveThread(vault, 'default', [...CHAT, text('u3', 'user', 'still here')]);
    expect(loadThread(vault, 'default')).toHaveLength(CHAT.length + 1);
  });

  it('refuses with 409 while a turn is running, and works once it has ended', async () => {
    const vault = vaultWith();
    const { deps } = summarizer();
    const app = buildChatRoute(lwStub, cfgFor(vault), { summarizer: deps, now: () => NOW });
    turn.hold = true;
    const chat = await post(app, '/api/chat', { messages: [...CHAT, text('u3', 'user', 'and the product rule?')] });
    expect(chat.status).toBe(200);

    const refused = await post(app, '/api/thread/reset');
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/turn is still running/i);
    expect(existsSync(join(vault, '.harness', 'archive'))).toBe(false);
    expect(loadThread(vault, 'default')).toHaveLength(CHAT.length + 1);

    turn.hold = false;
    turn.release!();
    await chat.text();
    await vi.waitFor(async () => expect((await post(app, '/api/thread/reset')).status).toBe(200));
  });

  it('refuses a chat or a save while the archive is being written', async () => {
    const vault = vaultWith();
    let finish!: () => void;
    const slow: CompactionDeps = { summarize: () => new Promise((resolve) => { finish = () => resolve({ summary: 'S', openThreads: [] }); }) };
    const app = buildChatRoute(lwStub, cfgFor(vault), { summarizer: slow, now: () => NOW });
    const reset = post(app, '/api/thread/reset');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));

    expect((await post(app, '/api/chat', { messages: [text('u9', 'user', 'hi')] })).status).toBe(409);
    expect((await post(app, '/api/thread/reset')).status).toBe(409);
    finish();
    expect((await reset).status).toBe(200);
  });

  it('queues the last turn\'s lesson notes before the thread is archived', async () => {
    const vault = vaultWith();
    const { deps } = summarizer();
    const app = buildChatRoute(lwStub, cfgFor(vault), { summarizer: deps, now: () => NOW });
    // A turn that has only just ended: its notes are written, its ledger row still on the way.
    void enqueueLessonNotes(vault, {
      threadId: 'default', topicSlug: 'chain-rule', endedAt: '2026-12-31T22:14:00.000Z',
      tutorText: 'Nested rates of change compose. '.repeat(20), exchanges: [], sources: [],
    }, { lw: lwStub, cfg: { ...cfgFor(vault), autoCompile: false } });

    expect((await post(app, '/api/thread/reset')).status).toBe(200);
    expect(readQueue(vault).map((e) => e.book)).toContain('lesson-notes');
  });
});

describe('the carry-over chain', () => {
  it('folds the previous carry-over into the next, keeps only the latest, and keeps every archive', async () => {
    const vault = vaultWith();
    const first = summarizer('FIRST-SUMMARY: chain rule, worked examples first.');
    await resetThread({ vault, threadId: 'default', deps: first.deps, now: () => NOW });
    expect(readCarryover(vault)!.summary).toContain('FIRST-SUMMARY');

    saveThread(vault, 'default', [text('n1', 'user', 'Let us do Fourier series now.'), text('n2', 'assistant', 'Starting with periodic functions.')]);
    const second = summarizer('SECOND-SUMMARY: Fourier series begun.');
    const later = new Date('2027-01-05T09:00:00.000Z');
    await resetThread({ vault, threadId: 'default', deps: second.deps, now: () => later });

    // The second summarizing call was shown the first note.
    expect(second.prompts[0]).toContain('FIRST-SUMMARY');
    expect(second.prompts[0]).toContain('Fourier series now');
    const carry = readCarryover(vault)!;
    expect(carry.fromArchive).toBe('2027-01-05T09-00-00.000Z');
    expect(carry.summary).toContain('SECOND-SUMMARY');
    expect(readdirSync(join(vault, '.harness', 'archive')).filter((f) => f.endsWith('.md'))).toHaveLength(2);
  });

  it('with no model, the mechanical record still carries the topics, the open question and the older note', async () => {
    const vault = vaultWith();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(join(vault, '.harness', 'carryover.json'), JSON.stringify({ fromArchive: 'older', createdAt: '2026-01-01T00:00:00.000Z', summary: 'OLDER-NOTE about eigenvalues' }));
    await resetThread({ vault, threadId: 'default', deps: failingSummarizer, now: () => NOW });

    const { summary } = readCarryover(vault)!;
    expect(summary).toMatch(/mechanical record/);
    expect(summary).toContain('Why does the chain rule multiply derivatives?');
    expect(summary).toContain('chain-rule → correct');
    expect(summary).toContain('Pages worked on: chain-rule');
    expect(summary).toContain('Differentiate x*sin(x).');
    expect(summary).toContain('OLDER-NOTE about eigenvalues');
  });

  it('works through the default seam when no model is configured at all', async () => {
    const vault = vaultWith();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = buildChatRoute(lwStub, cfgFor(vault), { now: () => NOW }); // no summarizer: the real seam, no compile model
    expect((await post(app, '/api/thread/reset')).status).toBe(200);
    expect(readCarryover(vault)!.summary).toMatch(/mechanical record/);
  });
});

describe('search_past_chats', () => {
  it('finds a phrase from an archived chat, with its date and file, and is read-only', async () => {
    const vault = vaultWith();
    await resetThread({ vault, threadId: 'default', deps: summarizer().deps, now: () => NOW });
    const before = readdirSync(join(vault, '.harness', 'archive')).sort();

    const hits = searchPastChats(vault, 'worked examples before definitions');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.file).toBe(`${STAMP}.md`);
    expect(hits[0]!.date).toBe('2026-12-31');
    expect(hits[0]!.snippet).toContain('worked examples before definitions');
    expect(hits[0]!.snippet.length).toBeLessThanOrEqual(400);

    const [tool] = buildRecallTools(vault);
    expect(tool!.name).toBe('search_past_chats');
    const out = await tool!.execute!({ query: 'Fourier series' }) as { results: unknown[] };
    expect(out.results.length).toBeGreaterThan(0);
    expect(readdirSync(join(vault, '.harness', 'archive')).sort()).toEqual(before);
  });

  it('returns at most five snippets, says so when nothing matches, and is not offered before any archive exists', async () => {
    const vault = mkdtempSync(join(tmpdir(), 'lwh-fresh-'));
    expect(buildRecallTools(vault)).toEqual([]);
    const dir = join(vault, '.harness', 'archive');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 8; i++) {
      writeFileSync(join(dir, `2026-01-0${i + 1}T00-00-00.000Z.md`), `---\narchived: 2026-01-0${i + 1}T00:00:00.000Z\n---\n\n${'filler '.repeat(120)}needle number ${i} here`);
    }
    expect(searchPastChats(vault, 'needle')).toHaveLength(5);
    expect(searchPastChats(vault, 'zzzzqq')).toEqual([]);
    const [tool] = buildRecallTools(vault);
    expect(await tool!.execute!({ query: 'zzzzqq' })).toMatchObject({ results: [] });
  });
});

describe('renderArchiveMarkdown', () => {
  it('shows a slash command and an attachment, and skips a message with nothing to show', () => {
    const md = renderArchiveMarkdown({
      stamp: STAMP, createdAt: NOW.toISOString(), summary: 'S',
      messages: [
        { id: 'a', role: 'user', parts: [{ type: 'data-command', data: { command: 'study' } }, { type: 'text', text: 'chain rule' }, { type: 'file', mediaType: 'image/png', url: 'data:...', filename: 'proof.png' }] },
        { id: 'b', role: 'assistant', parts: [{ type: 'reasoning', text: 'hidden' }] },
      ] as any,
    });
    expect(md).toContain('`/study`');
    expect(md).toContain('[attachment: proof.png]');
    expect(md).not.toContain('hidden');
    expect(md.match(/### Tutor/g)).toBeNull();
  });
});
