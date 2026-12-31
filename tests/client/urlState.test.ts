import { describe, it, expect } from 'vitest';
import { parseHash, serializeHash, upgradedHash, STAGE_HASH, type UrlState } from '../../src/client/lib/urlState.js';

const STAGE_DEFAULT = { tab: 'stage', pageSlug: null, tabExplicit: false };

describe('parseHash', () => {
  it('defaults on an empty hash, a bare "#", a bare "#/" and unrelated junk', () => {
    for (const h of ['', '#', '#/', '#garbage']) expect(parseHash(h)).toEqual(STAGE_DEFAULT);
  });

  it('parses a tab segment', () => {
    expect(parseHash('#/graph')).toEqual({ tab: 'graph', pageSlug: null, tabExplicit: true });
    expect(parseHash('#/library')).toEqual({ tab: 'library', pageSlug: null, tabExplicit: true });
  });

  it('parses page + slug', () => {
    expect(parseHash('#/page/derivatives')).toEqual({ tab: 'page', pageSlug: 'derivatives', tabExplicit: true });
  });

  it('tolerates a page segment with no slug (falls back to null slug)', () => {
    expect(parseHash('#/page')).toEqual({ tab: 'page', pageSlug: null, tabExplicit: true });
  });

  it('decodes a percent-encoded slug', () => {
    expect(parseHash('#/page/a%20b')).toEqual({ tab: 'page', pageSlug: 'a b', tabExplicit: true });
  });

  it('ignores an unrecognized tab segment, defaulting to stage', () => {
    expect(parseHash('#/bogus-tab')).toEqual(STAGE_DEFAULT);
  });

  it('never throws on malformed percent-encoding', () => {
    expect(parseHash('#/page/%')).toEqual(STAGE_DEFAULT);
  });

  // tabExplicit is the map-as-home signal (SidePanel): a hash that NAMED a tab must never be
  // re-homed, and a hash that merely fell back to the stage default may be.
  it('marks a hash that names the stage tab explicitly as explicit', () => {
    expect(parseHash(STAGE_HASH)).toEqual({ tab: 'stage', pageSlug: null, tabExplicit: true });
  });

  it('carries no conversation: the state has no thread id at all', () => {
    expect(Object.keys(parseHash('#/t/anything/graph')).sort()).toEqual(['pageSlug', 'tab', 'tabExplicit']);
  });
});

// Hashes the multi-conversation build wrote. They must open the one chat on the same tab, so a
// bookmark or a link in an old note does not break.
describe('parseHash on an old #/t/<thread> hash', () => {
  it('lands on the chat, whatever the thread id was', () => {
    for (const h of ['#/t/default', '#/t/t-abc123', '#/t/inva!id', '#/t/', '#/t']) expect(parseHash(h)).toEqual(STAGE_DEFAULT);
    expect(parseHash(`#/t/${'a'.repeat(65)}`)).toEqual(STAGE_DEFAULT);
  });

  it('keeps the tab and the page', () => {
    expect(parseHash('#/t/t-abc123/graph')).toEqual({ tab: 'graph', pageSlug: null, tabExplicit: true });
    expect(parseHash('#/t/t-abc123/library')).toEqual({ tab: 'library', pageSlug: null, tabExplicit: true });
    expect(parseHash('#/t/default/stage')).toEqual({ tab: 'stage', pageSlug: null, tabExplicit: true });
    expect(parseHash('#/t/t-abc123/page/derivatives')).toEqual({ tab: 'page', pageSlug: 'derivatives', tabExplicit: true });
    expect(parseHash('#/t/inva!id/graph')).toEqual({ tab: 'graph', pageSlug: null, tabExplicit: true });
  });
});

describe('parseHash on an old #/notebooks hash', () => {
  it('lands on the chat, not on a screen that no longer exists', () => {
    for (const h of ['#/notebooks', '#/notebooks/nb-abc', '#/notebooks/..%2Fetc']) expect(parseHash(h)).toEqual(STAGE_DEFAULT);
  });
});

describe('serializeHash', () => {
  it('serializes the un-named stage as the bare root', () => {
    expect(serializeHash({ tab: 'stage', pageSlug: null })).toBe('#/');
  });

  it('serializes a non-page, non-stage tab', () => {
    expect(serializeHash({ tab: 'graph', pageSlug: null })).toBe('#/graph');
    expect(serializeHash({ tab: 'library', pageSlug: null })).toBe('#/library');
  });

  it('serializes the page tab with a slug, encoding special characters', () => {
    expect(serializeHash({ tab: 'page', pageSlug: 'derivatives' })).toBe('#/page/derivatives');
    expect(serializeHash({ tab: 'page', pageSlug: 'a b/c' })).toBe('#/page/a%20b%2Fc');
  });

  it('falls back to the root when tab is page but no slug is set', () => {
    expect(serializeHash({ tab: 'page', pageSlug: null })).toBe('#/');
  });
});

describe('parseHash/serializeHash round-trip', () => {
  // The un-named stage serializes to the bare root, so it parses back as NOT explicit; every other
  // tab is named in the hash and parses back explicit.
  const cases: UrlState[] = [
    { tab: 'stage', pageSlug: null, tabExplicit: false },
    { tab: 'graph', pageSlug: null, tabExplicit: true },
    { tab: 'library', pageSlug: null, tabExplicit: true },
    { tab: 'page', pageSlug: 'derivatives', tabExplicit: true },
    { tab: 'page', pageSlug: 'a b/c', tabExplicit: true },
  ];

  it.each(cases)('round-trips %j', (state) => {
    expect(parseHash(serializeHash(state))).toEqual(state);
  });
});

describe('upgradedHash', () => {
  it('rewrites an old thread hash to the same tab without the thread', () => {
    expect(upgradedHash('#/t/t-abc/graph')).toBe('#/graph');
    expect(upgradedHash('#/t/default/page/chain-rule')).toBe('#/page/chain-rule');
    expect(upgradedHash('#/t/default')).toBe('#/');
  });

  it('keeps an explicitly named Stage explicit', () => {
    expect(upgradedHash('#/t/default/stage')).toBe(STAGE_HASH);
  });

  it('sends every notebooks hash to the chat', () => {
    expect(upgradedHash('#/notebooks')).toBe('#/');
    expect(upgradedHash('#/notebooks/nb-abc')).toBe('#/');
  });

  it('leaves a current hash alone', () => {
    for (const h of ['', '#/', '#/graph', '#/stage', '#/page/chain-rule']) expect(upgradedHash(h)).toBeNull();
  });
});
