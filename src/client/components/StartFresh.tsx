// "Start fresh": archives the one chat and begins an empty one. Reached from the topbar button and
// from the command palette's action (panelBus 'startFresh'). The dialog says what happens before it
// happens, because the button reads as destructive and is not: the chat is kept in
// vault/.harness/archive and the tutor is handed a summary of it. Progress is not in the chat at
// all — it is in the knowledge graph.
import { useEffect, useId, useRef, useState } from 'react';
import { ArrowCounterClockwiseIcon as ArrowCounterClockwise } from '@phosphor-icons/react/dist/csr/ArrowCounterClockwise';
import { startFresh } from '../lib/api.js';
import { panelBus } from '../lib/panelBus.js';
import { useDismissableDialog } from '../lib/useDismissableDialog.js';

export function StartFresh({ onFresh }: { onFresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();

  const close = () => { setOpen(false); setError(null); };
  useDismissableDialog({ open, rootRef, triggerRef, onClose: close });

  // The palette's action arrives mid-mousedown; opening on the next task keeps that same mousedown
  // from counting as a click outside the dialog it just opened.
  useEffect(() => panelBus.subscribe((e) => {
    if (e.type === 'startFresh') setTimeout(() => setOpen(true), 0);
  }), []);

  // Cancel, not the destructive-looking button, takes focus: Enter on a stray open does no harm.
  useEffect(() => { if (open) cancelRef.current?.focus(); }, [open]);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await startFresh();
      // No focus call here: the dialog's button unmounts and the new chat's composer takes focus
      // as it mounts (Thread.tsx autofocuses it), which is where the learner types next.
      setOpen(false);
      onFresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="start-fresh" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="ghost-btn start-fresh-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <ArrowCounterClockwise size={16} weight="bold" aria-hidden="true" />
        <span className="start-fresh-label">Start fresh</span>
      </button>
      {open && (
        <div
          className="start-fresh-panel"
          role="alertdialog"
          aria-labelledby={titleId}
          aria-describedby={bodyId}
        >
          <h2 id={titleId}>Start fresh?</h2>
          <p id={bodyId}>
            This chat is archived, not deleted. Your progress lives in your knowledge graph, and the
            tutor gets a summary of this chat.
          </p>
          <div className="start-fresh-actions">
            <button type="button" ref={cancelRef} disabled={busy} onClick={() => { close(); triggerRef.current?.focus(); }}>
              Cancel
            </button>
            <button type="button" className="primary" disabled={busy} onClick={confirm}>
              {busy ? 'Archiving…' : 'Start fresh'}
            </button>
          </div>
          {error && <p className="panel-error" role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
