// @vitest-environment jsdom
//
// One continuous chat, as App wires it with the real Runtime and a route-table fetch stub: every
// hash an older build could have written lands on the same chat, a study session survives hash
// changes, and the topbar offers no way to start or switch conversations. Every other client test
// renders one component alone, so these seams (App's hash handling, its sticky mode) had none.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { App } from '../../src/client/App.js';
import type { UIMessage } from '../../src/shared/uiMessages.js';
import { sseResponse, sseText } from './chatCore/sse.js';

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const LONG_ANSWER = 'A monad is a way to chain computations that carry context — optional values, '
  + 'errors, state — so each step sees a plain value and the context rides along underneath. '
  + 'The two operations are return, which wraps a value, and bind, which feeds a wrapped value '
  + 'into the next step.';

const THREAD: UIMessage[] = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'what is a monad?' }] },
  { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: LONG_ANSWER }] },
];

let chats: { command?: string; threadId?: string }[];
let requested: string[];

beforeEach(() => {
  chats = [];
  requested = [];
  (Range.prototype as any).getBoundingClientRect ??=
    () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  (Range.prototype as any).getClientRects ??= () => [];
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    requested.push(`${method} ${url}`);
    if (url === '/api/thread/default' && method === 'GET') return { ok: true, json: async () => THREAD } as Response;
    if (url === '/api/chat') {
      chats.push(JSON.parse(String(init?.body)));
      return sseResponse(sseText([
        { type: 'start', messageId: `reply-${chats.length}` }, { type: 'start-step' },
        { type: 'text-start', id: '0' }, { type: 'text-delta', id: '0', delta: LONG_ANSWER },
        { type: 'text-end', id: '0' }, { type: 'finish-step' }, { type: 'finish', finishReason: 'stop' },
      ]));
    }
    if (url === '/api/session-plan') return { ok: true, json: async () => ({ plan: [] }) } as Response;
    if (url === '/api/thread/default/run') return { ok: true, json: async () => ({ running: false, messages: THREAD }) } as Response;
    return { ok: true, json: async () => ({}) } as Response;
  }));
  history.replaceState(null, '', '#/t/a');
});
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 10)); // Tiptap's deferred destroy
  vi.unstubAllGlobals();
  sessionStorage.clear();
  history.replaceState(null, '', '#');
});

async function go(hash: string) {
  await act(async () => {
    location.hash = hash;
    await new Promise((r) => setTimeout(r, 0));
  });
}

const threadRequests = () => requested.filter((r) => r.includes('/api/thread/'));
const monad = () => screen.findByText(/A monad is a way to chain/, { selector: '.msg.assistant *' });

describe('App: one continuous chat', () => {
  it('opens the one chat whatever thread an old hash names, and rewrites the hash', async () => {
    await act(async () => { render(<App />); });
    await monad();
    expect(threadRequests()).toContain('GET /api/thread/default');
    expect(threadRequests().every((r) => /\/api\/thread\/default(\/|$)/.test(r))).toBe(true);
    expect(location.hash).toBe('#/');
  });

  it('opens the same chat for an unnamed hash, and for the notebooks hashes of an older build', async () => {
    for (const hash of ['', '#/notebooks', '#/notebooks/nb-1']) {
      cleanup();
      requested = [];
      history.replaceState(null, '', hash || '#');
      await act(async () => { render(<App />); });
      await monad();
      expect(threadRequests()).toContain('GET /api/thread/default');
      expect(threadRequests().every((r) => /\/api\/thread\/default(\/|$)/.test(r))).toBe(true);
      expect(document.querySelector('.notebooks-main')).toBeNull();
      expect(location.hash).toBe('#/');
    }
  });

  it('keeps the chat, and does not reload it, as the hash moves between tabs, pages and old thread hashes', async () => {
    await act(async () => { render(<App />); });
    await monad();
    const transcript = document.querySelector('.thread-viewport');
    requested = [];

    await go('#/graph');
    expect(document.querySelector('#tab-graph')?.getAttribute('aria-selected')).toBe('true');
    await go('#/t/some-other-thread/library');
    expect(document.querySelector('#tab-library')?.getAttribute('aria-selected')).toBe('true');
    expect(location.hash).toBe('#/library');
    await go('#/notebooks');
    expect(location.hash).toBe('#/');

    expect(document.querySelector('.thread-viewport')).toBe(transcript);
    expect(threadRequests()).toEqual([]);
    expect(screen.queryByText(/A monad is a way to chain/, { selector: '.msg.assistant *' })).not.toBeNull();
  });

  it('keeps a study session through every hash change, and sends the one thread id', async () => {
    await act(async () => { render(<App />); });
    fireEvent.click(await screen.findByRole('button', { name: 'study this' }));
    await waitFor(() => expect(chats).toHaveLength(1));
    expect(chats[0]!.command).toBe('study');
    expect(chats[0]!.threadId).toBe('default');
    expect(await screen.findByRole('button', { name: 'end study session' })).not.toBeNull();

    await go('#/t/b');
    await go('#/notebooks');
    await go('#/graph');
    expect(screen.queryByRole('button', { name: 'end study session' })).not.toBeNull();
  });

  it('has no way to switch or start conversations in the topbar', async () => {
    await act(async () => { render(<App />); });
    await monad();
    const topbar = document.querySelector('.topbar')!;
    expect(topbar.querySelector('.history-menu')).toBeNull();
    expect(screen.queryByRole('button', { name: /conversations|history|new conversation/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /notebook/i })).toBeNull();
    // What stays: the wordmark home, search, add material.
    expect(screen.getByRole('link', { name: /back to your conversation/ }).getAttribute('href')).toBe('#/stage');
    expect(screen.getByRole('button', { name: /Search/ })).not.toBeNull();
    expect(screen.getByRole('button', { name: /add material/i })).not.toBeNull();
  });

  it('keeps the topbar mounted through hash changes', async () => {
    await act(async () => { render(<App />); });
    await monad();
    const topbar = document.querySelector('.topbar');
    await go('#/t/b/graph');
    expect(document.querySelector('.topbar')).toBe(topbar);
  });
});
