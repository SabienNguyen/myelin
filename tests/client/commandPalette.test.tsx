// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { CommandPalette, rankItems, type PaletteItem } from '../../src/client/components/CommandPalette.js';

const item = (kind: PaletteItem['kind'], label: string): PaletteItem =>
  ({ kind, key: `${kind}:${label}`, label, detail: '', href: `#/${label}` });

describe('rankItems', () => {
  const items = [item('page', 'Chain rule'), item('page', 'Rule of three'), item('page', 'Limits')];
  it('puts prefix matches before word matches', () => {
    expect(rankItems(items, 'rule').map((i) => i.label)).toEqual(['Rule of three', 'Chain rule']);
  });
  it('matches letters in order with gaps, and drops what does not match at all', () => {
    expect(rankItems(items, 'chrl').map((i) => i.label)).toEqual(['Chain rule']);
    expect(rankItems(items, 'zzz')).toEqual([]);
  });
  it('shows everything, in original order, for an empty query', () => {
    expect(rankItems(items, '').map((i) => i.label)).toEqual(['Chain rule', 'Rule of three', 'Limits']);
  });
  it('ranks an action below a place that matches as well, and leads with it when only it matches', () => {
    const withAction = [...items, item('action', 'Open the graph')];
    expect(rankItems(withAction, 'op')[0].kind).toBe('action'); // only the action starts with "op"
    expect(rankItems([item('page', 'Graph theory'), item('action', 'Graph tools')], 'gra').map((i) => i.kind))
      .toEqual(['page', 'action']);
  });
});

describe('CommandPalette', () => {
  // jsdom has no scrollIntoView; record what the palette scrolls to instead.
  let scrolled: Element[] = [];
  let requested: string[] = [];
  beforeEach(() => {
    scrolled = [];
    requested = [];
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    location.hash = '#/graph';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      requested.push(url);
      const body = { nodes: [{ slug: 'chain-rule', title: 'Chain rule', status: 'solid', mastery: { effective: 'practicing' } }, { slug: 'stubby', title: 'Stubby', status: 'stub' }] };
      return { ok: true, status: 200, json: async () => body } as Response;
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('opens on Ctrl+K, lists pages then actions, and goes on Enter', async () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /^Chain rule/ });
    // Stub pages are not destinations, and the palette asks for the graph alone.
    expect(screen.queryByRole('option', { name: /Stubby/ })).toBeNull();
    expect(requested).toEqual(['/api/graph']);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'PagesChain rulepracticing', 'ActionsOpen the graph', 'Start fresharchive this chat', 'Open the libraryprogress, reviews, sources',
    ]);
    // No conversation or notebook group survives the one-chat change.
    expect(screen.queryByText('Conversations')).toBeNull();
    expect(screen.queryByText('Notebooks')).toBeNull();

    fireEvent.change(input, { target: { value: 'library' } });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['ActionsOpen the libraryprogress, reviews, sources']);
    // A selection moved under one query starts over on the next.
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe('palette-opt-1');
    fireEvent.change(input, { target: { value: 'chain' } });
    expect(input.getAttribute('aria-activedescendant')).toBe('palette-opt-0');
    expect(screen.getByRole('option', { name: /Chain rule/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(location.hash).toBe('#/page/chain-rule'));
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('opens the graph and the library by hash, with no conversation in it', async () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /^Chain rule/ });
    fireEvent.change(input, { target: { value: 'library' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(location.hash).toBe('#/library'));
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const again = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /^Chain rule/ });
    fireEvent.change(again, { target: { value: 'graph' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    await waitFor(() => expect(location.hash).toBe('#/graph'));
  });

  it('still offers its actions when the graph cannot load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await screen.findByRole('option', { name: /Open the graph/ });
    expect(screen.queryByRole('option', { name: /Chain rule/ })).toBeNull();
  });

  it('moves the selection with the arrow keys and closes on Escape, returning focus', async () => {
    render(<CommandPalette />);
    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    const input = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /^Chain rule/ });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option')[1].getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe('palette-opt-1');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Search/ }));
  });

  it('still closes on Escape after focus has left the input, and Tab stays in the panel', async () => {
    render(<><CommandPalette /><button type="button">elsewhere</button></>);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /^Chain rule/ });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(document.activeElement).toBe(input);
    screen.getByRole('button', { name: 'elsewhere' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Search/ }));
  });

  it('ignores the Enter that commits an IME composition', async () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /^Chain rule/ });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(screen.getByRole('combobox')).toBe(input);
    expect(location.hash).toBe('#/graph');
  });

  it('scrolls the active option into view as the arrows move it', async () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: /^Chain rule/ });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(scrolled.at(-1)).toBe(screen.getAllByRole('option')[2]);
  });

  it('an arrow pressed while results load does not break Enter once they arrive', async () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowDown' }); // nothing loaded yet
    await screen.findByRole('option', { name: /^Chain rule/ });
    expect(input.getAttribute('aria-activedescendant')).toBe('palette-opt-0');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(location.hash).toBe('#/page/chain-rule'));
  });
});
