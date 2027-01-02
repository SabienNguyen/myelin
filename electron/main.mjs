// The desktop shell: one window, one local server, nothing to configure.
//
// The web app already works as a single process on a single port (src/server/staticRoutes.ts serves
// the built client alongside the API), so this file's whole job is the three things a browser tab
// cannot do — pick a port that is free, know when the server is ready, and find the bundled
// Engram inside a packaged app.
//
// The server runs IN this process rather than as a child. It is the same Node runtime, the failure
// modes are the ones the server already handles, and a child would need its own ELECTRON_RUN_AS_NODE
// dance for no gain. What it does mean: an unhandled throw at server boot must show as a window
// saying so, not as an app that silently never appears — see showBootFailure below.

import { app, BrowserWindow, nativeTheme, shell } from 'electron';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { claimSingleInstance } from './singleInstance.mjs';

const here = dirname(fileURLToPath(import.meta.url));

/** A port the OS just told us is free. Beats defaulting to 4820 and dying on EADDRINUSE when the
 *  user already has the dev server running. (A second copy of the APP no longer gets this far:
 *  claimSingleInstance below sends it to the first copy's window — two copies on one vault would
 *  each run an Engram and overwrite each other's evidence.) */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Where the bundled Engram lives.
 *
 * Packaged, it is an unpacked extra resource (it has to be: Node cannot spawn a script from inside
 * an asar archive). Unpackaged, it is the `vendor/` copy that scripts/bundle-engram.mjs makes.
 * Returning null is fine — src/server/config.ts's resolveEngram then falls back to a sibling
 * checkout, which is exactly what a developer running `npm run desktop` wants.
 */
function bundledEngram() {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'engram', 'dist', 'server.js')]
    : [join(here, '..', 'vendor', 'engram', 'dist', 'server.js')];
  return candidates.find(existsSync) ?? null;
}

async function waitForServer(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  // Poll /api/status rather than the root: the root is served by the static handler, which answers
  // as soon as the port is bound, while /api/status only answers once the routes are mounted — and
  // mounting waits on the MCP connection, which is the slow part.
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// styles.css --bg for each scheme, so the frame before the renderer's first paint is the app's own
// ground rather than a flash of the wrong one.
const windowBackground = () => (nativeTheme.shouldUseDarkColors ? '#101116' : '#eeeef7');

function createWindow(url) {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    title: 'Myelin',
    backgroundColor: windowBackground(),
    show: false,
    webPreferences: {
      // No preload, no node integration, no bridge. The renderer is the same web app a browser
      // would load and talks to the server over HTTP like any other client — so there is no reason
      // to give it privileges, and every reason not to.
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.once('ready-to-show', () => win.show());
  // External links (the console.anthropic.com link in the setup gate, sources on a page) belong in
  // the user's real browser, not in a chromeless app window they cannot navigate back out of.
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, target) => {
    if (!target.startsWith(url)) { e.preventDefault(); shell.openExternal(target); }
  });
  win.loadURL(url);
  return win;
}

// A vault held by another Myelin is an ordinary thing to run into, not a crash, so it gets its
// sentence rather than a stack trace. Matched on `code`: the error class lives in the server bundle,
// which this shell loads dynamically and cannot import.
function bootFailureText(e) {
  if (e?.code === 'ENGRAM_VAULT_LOCKED') return e.message;
  return e?.stack ?? e?.message ?? e;
}

function showBootFailure(message) {
  const win = new BrowserWindow({ width: 720, height: 420, title: 'Myelin', backgroundColor: windowBackground() });
  const body = `<h1>Myelin could not start</h1><pre>${
    String(message).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
  }</pre>`;
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(
    `<meta name="color-scheme" content="light dark"><style>
       body{font:15px/1.6 system-ui;margin:2rem;color:#edeef2;background:#101116}
       pre{white-space:pre-wrap;background:#21242c;padding:1rem;border-radius:7px}
       @media (prefers-color-scheme:light){body{color:#1f2128;background:#eeeef7}pre{background:#e4e5f0}}
     </style>${body}`,
  )}`);
}

// Everything below runs only in the first instance. requestSingleInstanceLock() is not a gate on
// its own: the second process keeps executing this module until app.quit() lands.
if (claimSingleInstance(app, () => BrowserWindow.getAllWindows())) app.whenReady().then(async () => {
  try {
    const port = await freePort();
    process.env.HARNESS_PORT = String(port);

    const entry = bundledEngram();
    if (entry) process.env.ENGRAM_ENTRY = entry;

    // Imported, not spawned — and imported AFTER the env above is set, because the server reads its
    // config at module load.
    const server = app.isPackaged
      ? join(process.resourcesPath, 'app.asar', 'dist-server', 'server', 'index.js')
      : join(here, '..', 'dist-server', 'server', 'index.js');
    if (!existsSync(server)) throw new Error(`No server build at ${server}. Run \`npm run build:all\`.`);
    // pathToFileURL, not `file://${server}`: on Windows the path is `C:\…\index.js`, and string-
    // concatenating that after `file://` makes a malformed URL (the drive reads as a host). This
    // builds `file:///C:/…` correctly on every platform.
    await import(pathToFileURL(server).href);

    const url = `http://127.0.0.1:${port}`;
    if (!await waitForServer(port)) {
      throw new Error('The server started but never became ready. Check the log for an Engram '
        + 'connection failure.');
    }
    createWindow(url);
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(url);
    });
  } catch (e) {
    console.error(e);
    showBootFailure(bootFailureText(e));
  }
});

// Standard on Windows/Linux; on macOS the app conventionally stays alive with no windows.
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
