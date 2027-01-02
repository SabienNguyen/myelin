// One Myelin per vault, enforced at the door.
//
// Two app copies each run their own server and their own Engram against the same vault, and two
// Engrams overwrite each other's student evidence (Engram refuses to be the second — see
// src/server/mcp.ts — but that is the backstop; this is the friendly version of the same rule). The
// lock is Electron's own: keyed on the app's userData directory, so a packaged app and a dev
// `npm run desktop` that share one collide too, which is what we want, since they share a vault.
//
// `app` is the Electron app, injected so the behaviour can be tested without Electron. Returns
// whether THIS process is the first instance and should carry on booting. The caller must not start
// a server when it is false: app.quit() is asynchronous, and the rest of the module still runs.
export function claimSingleInstance(app, getWindows) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return false;
  }
  // A second launch (a second double-click, a file association, a shortcut) lands here in the
  // FIRST instance. Bring its window forward rather than leave the user staring at a launch that
  // seems to have done nothing. No window yet means the first instance is still booting; there is
  // nothing to focus, and the window will appear by itself.
  app.on('second-instance', () => {
    const win = getWindows().find((w) => !w.isDestroyed());
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  return true;
}
