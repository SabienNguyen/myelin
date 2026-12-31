// Packaging invariants. These are cheap static checks standing in for a build that takes minutes
// and 230MB — each one corresponds to something that actually broke while getting the desktop build
// working, and each failure mode was invisible until the packaged app was launched.

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

describe('desktop build configuration', () => {
  it('points Electron at the shell, not at a source file', () => {
    expect(pkg.main).toBe('electron/main.mjs');
    expect(existsSync(join(root, pkg.main))).toBe(true);
  });

  it('ships the built server and client, and nothing from src', () => {
    // `files` decides what lands in app.asar. Shipping src/ would be dead weight; NOT shipping
    // dist-server means the shell has nothing to import.
    expect(pkg.build.files).toContain('dist-server/**');
    expect(pkg.build.files).toContain('dist/**');
    expect(pkg.build.files.some((f: string) => f.startsWith('src'))).toBe(false);
  });

  it('copies Engram in an afterPack hook rather than as an extraResource', () => {
    // Not a style preference. electron-builder STRIPS node_modules out of extraResources, and
    // Engram's shipped server imports @modelcontextprotocol/sdk at runtime — so the
    // extraResources version packaged cleanly, launched, and died with ERR_MODULE_NOT_FOUND.
    expect(pkg.build.afterPack).toBe('electron/afterPack.mjs');
    expect(pkg.build.extraResources).toBeUndefined();
    expect(existsSync(join(root, 'electron/afterPack.mjs'))).toBe(true);
  });

  it('declares no publish provider', () => {
    // With one implied, electron-builder's update-info step tries to compute channel names from a
    // repository that is not configured and throws AFTER writing the artifact — a build that both
    // succeeded and failed.
    expect(pkg.build.publish).toBeNull();
  });

  it('unpacks the prompt markdown from the asar', () => {
    // prompt.ts and ingest.ts read their prompts with readFileSync at runtime. Inside an asar that
    // works via Electron's patched fs, but the server also runs on plain Node (npm start), so
    // keeping them unpacked keeps one code path for both.
    expect(pkg.build.asarUnpack).toContain('**/*.md');
  });

  it('has a build:all that produces both halves the shell needs', () => {
    expect(pkg.scripts['build:all']).toMatch(/build/);
    expect(pkg.scripts['build:server']).toMatch(/tsconfig\.server\.json/);
    // The asset copy is load-bearing: tsc emits .js only, so without it a compiled server throws
    // ENOENT on the tutor system prompt the first time anyone asks a question.
    expect(pkg.scripts['build:server']).toMatch(/copy-server-assets/);
  });

  it('ships the WebAssembly sandbox from OUTSIDE the asar, because its permission-restricted child cannot read through it', () => {
    // The sandbox host runs as `electron --permission --allow-fs-read=<dirs>` with ELECTRON_RUN_AS_NODE.
    // That child reads the quickjs engine, the WASI shim and the 40 MB python.wasm as plain files, so
    // they must exist under app.asar.unpacked (assets.ts redirects there) — and they must be in
    // `files` at all, or the packaged app has a sandbox that reports itself unavailable.
    expect(pkg.build.files).toContain('vendor/python-wasi/**');
    for (const unpacked of ['vendor/python-wasi/**', 'node_modules/quickjs-emscripten-core/**', 'node_modules/@jitl/**', 'node_modules/@bjorn3/**']) {
      expect(pkg.build.asarUnpack, unpacked).toContain(unpacked);
    }
    for (const dep of ['quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync', '@bjorn3/browser_wasi_shim']) {
      expect(pkg.dependencies[dep], dep).toMatch(/^\d+\.\d+\.\d+$/); // pinned exactly: it executes untrusted code
    }
  });

  it('fetches the Python interpreter as part of the server build, so `dist` cannot ship without it', () => {
    expect(pkg.scripts['build:server']).toMatch(/bundle-python-wasi/);
    expect(pkg.scripts['bundle:python-wasi']).toBeDefined();
    expect(pkg.scripts.dist).toMatch(/build:all/); // build:all -> build:server -> the bundle step
    const ignore = readFileSync(join(root, '.gitignore'), 'utf8');
    expect(ignore).toMatch(/^vendor\/python-wasi\/$/m); // ~40 MB, fetched and hash-checked, never committed
  });

  it('assembles the two repos before packaging', () => {
    expect(pkg.scripts.dist).toMatch(/bundle:engram/);
    expect(pkg.scripts.dist).toMatch(/build:all/);
  });
});

describe('the server build', () => {
  it('excludes the client and tests, which have their own toolchains', () => {
    const tsconfig = readFileSync(join(root, 'tsconfig.server.json'), 'utf8');
    // Comments are allowed in this file, so parse loosely rather than with JSON.parse.
    expect(tsconfig).toMatch(/"include":\s*\["src\/server",\s*"src\/shared"\]/);
    expect(tsconfig).toMatch(/"outDir":\s*"dist-server"/);
  });
});

describe('blocks the tutor is allowed to use', () => {
  it('offers code_exercise unconditionally, because the sandbox ships built-in', async () => {
    // History, briefly: this test used to assert the OPPOSITE — code_exercise withheld when no
    // the-gap sidecar was configured, because a tool whose backend cannot exist is not a tool.
    // The backend now always exists: src/server/gap/ serves the ladder and runs code in a
    // sandboxed child process, in this very server. The withholding gate would only ever be
    // reintroduced deliberately, and this test is here to make that a decision, not an accident.
    const { availableBlocks } = await import('../src/server/session.js');
    const blocks = availableBlocks();
    expect(blocks).toContain('code_exercise');
    expect(blocks).toContain('quiz');
    expect(blocks).toContain('structured_check');
  });
});

describe('spawning Engram from inside Electron', () => {
  it('sets ELECTRON_RUN_AS_NODE on the child', () => {
    // config.ts's runnerFor uses process.execPath to run a compiled entry, and inside the packaged
    // app that IS the Electron binary — launching it plainly opens a second app window instead of a
    // Node process. Verified against the packaged AppImage: the boot log shows Electron's own binary
    // as the Engram runner, and /api/graph completes a real MCP round-trip through it.
    const mcp = readFileSync(join(root, 'src/server/mcp.ts'), 'utf8');
    expect(mcp).toMatch(/ELECTRON_RUN_AS_NODE:\s*'1'/);
  });
});
