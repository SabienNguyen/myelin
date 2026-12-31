import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { BookOpenTextIcon as BookOpenText } from '@phosphor-icons/react';
import { getGraph } from './lib/api.js';
import { Runtime } from './runtime.js';
import { Thread } from './components/Thread.js';
import { SidePanel } from './components/SidePanel.js';
import { TopbarStatus } from './components/TopbarStatus.js';
import { ThemeToggle } from './components/ThemeToggle.js';
import { FocusRail } from './components/FocusRail.js';
import { FirstRun } from './components/FirstRun.js';
import { AddMaterial } from './components/AddMaterial.js';
import { CommandPalette } from './components/CommandPalette.js';
import { StartFresh } from './components/StartFresh.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { WorkspaceSplitter } from './components/WorkspaceSplitter.js';
import { panelBus } from './lib/panelBus.js';
import { STAGE_HASH, upgradedHash } from './lib/urlState.js';
import {
  DEFAULT_PANEL_FRACTION, MIN_CHAT_WIDTH, MIN_PANEL_WIDTH, useSidePanelLayout,
} from './lib/sidePanelLayout.js';

export function App() {
  // '' means "let the harness decide", which is chat (deriveMode.ts) — the mode selector is gone.
  // Three of the four modes were only a framing sentence, and the three mechanisms that had grown
  // up to route around the selector (coldStartMode, writeIntent, the mode slash commands) were the
  // system saying so. A study-family command (/study, /review, /quiz, /freeform) makes its mode
  // sticky until the learner ends it from the composer chip or sends /chat; see the design at
  // docs/superpowers/specs/2026-07-31-one-mode-design.html and plans/2026-09-22-chat-first.md.
  const [mode, setMode] = useState('');

  // "Start fresh" archived the chat server-side. Keying Runtime on this counter remounts it, which
  // drops the chat store (messages, a stale recovery poll) and loads the now-empty thread. The
  // sticky mode belonged to the archived chat. The status line tells a screen-reader user, who
  // otherwise hears nothing change; it stays empty until the first reset.
  const [chatKey, setChatKey] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const handleFresh = useCallback(() => {
    setMode('');
    setChatKey((k) => k + 1);
    setAnnouncement('Chat archived. A new chat has started.');
  }, []);
  // Whether the vault has anything real to teach from. This used to pick a MODE (coldStartMode:
  // an empty vault opened in freeform, because teaching modes could not write and a newcomer's
  // first lesson "researched well, taught well, and then evaporated"). It is now just an input to
  // the harness's own decision — a fact about the vault rather than a control setting. Stubs do
  // not count: both boot-seeded pattern stubs and Engram's auto-created prereq stubs are
  // placeholders, exactly what vaultGap refuses to ground in. Graph unreachable → assume it is
  // fine; the setup gate and TopbarStatus already surface that failure.
  const [emptyVault, setEmptyVault] = useState(false);
  useEffect(() => {
    let cancelled = false;
    getGraph()
      .then((g) => {
        if (!cancelled) setEmptyVault(!(g.nodes ?? []).some((n: { status?: string }) => n.status !== 'stub'));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // P1 (docs/superpowers/plans/2026-07-20-gap-integration.md): IDE focus mode. A code_exercise
  // block (CodeExercise.tsx) emits panelBus `focusMode` on mount-with-no-result / unmount; App
  // owns the resulting `.app.focus-mode` class (documented choice — least invasive against the
  // existing SidePanel/App structure: a CSS grid change, not a new layout component tree). `peek`
  // is local UI state (not part of the bus event) letting the learner glance at chat without
  // exiting focus mode; it always resets when focus mode itself turns off, so the next exercise
  // starts collapsed again.
  const [focusMode, setFocusMode] = useState(false);
  const [peek, setPeek] = useState(false);
  // Mirrors `focusMode` for handleSidePanelCollapsedChange below, updated SYNCHRONOUSLY in the same
  // panelBus dispatch that sets focusMode true — not in a useEffect keyed on focusMode, which would
  // only run in the NEXT commit. StagePortal's own mount emits `setTab('stage')` in the SAME
  // synchronous passive-effect flush as the exercise's `focusMode` emit (both are panelBus listeners
  // reacting to effects that fire in one commit), and React does not re-render mid-flush — so a
  // plain `focusMode ? NOOP : setCollapsed` closure captured by SidePanel's own panelBus
  // subscription is still the PRE-flip one when that setTab arrives. A ref read at call time,
  // rather than a value baked into the closure at subscribe time, is what actually wins the race.
  const focusModeRef = useRef(false);
  // Idempotent on purpose (post-review hardening): a functional updater that bails to the SAME
  // state reference when the value hasn't changed, rather than trusting React's primitive-value
  // bailout alone — defense-in-depth against a StagePortal/CodeExercise subtree that legitimately
  // remounts (e.g. a fast reload racing an unmount) re-emitting the value it
  // already holds.
  useEffect(() => panelBus.subscribe((e) => {
    if (e.type === 'focusMode') {
      focusModeRef.current = e.on;
      setFocusMode((prev) => (prev === e.on ? prev : e.on));
    }
  }), []);
  useEffect(() => { if (!focusMode) setPeek(false); }, [focusMode]);

  // Side panel resize + collapse. App owns the layout state (the hook persists it); the width math
  // needs the workspace container's REAL px width, which only a measured element can give — a
  // fluid 1.4fr/1fr default can't be expressed as a fixed px bound otherwise. containerWidth stays
  // 0 in any environment without ResizeObserver (or where it's stubbed as a no-op, as client tests
  // do), and every width below degrades to MIN_PANEL_WIDTH rather than producing an inverted or
  // NaN range.
  //
  // The element is tracked in STATE, not a plain useRef, and observed from an effect keyed on that
  // state: Runtime renders null for one frame while the thread loads (see runtime.tsx), so on
  // App's first render `<main ref={...}>` below hasn't mounted yet. A `useEffect(..., [])` reading
  // a plain ref would see it null, bail, and never run again — containerWidth stuck at 0 forever,
  // every panel width clamped to MIN_PANEL_WIDTH. A callback ref fires again whenever the element
  // actually attaches.
  const {
    collapsed, width: savedWidth, liveWidth, setCollapsed, setWidth, setLiveWidth,
  } = useSidePanelLayout();
  const [workspaceEl, setWorkspaceEl] = useState<HTMLElement | null>(null);
  const workspaceRef = useCallback((el: HTMLElement | null) => setWorkspaceEl(el), []);
  const [containerWidth, setContainerWidth] = useState(0);
  useEffect(() => {
    if (!workspaceEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w != null) setContainerWidth(w);
    });
    ro.observe(workspaceEl);
    return () => ro.disconnect();
  }, [workspaceEl]);
  const maxPanelWidth = Math.max(MIN_PANEL_WIDTH, containerWidth > 0 ? containerWidth - MIN_CHAT_WIDTH : MIN_PANEL_WIDTH);
  const defaultPanelWidth = containerWidth > 0
    ? Math.min(maxPanelWidth, Math.max(MIN_PANEL_WIDTH, containerWidth * DEFAULT_PANEL_FRACTION))
    : MIN_PANEL_WIDTH;
  // liveWidth wins while a drag or keyboard step is in flight — see useSidePanelLayout for why
  // that value is never the persisted one until the gesture actually finishes.
  const sidePanelWidth = liveWidth ?? (savedWidth != null
    ? Math.min(maxPanelWidth, Math.max(MIN_PANEL_WIDTH, savedWidth))
    : defaultPanelWidth);
  // The exercise needs the panel while focus mode is on — the splitter and the collapse control
  // are not shown then (rendered conditionally below), and collapsed itself is forced open here so
  // a collapse from an earlier session never hides the very thing focus mode exists to show. The
  // saved flag is untouched, so it returns the moment focus mode ends.
  const sidePanelCollapsed = focusMode ? false : collapsed;
  // A no-op during focus mode, not just setCollapsed: SidePanel's own "a deliberate navigation
  // reopens a collapsed panel" effects (panelBus setTab/openPage, an explicit hash) still fire
  // during focus mode — StagePortal's mount emits setTab('stage') for every exercise — and without
  // this guard that would permanently flip the SAVED flag to false right as focus mode begins,
  // which is exactly the "returns afterwards" promise breaking. A STABLE callback reading
  // focusModeRef, not `focusMode ? NOOP : setCollapsed` recomputed per render: SidePanel's panelBus
  // subscription closes over whichever function identity was current when it last subscribed, and
  // StagePortal's setTab fires inside the same synchronous effect flush as the exercise's own
  // focusMode emit — before React has re-rendered App with the new `focusMode` value — so a fresh
  // per-render function would still be the PRE-flip one at that instant.
  const handleSidePanelCollapsedChange = useCallback((next: boolean) => {
    if (!focusModeRef.current) setCollapsed(next);
  }, [setCollapsed]);
  const workspaceClass = [
    'workspace',
    savedWidth != null && 'side-panel-sized',
    sidePanelCollapsed && 'side-panel-collapsed',
  ].filter(Boolean).join(' ');
  const workspaceStyle = { '--side-panel-width': `${sidePanelWidth}px` } as CSSProperties;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key !== '\\') return;
      e.preventDefault();
      if (focusMode) return;
      setCollapsed(!collapsed);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [collapsed, focusMode, setCollapsed]);

  // Deep-linking (T27): the URL hash encodes `#/<tab>` or `#/page/<slug>`, and SidePanel owns all
  // of it. App only rewrites a hash an older build wrote (`#/t/<id>/…`, `#/notebooks…`) to the
  // current grammar, so the address bar stops naming conversations that no longer exist. The
  // rewrite keeps the tab and page, so it does not matter whether it or SidePanel's own listener
  // reads the hash first.
  useEffect(() => {
    const upgrade = () => {
      const next = upgradedHash(location.hash);
      if (next !== null && next !== location.hash) history.replaceState(null, '', next);
    };
    upgrade();
    window.addEventListener('hashchange', upgrade);
    window.addEventListener('popstate', upgrade);
    return () => {
      window.removeEventListener('hashchange', upgrade);
      window.removeEventListener('popstate', upgrade);
    };
  }, []);

  const appClass = ['app', focusMode && 'focus-mode', focusMode && peek && 'peek'].filter(Boolean).join(' ');

  // The wordmark returns to the Stage, named outright: an implicit Stage reads as "nothing chosen"
  // to SidePanel's map-as-home, which would move a learner on Stage to the Graph.
  const brand = (
    <h1>
      <a href={STAGE_HASH} aria-label="Myelin — back to your conversation">
        <BookOpenText size={20} weight="duotone" aria-hidden="true" /> <span className="brand-word">Myelin</span>
      </a>
    </h1>
  );

  // The topbar sits OUTSIDE <Runtime>: a failed thread load leaves only an error line there, and
  // the topbar is still the way to add material or open the palette.
  return (
    <ErrorBoundary
      label="the app"
      fallback={(
        <main className="app-crash" role="alert">
          <p>something on this screen failed — reload to try again</p>
        </main>
      )}
    >
      {/* Setup gate first: with no API key there is no tutor, so a Runtime that cannot answer must
          not mount and invite a question. Renders `children` untouched once the key is in place. */}
      <FirstRun>
        <div className={appClass}>
          <p className="visually-hidden" role="status">{announcement}</p>
          <header className="topbar">
            {brand}
            <CommandPalette />
            <StartFresh onFresh={handleFresh} />
            <ThemeToggle />
            <TopbarStatus />
            {/* THE add entry point — one control for every kind of material (file, git URL, local
                folder). Not one button per artifact; AddMaterial routes by what it was given. */}
            <AddMaterial />
          </header>
          {/* onSetMode: a /study-family command makes its mode sticky here (and /chat clears it)
              — the server only overrides the one turn the command rides; persistence is this
              state's job. */}
          <Runtime key={chatKey} mode={mode} emptyVault={emptyVault} onSetMode={setMode}>
            <main className={workspaceClass} style={workspaceStyle} ref={workspaceRef}>
              <div className="thread-column">
                <FocusRail peek={peek} onTogglePeek={() => setPeek((p) => !p)} />
                <Thread mode={mode} onModeChange={setMode} />
              </div>
              {/* Not shown during focus mode — the exercise needs the panel at its normal width,
                  not a user-resizable one, and there is nothing left to collapse. */}
              {!focusMode && (
                <WorkspaceSplitter
                  panelId="side-panel"
                  width={sidePanelWidth}
                  min={MIN_PANEL_WIDTH}
                  max={maxPanelWidth}
                  onWidthChange={setLiveWidth}
                  onWidthCommit={setWidth}
                  onCollapse={() => { setLiveWidth(null); setCollapsed(true); }}
                  onResetDefault={() => setWidth(null)}
                />
              )}
              <SidePanel collapsed={sidePanelCollapsed} onCollapsedChange={handleSidePanelCollapsedChange} />
            </main>
          </Runtime>
        </div>
      </FirstRun>
    </ErrorBoundary>
  );
}
