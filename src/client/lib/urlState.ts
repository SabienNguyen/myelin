import type { PanelTab } from './panelBus.js';

const TAB_VALUES: readonly PanelTab[] = ['stage', 'graph', 'page', 'library'];

export type UrlState = {
  tab: PanelTab;
  pageSlug: string | null;
  /** True only when the hash itself NAMED the tab (a `/graph` segment, a `/page/<slug>` deep
   * link). False when `tab` is just the stage default — the distinction map-as-home needs:
   * SidePanel may re-home an un-named default, never a tab someone linked to. */
  tabExplicit: boolean;
};

const DEFAULT_STATE: UrlState = { tab: 'stage', pageSlug: null, tabExplicit: false };

/** The Stage tab named outright, for links that must not be re-homed to the graph. */
export const STAGE_HASH = '#/stage';

/** Hash scheme: `#/<tab>` | `#/page/<slug>`; an empty hash is the un-named stage. There is one
 * conversation, so no segment names it. Hashes an older build wrote — `#/t/<threadId>[/<tab>|
 * /page/<slug>]` — still parse: the thread id is dropped and the rest is read as above, so a
 * bookmark opens the chat on the same tab. Pure and tolerant of junk (unknown segments, `#/notebooks`,
 * malformed percent-encoding): anything that doesn't fit degrades to the default for just the part
 * that's broken rather than throwing or discarding the whole parse. */
export function parseHash(hash: string): UrlState {
  try {
    const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    const [seg, ...tail] = parts[0] === 't' ? parts.slice(2) : parts;

    if (seg === 'page') {
      const slugRaw = tail.join('/');
      return { tab: 'page', pageSlug: slugRaw ? decodeURIComponent(slugRaw) : null, tabExplicit: true };
    }
    if (seg && (TAB_VALUES as readonly string[]).includes(seg)) {
      return { tab: seg as PanelTab, pageSlug: null, tabExplicit: true };
    }
    return { ...DEFAULT_STATE };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

// tabExplicit is parse-side only — writing a hash always names the non-default tab, so there is
// nothing for the serializer to read from it.
export function serializeHash(state: Omit<UrlState, 'tabExplicit'>): string {
  if (state.tab === 'page' && state.pageSlug) return `#/page/${encodeURIComponent(state.pageSlug)}`;
  if (state.tab !== 'stage' && state.tab !== 'page') return `#/${state.tab}`;
  return '#/';
}

/** The current-grammar hash for one an older build wrote (`#/t/<threadId>…`, `#/notebooks…`), or
 * null when the hash needs no rewrite. A notebooks hash lands on the chat's un-named stage. */
export function upgradedHash(hash: string): string | null {
  const [first] = hash.replace(/^#\/?/, '').split('/');
  if (first !== 't' && first !== 'notebooks') return null;
  const parsed = parseHash(hash);
  return parsed.tab === 'stage' && parsed.tabExplicit ? STAGE_HASH : serializeHash(parsed);
}
