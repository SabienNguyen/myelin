import { describe, it, expect } from 'vitest';
import { BLOCK_TOOL_NAMES } from '../../src/shared/blocks.js';
import { UI_TOOLS } from '../../src/shared/uiTools.js';
import { buildSteps, codeOf, isWorkingPart, stepFacts, summarizeSteps, toolFailure, workingGroupBy } from '../../src/client/lib/workingSteps.js';

const tool = (toolName: string, extra: Record<string, unknown> = {}) => ({ type: 'tool-call', toolName, ...extra });

describe('workingGroupBy', () => {
  it('puts reasoning and status-chip tools in the working group, MCP, fallback and provider-executed alike', () => {
    for (const part of [
      { type: 'reasoning', text: '' },
      tool('web_search'), tool('WebSearch'), tool('read_url'), tool('search'), tool('record_evidence'),
      tool('some_future_mcp_tool'),
    ]) expect(workingGroupBy(part)).toEqual(['group-working']);
  });

  it('leaves prose, data and every block and UI tool out of it', () => {
    for (const part of [{ type: 'text', text: 'hi' }, { type: 'data', name: 'aside' }, { type: 'image' }]) {
      expect(workingGroupBy(part)).toEqual([]);
    }
    for (const name of [...BLOCK_TOOL_NAMES, ...Object.keys(UI_TOOLS)]) {
      expect(isWorkingPart(tool(name)), name).toBe(false);
    }
  });
});

describe('toolFailure', () => {
  it('recognises every shape a failure arrives in', () => {
    expect(toolFailure({ error: 'boom' }, true)).toEqual({ failed: true, errorText: 'boom' });
    expect(toolFailure({ isError: true, content: [{ type: 'text', text: 'page not found' }] })).toEqual({ failed: true, errorText: 'page not found' });
    expect(toolFailure({ error: 'fetch failed: HTTP 404' })).toEqual({ failed: true, errorText: 'fetch failed: HTTP 404' });
    expect(toolFailure({ type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' }))
      .toEqual({ failed: true, errorText: 'max_uses_exceeded' });
  });

  it('does not call a result or a pending call a failure', () => {
    expect(toolFailure(undefined)).toEqual({ failed: false });
    expect(toolFailure([{ url: 'https://example.org' }])).toEqual({ failed: false });
    expect(toolFailure({ content: [{ type: 'text', text: '{}' }] })).toEqual({ failed: false });
  });
});

describe('stepFacts', () => {
  it('takes a host, not a URL, for a page read, and none from a half-streamed URL', () => {
    expect(stepFacts(tool('read_url', { args: { url: 'https://www.example.org/a?b=c' } })).detail).toBe('example.org');
    expect(stepFacts(tool('read_url', { args: { url: 'https://exa' } })).detail).toBe('exa');
    expect(stepFacts(tool('read_url', { args: { url: 'htt' } })).detail).toBeUndefined();
  });

  it('counts results from both provider shapes, and not for a failed search', () => {
    expect(stepFacts(tool('web_search', { args: { query: 'q' }, result: [{}, {}] })).resultCount).toBe(2);
    expect(stepFacts(tool('web_search', { args: { query: 'q' }, result: { query: 'q', sources: [{}] } })).resultCount).toBe(1);
    expect(stepFacts(tool('web_search', { args: { query: 'q' }, result: { type: 'web_search_tool_result_error', error_code: 'unavailable' } })).resultCount).toBeUndefined();
  });

  it('scrubs leaked ChatML control tokens from model-supplied detail', () => {
    expect(stepFacts(tool('search', { args: { query: 'limits<|im_end|>' } })).detail).toBe('limits');
  });
});

describe('summarizeSteps', () => {
  const facts = (...kinds: Array<[Parameters<typeof stepFacts>[0], number]>) =>
    kinds.flatMap(([part, n]) => Array.from({ length: n }, () => stepFacts(part)));

  it('says how many steps and of what, singular and plural', () => {
    const steps = facts([{ type: 'reasoning' }, 2], [tool('web_search', { result: [] }), 3], [tool('read_url', { result: {} }), 1]);
    expect(summarizeSteps(steps, false)).toEqual({
      title: 'Worked through 6 steps',
      breakdown: '2 thoughts, 3 web searches, read 1 page',
    });
    expect(summarizeSteps(facts([tool('search', { result: {} }), 1]), false))
      .toEqual({ title: 'Worked through 1 step', breakdown: '1 note search' });
  });

  it('uses the present tense while running and counts failures', () => {
    const steps = facts([tool('find_canonical_sources', { result: {} }), 1], [tool('record_evidence', { isError: true, result: { error: 'x' } }), 1]);
    expect(summarizeSteps(steps, true)).toEqual({
      title: 'Working through 2 steps',
      breakdown: '1 source search, 1 other step, 1 failed',
    });
  });
});

describe('buildSteps: code runs fold into the web search they filter', () => {
  const item = (index: number, part: Parameters<typeof stepFacts>[0]) => ({ index, part });
  const code = tool('code_execution', { args: { code: 'print(1)' }, result: { type: 'code_execution_result' } });
  const search = tool('web_search', { args: { query: 'q' }, result: [] });

  it('turns "code, search" x3 into three steps that cover all six parts', () => {
    const steps = buildSteps([0, 2, 4].flatMap((i) => [item(i, code), item(i + 1, search)]));
    expect(steps).toHaveLength(3);
    expect(steps.map((s) => s.indices)).toEqual([[0, 1], [2, 3], [4, 5]]);
    expect(steps.every((s) => s.code.length === 1)).toBe(true);
    expect(summarizeSteps(steps.map((s) => stepFacts(s.part)), false))
      .toEqual({ title: 'Worked through 3 steps', breakdown: '3 web searches' });
  });

  it('keeps a code run with no search after it as a row of its own', () => {
    const steps = buildSteps([item(0, search), item(1, code)]);
    expect(steps.map((s) => s.indices)).toEqual([[0], [1]]);
    expect(summarizeSteps(steps.map((s) => stepFacts(s.part)), true).breakdown).toBe('1 web search, 1 code run');
  });

  it('does not fold a code run into a step that is not a web search', () => {
    const steps = buildSteps([item(0, code), item(1, tool('read_url', { args: { url: 'https://example.org' } }))]);
    expect(steps.map((s) => s.indices)).toEqual([[0], [1]]);
  });

  it('reads the source from code or command, and treats a code-execution error result as a failure', () => {
    expect(codeOf(tool('code_execution', { args: { code: 'x = 1\n' } }))).toBe('x = 1');
    expect(codeOf(tool('code_execution', { args: { command: 'ls' } }))).toBe('ls');
    expect(codeOf(tool('code_execution', { args: {} }))).toBeUndefined();
    expect(toolFailure({ type: 'code_execution_tool_result_error', error_code: 'unavailable' }))
      .toEqual({ failed: true, errorText: 'unavailable' });
  });
});
