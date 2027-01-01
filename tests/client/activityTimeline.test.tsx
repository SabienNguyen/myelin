// @vitest-environment jsdom
// The assistant turn's working as a timeline, through the real assistant-ui wiring: external-store
// runtime, the production uiMessageToThreadMessage conversion, the real toolkit (so block tools
// really have a registered UI), and GroupedParts doing the adjacent-run grouping.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, fireEvent, cleanup } from '@testing-library/react';
import {
  AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, Tools, useAui, useExternalStoreRuntime,
} from '@assistant-ui/react';
import { userEvent } from '@testing-library/user-event';
import { AssistantParts } from '../../src/client/components/ActivityTimeline.js';
import { uiMessageToThreadMessage } from '../../src/client/chatCore/runtimeAdapter.js';
import { toolkit } from '../../src/client/toolkit.js';
import type { UIMessage, UIPart } from '../../src/shared/uiMessages.js';

class StubResizeObserver { observe() {} unobserve() {} disconnect() {} }

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => {};
  // ToolStatusChip's page links ask /api/graph for titles; nothing here needs them.
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ nodes: [] }) })));
});
// assistant-ui's store scheduler flushes on a macrotask and refuses a flush of more than 50 dirty
// stores ("Maximum update depth exceeded", not a real loop). These tests are synchronous, so
// without a macrotask between them every test's updates pile into one flush; yield once after each.
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

function AssistantMessage() {
  return (
    <MessagePrimitive.Root className="msg assistant">
      <AssistantParts />
    </MessagePrimitive.Root>
  );
}

function Harness({ messages, isRunning }: { messages: UIMessage[]; isRunning: boolean }) {
  const runtime = useExternalStoreRuntime<UIMessage>({
    messages, isRunning, convertMessage: (m) => uiMessageToThreadMessage(m), onNew: async () => {},
  });
  const aui = useAui({ tools: Tools({ toolkit }) });
  return (
    <AssistantRuntimeProvider runtime={runtime} aui={aui}>
      <ThreadPrimitive.Root>
        <ThreadPrimitive.Messages components={{ AssistantMessage, UserMessage: () => null }} />
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

// Each test names its own message id: the learner's open/closed choice is kept per message for
// the page's life, so a shared id would leak one test's click into the next.
let seq = 0;
const turn = (parts: UIPart[]): UIMessage => ({ id: `a-timeline-${++seq}`, role: 'assistant', parts });

const thought = (text: string): UIPart => ({ type: 'reasoning', state: 'done', text });
const text = (t: string): UIPart => ({ type: 'text', state: 'done', text: t });
const done = (name: string, input: unknown, output: unknown, providerExecuted = false): UIPart => ({
  type: `tool-${name}`, toolCallId: `tc-${name}-${++seq}`, state: 'output-available', input, output,
  ...(providerExecuted ? { providerExecuted: true } : {}),
} as UIPart);
const webSearch = (query: string, n = 3) =>
  done('web_search', { query }, Array.from({ length: n }, (_, i) => ({ url: `https://example.org/${i}`, title: `r${i}` })), true);

const toggleFor = (name: RegExp) => screen.getByRole('button', { name });

describe('timeline grouping', () => {
  it('folds a contiguous run of thoughts and tool calls into one timeline', () => {
    render(<Harness isRunning={false} messages={[turn([
      thought('plan'), done('search', { query: 'derivatives' }, { content: [] }), webSearch('chain rule'),
      text('Here is the idea.'),
    ])]} />);
    expect(document.querySelectorAll('.timeline')).toHaveLength(1);
    expect(document.querySelectorAll('.timeline-step')).toHaveLength(3);
    expect(screen.getByText('Here is the idea.')).toBeTruthy();
  });

  it('prose between two runs makes two timelines', () => {
    render(<Harness isRunning={false} messages={[turn([
      thought('first'), webSearch('a'), text('Midway.'), thought('second'), done('read_url', { url: 'https://example.org/p' }, { text: 'x' }),
    ])]} />);
    expect(document.querySelectorAll('.timeline')).toHaveLength(2);
  });

  it('never swallows a graded block: it breaks the run and renders outside the timeline', async () => {
    render(<Harness isRunning={false} messages={[turn([
      thought('before'),
      { type: 'tool-quick_check', toolCallId: 'qc1', state: 'input-available', input: { question: 'What is 2+2?', mode: 'choice', choices: ['3', '4'], pageSlug: 'arith' } },
      thought('after'),
    ])]} />);
    const timelines = document.querySelectorAll('.timeline');
    expect(timelines).toHaveLength(2);
    // The question is on screen, in no timeline, and each side keeps its own single step.
    // The toolkit's registry fills in an effect, so the card appears a tick after first paint.
    const question = await screen.findByText('What is 2+2?');
    expect(question.closest('.timeline')).toBeNull();
    timelines.forEach((t) => expect(t.querySelectorAll('.timeline-step')).toHaveLength(1));
  });
});

describe('finished turn', () => {
  it('renders collapsed with a summary row that names the steps', () => {
    render(<Harness isRunning={false} messages={[turn([
      thought('a'), thought('b'), webSearch('x'), webSearch('y'), webSearch('z'),
      done('read_url', { url: 'https://www.example.org/page' }, { url: 'https://www.example.org/page', text: 't' }),
    ])]} />);
    const toggle = toggleFor(/Worked through 6 steps/);
    expect(toggle.textContent).toContain('2 thoughts, 3 web searches, read 1 page');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)!.hidden).toBe(true);
  });

  it('expands on click and folds again, keeping the steps in reading order', () => {
    render(<Harness isRunning={false} messages={[turn([thought('why'), webSearch('limits', 4)])]} />);
    const toggle = toggleFor(/Worked through 2 steps/);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const list = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(list.hidden).toBe(false);
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]!.textContent).toContain('Thought');
    expect(rows[1]!.textContent).toContain('searched the web');
    expect(rows[1]!.textContent).toContain('limits');
    expect(rows[1]!.textContent).toContain('4 results');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('is a real button: keyboard activation toggles it, and it takes focus', async () => {
    render(<Harness isRunning={false} messages={[turn([thought('why'), webSearch('limits')])]} />);
    const toggle = toggleFor(/Worked through 2 steps/);
    expect(toggle.tagName).toBe('BUTTON');
    const user = userEvent.setup();
    await user.tab();
    expect(document.activeElement).toBe(toggle);
    await user.keyboard('{Enter}');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard(' ');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps the learner\'s choice when the transcript remounts', () => {
    const messages = [turn([thought('why'), webSearch('limits')])];
    const first = render(<Harness isRunning={false} messages={messages} />);
    fireEvent.click(toggleFor(/Worked through 2 steps/));
    first.unmount();
    render(<Harness isRunning={false} messages={messages} />);
    expect(toggleFor(/Worked through 2 steps/).getAttribute('aria-expanded')).toBe('true');
  });
});

describe('rows', () => {
  const open = (name: RegExp) => { fireEvent.click(toggleFor(name)); };

  it('a thought with text expands inline; collapsed by default', () => {
    render(<Harness isRunning={false} messages={[turn([thought('Check the sign first.')])]} />);
    open(/Worked through 1 step/);
    const row = screen.getByRole('button', { name: /^Thought/ });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(row.getAttribute('aria-controls')!)!.hidden).toBe(true);
    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Check the sign first.').hidden).toBe(false);
  });

  it('a thought with empty text reads "Thought" with no expander and no empty box', () => {
    render(<Harness isRunning={false} messages={[turn([thought(''), thought('   ')])]} />);
    open(/Worked through 2 steps/);
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    rows.forEach((row) => {
      expect(row.textContent).toBe('Thought');
      expect(within(row).queryByRole('button')).toBeNull();
      expect(row.querySelector('p')).toBeNull();
    });
  });

  it('a failed tool shows its error text with error styling, not a success label', () => {
    render(<Harness isRunning={false} messages={[turn([
      { type: 'tool-read_url', toolCallId: 'e1', state: 'output-error', input: { url: 'https://example.org/gone' }, errorText: 'fetch failed: HTTP 404' },
    ])]} />);
    const toggle = toggleFor(/Worked through 1 step/);
    expect(toggle.textContent).toContain('1 failed');
    fireEvent.click(toggle);
    const row = screen.getByRole('listitem');
    expect(row.getAttribute('data-state')).toBe('failed');
    expect(row.textContent).toContain('could not read the page');
    expect(row.textContent).not.toContain('read a web page');
    expect(row.querySelector('.timeline-error')!.textContent).toBe('fetch failed: HTTP 404');
    expect(row.querySelector('.tool-note.failed')).toBeTruthy();
  });

  it('read_url reports a failure it returns as a plain { error } result', () => {
    render(<Harness isRunning={false} messages={[turn([
      done('read_url', { url: 'https://example.org/x' }, { error: 'refused: private address' }),
    ])]} />);
    open(/Worked through 1 step/);
    expect(screen.getByRole('listitem').querySelector('.timeline-error')!.textContent).toBe('refused: private address');
  });

  it('names the host of a page read, the query of a search, and the provider-executed web search count', () => {
    render(<Harness isRunning={false} messages={[turn([
      done('search', { query: 'mean value theorem' }, { content: [{ type: 'text', text: '[]' }] }),
      done('find_canonical_sources', { topic: 'spaced repetition' }, { content: [] }),
      webSearch('rolle theorem', 1),
      done('read_url', { url: 'https://www.example.org/a/b?c=d' }, { text: 'x' }),
    ])]} />);
    open(/Worked through 4 steps/);
    const rows = screen.getAllByRole('listitem').map((r) => r.textContent);
    expect(rows[0]).toContain('searched your notes');
    expect(rows[0]).toContain('mean value theorem');
    expect(rows[1]).toContain('searched canonical sources');
    expect(rows[1]).toContain('spaced repetition');
    expect(rows[2]).toContain('rolle theorem · 1 result');
    expect(rows[3]).toContain('read a web page');
    expect(rows[3]).toContain('example.org');
    expect(rows[3]).not.toContain('/a/b');
  });
});

describe('code runs of a provider web search', () => {
  const codeRun = (code: string, output: unknown = { type: 'code_execution_result', stdout: '', return_code: 0 }) =>
    done('code_execution', { code }, output, true);

  it('folds into its web search: one row per search, summary counts searches only', () => {
    render(<Harness isRunning={false} messages={[turn([
      codeRun('a = 1'), webSearch('one'), codeRun('b = 2'), webSearch('two'), codeRun('c = 3'), webSearch('three'),
    ])]} />);
    const toggle = toggleFor(/Worked through 3 steps/);
    expect(toggle.textContent).toContain('3 web searches');
    expect(toggle.textContent).not.toContain('code run');
    fireEvent.click(toggle);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('shows the code behind a collapsed button, and a failed run in error styling', () => {
    render(<Harness isRunning={false} messages={[turn([
      codeRun('keep = [r for r in results]'), webSearch('one'),
      codeRun('boom()', { type: 'code_execution_tool_result_error', error_code: 'unavailable' }), webSearch('two'),
    ])]} />);
    fireEvent.click(toggleFor(/Worked through 2 steps/));
    const ran = screen.getByRole('button', { name: 'ran code' });
    expect(ran.getAttribute('aria-expanded')).toBe('false');
    const pre = document.getElementById(ran.getAttribute('aria-controls')!)!;
    expect(pre.hidden).toBe(true);
    fireEvent.click(ran);
    expect(pre.hidden).toBe(false);
    expect(pre.textContent).toBe('keep = [r for r in results]');
    const failed = screen.getByRole('button', { name: 'code run failed' });
    expect(failed.querySelector('.timeline-error')).toBeTruthy();
    expect(screen.getByText('unavailable').classList.contains('timeline-error')).toBe(true);
  });

  it('marks the search active while its code run is the part in progress', () => {
    const messages = [turn([
      webSearch('one'),
      { type: 'tool-code_execution', toolCallId: 'live-code', state: 'input-available', input: { code: 'x' }, providerExecuted: true } as UIPart,
    ])];
    render(<Harness isRunning messages={messages} />);
    // The run has no search after it yet, so it is its own active row.
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('data-state'))).toEqual(['done', 'active']);
    expect(rows[1]!.textContent).toContain('running code…');
  });
});

describe('running turn', () => {
  const running = (parts: UIPart[]) => {
    const messages = [turn(parts)];
    return { messages, ui: (isRunning: boolean) => <Harness isRunning={isRunning} messages={messages} /> };
  };

  it('renders expanded, marks the step in progress, and folds when the turn finishes', () => {
    const { ui } = running([
      thought('plan'),
      webSearch('limits'),
      { type: 'tool-web_search', toolCallId: 'live', state: 'input-available', input: { query: 'rolle' }, providerExecuted: true } as UIPart,
    ]);
    const view = render(ui(true));
    const toggle = toggleFor(/Working through 3 steps/);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('data-state'))).toEqual(['done', 'done', 'active']);
    expect(rows[2]!.getAttribute('aria-current')).toBe('step');
    expect(rows[2]!.textContent).toContain('searching the web…');
    expect(rows.filter((r) => r.hasAttribute('aria-current'))).toHaveLength(1);

    view.rerender(ui(false));
    const finished = toggleFor(/Worked through 3 steps/);
    expect(finished.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[aria-current="step"]')).toBeNull();
  });

  it('marks the thought being streamed as the active step, "Thinking…", with no expander while empty', () => {
    const { ui } = running([thought('')]);
    render(ui(true));
    const row = screen.getByRole('listitem');
    expect(row.getAttribute('data-state')).toBe('active');
    expect(row.textContent).toBe('Thinking…');
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('announces the active step once through a single polite status region', () => {
    const { ui } = running([
      webSearch('limits'),
      { type: 'tool-read_url', toolCallId: 'live', state: 'input-available', input: { url: 'https://example.org/p' } },
    ]);
    render(ui(true));
    const regions = screen.getAllByRole('status');
    expect(regions).toHaveLength(1);
    expect(regions[0]!.textContent).toBe('reading a web page…');
  });

  it('has no live region once the turn is finished (reloaded history is silent)', () => {
    render(<Harness isRunning={false} messages={[turn([thought('a'), webSearch('x')])]} />);
    expect(screen.queryAllByRole('status')).toHaveLength(0);
  });

  it('lets the learner fold a running timeline and keeps that choice after it finishes', () => {
    const { ui } = running([thought('plan'), webSearch('limits')]);
    const view = render(ui(true));
    fireEvent.click(toggleFor(/Working through 2 steps/));
    expect(toggleFor(/Working through 2 steps/).getAttribute('aria-expanded')).toBe('false');
    view.rerender(ui(false));
    expect(toggleFor(/Worked through 2 steps/).getAttribute('aria-expanded')).toBe('false');
  });

  it('folds as soon as the reply starts below it, while the turn is still running', () => {
    const steps: UIPart[] = [thought('plan'), webSearch('limits')];
    // A text block just opened with no characters yet: still working, still open.
    const opened = running([...steps, { type: 'text', text: '', state: 'streaming' } as UIPart]);
    const view = render(opened.ui(true));
    expect(toggleFor(/Working through 2 steps/).getAttribute('aria-expanded')).toBe('true');
    // The first words of the reply arrive on the same message: folded to its finished summary.
    const id = opened.messages[0]!.id;
    const replying = [{ ...opened.messages[0]!, id, parts: [...steps, { type: 'text', text: 'Here is', state: 'streaming' } as UIPart] }];
    view.rerender(<Harness isRunning messages={replying} />);
    expect(toggleFor(/Worked through 2 steps/).getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[aria-current="step"]')).toBeNull();
    expect(screen.queryAllByRole('status')).toHaveLength(0);
  });

  it('keeps a later run open and live while an earlier run above the prose stays folded', () => {
    const { ui } = running([
      thought('plan'), { type: 'text', text: 'Let me look that up.', state: 'done' } as UIPart,
      { type: 'tool-read_url', toolCallId: 'live2', state: 'input-available', input: { url: 'https://example.org/p' } } as UIPart,
    ]);
    render(ui(true));
    expect(toggleFor(/Worked through 1 step/).getAttribute('aria-expanded')).toBe('false');
    expect(toggleFor(/Working through 1 step/).getAttribute('aria-expanded')).toBe('true');
  });
});
