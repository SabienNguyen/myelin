// @vitest-environment jsdom
//
// "Start fresh" from the learner's side: the dialog says what it does, the reset archives (POST
// /api/thread/reset), the client drops its chat and shows an empty one, and a refusal from the
// server (a turn is running) is shown rather than swallowed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { App } from '../../src/client/App.js';
import { StartFresh } from '../../src/client/components/StartFresh.js';
import { CommandPalette } from '../../src/client/components/CommandPalette.js';
import type { UIMessage } from '../../src/shared/uiMessages.js';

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

let archived: boolean;
let resetReply: () => Response;
let requests: string[];

beforeEach(() => {
  archived = false;
  requests = [];
  resetReply = () => { archived = true; return { ok: true, status: 200, json: async () => ({ ok: true, archived: true }) } as Response; };
  (Range.prototype as any).getBoundingClientRect ??= () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  (Range.prototype as any).getClientRects ??= () => [];
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url}`);
    if (url === '/api/thread/reset' && method === 'POST') return resetReply();
    if (url === '/api/thread/default' && method === 'GET') return { ok: true, json: async () => (archived ? [] : THREAD) } as Response;
    if (url === '/api/thread/default/run') return { ok: true, json: async () => ({ running: false, messages: archived ? [] : THREAD }) } as Response;
    if (url === '/api/session-plan') return { ok: true, json: async () => ({ plan: [] }) } as Response;
    if (url === '/api/graph') return { ok: true, json: async () => ({ nodes: [{ slug: 'monads', title: 'Monads', status: 'solid', mastery: { effective: 'practicing' } }] }) } as Response;
    return { ok: true, json: async () => ({}) } as Response;
  }));
  history.replaceState(null, '', '#/stage');
});
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 10)); // Tiptap's deferred destroy
  vi.unstubAllGlobals();
  sessionStorage.clear();
  history.replaceState(null, '', '#');
});

const open = () => fireEvent.click(screen.getByRole('button', { name: 'Start fresh' }));

describe('Start fresh — the confirmation', () => {
  it('says the chat is archived, not deleted, and focuses Cancel so a stray Enter does nothing', () => {
    render(<StartFresh onFresh={() => {}} />);
    open();
    const dialog = screen.getByRole('alertdialog', { name: 'Start fresh?' });
    expect(dialog.textContent).toContain('This chat is archived, not deleted.');
    expect(dialog.textContent).toContain('Your progress lives in your knowledge graph, and the tutor gets a summary of this chat.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(requests).toEqual([]);
  });

  it('Cancel and Escape close it without archiving and return focus to the trigger', () => {
    render(<StartFresh onFresh={() => {}} />);
    const trigger = screen.getByRole('button', { name: 'Start fresh' });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    open();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(requests).toEqual([]);
  });

  it('shows the server\'s refusal, keeps the dialog open and does not report a fresh chat', async () => {
    resetReply = () => ({ ok: false, status: 409, json: async () => ({ error: 'A turn is still running. Stop it, then start fresh.' }) } as Response);
    const onFresh = vi.fn();
    render(<StartFresh onFresh={onFresh} />);
    open();
    fireEvent.click(within('alertdialog', 'Start fresh'));
    expect((await screen.findByRole('alert')).textContent).toBe('A turn is still running. Stop it, then start fresh.');
    expect(screen.getByRole('alertdialog')).not.toBeNull();
    expect(onFresh).not.toHaveBeenCalled();
  });

  it('says so when the harness cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
    render(<StartFresh onFresh={() => {}} />);
    open();
    fireEvent.click(within('alertdialog', 'Start fresh'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/can.t reach the harness.*unchanged/i);
  });
});

// The confirm button shares its name with the trigger; pick the one inside the dialog.
function within(role: string, name: string): HTMLElement {
  const dialog = screen.getByRole(role);
  return [...dialog.querySelectorAll('button')].find((b) => b.textContent === name || b.textContent === 'Archiving…') as HTMLElement;
}

describe('Start fresh — in the app', () => {
  it('archives, empties the chat, resets the sticky mode, announces it and keeps the topbar', async () => {
    await act(async () => { render(<App />); });
    await screen.findByText(/A monad is a way to chain/, { selector: '.msg.assistant *' });
    const topbar = document.querySelector('.topbar');

    fireEvent.click(await screen.findByRole('button', { name: 'study this' }));
    expect(await screen.findByRole('button', { name: 'end study session' })).not.toBeNull();

    open();
    await act(async () => { fireEvent.click(within('alertdialog', 'Start fresh')); });
    expect(await screen.findByRole('heading', { name: 'What do you want to explore?' })).not.toBeNull();
    expect(requests).toContain('POST /api/thread/reset');
    expect(screen.queryByText(/A monad is a way to chain/, { selector: '.msg.assistant *' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'end study session' })).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.querySelector('.topbar')).toBe(topbar);
    expect(document.querySelector('.app > [role="status"]')!.textContent).toBe('Chat archived. A new chat has started.');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Ask your tutor…' })));
  });

  it('is offered by the command palette and opens the same confirmation', async () => {
    await act(async () => { render(<><CommandPalette /><StartFresh onFresh={() => {}} /></>); });
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /Start fresh/ });
    fireEvent.change(input, { target: { value: 'fresh' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alertdialog', { name: 'Start fresh?' })).not.toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
  });
});
