// Where the Tier-0 guests' files live, in dev, compiled, and packaged — and the one place that
// knows the difference.
//
// The guests run in a child started with `--permission --allow-fs-read=<dir>...`, so the dirs
// returned here ARE the child's whole filesystem view. Two layouts need care:
//
//  - Packaged, this file sits inside app.asar. A permission-restricted child cannot read through
//    Electron's asar shim, and the python wasm is 30 MB we do not want inflated from an archive
//    on every job; package.json's asarUnpack puts these assets under app.asar.unpacked, and
//    `unpacked()` redirects there. If the redirect target is missing we keep the original path
//    and the child fails loudly on first read, instead of silently running something else.
//  - The python assets are NOT in git (~40 MB). scripts/bundle-python-wasi.mjs fetches them into
//    vendor/python-wasi; a missing dir is reported with that command, never worked around.

import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// src/server/gap/sandbox (dev, tsx/vitest) and dist-server/server/gap/sandbox (compiled) are the
// same depth below the repo root, so one relative hop serves both.
const ROOT = join(here, '..', '..', '..', '..');

export const BUNDLE_COMMAND = 'npm run bundle:python-wasi';

/** Map a path inside app.asar to its app.asar.unpacked twin when that exists. */
export function unpacked(p: string): string {
  const swapped = p.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
  return swapped !== p && existsSync(swapped) ? swapped : p;
}

/** node_modules/<name> found by walking up from this file — what require.resolve would find, but
 *  without needing the package's `exports` map to expose a resolvable entry (the shim is ESM-only).
 *  The REAL path is returned: the permission model checks reads against resolved paths, so an
 *  allow-list naming a symlink or junction (a linked or shared node_modules, pnpm) would deny the
 *  child its own engine. */
export function packageDir(name: string): string | null {
  for (let dir = here; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return unpacked(realpathSync(candidate));
    if (dirname(dir) === dir) return null;
  }
}

export function pythonAssetDir(): string {
  const dir = unpacked(process.env.MYELIN_PYTHON_WASI_DIR ?? join(ROOT, 'vendor', 'python-wasi'));
  return existsSync(dir) ? realpathSync(dir) : dir; // real path, for the same reason as packageDir
}

export interface JsAssets { core: string; variant: string; readDirs: string[] }
export interface PyAssets { shim: string; wasm: string; zip: string; readDirs: string[] }
export type Found<T> = ({ ok: true } & T) | { ok: false; reason: string };

/** quickjs-emscripten-core + the release-sync wasm variant, as file URLs the child can import(). */
export function jsAssets(): Found<JsAssets> {
  const core = packageDir('quickjs-emscripten-core');
  const variant = packageDir('@jitl/quickjs-wasmfile-release-sync');
  const ffi = packageDir('@jitl/quickjs-ffi-types');
  const entries = core && variant && ffi
    ? { core: join(core, 'dist', 'index.mjs'), variant: join(variant, 'dist', 'index.mjs') }
    : null;
  if (!core || !variant || !ffi || !entries || !existsSync(entries.core) || !existsSync(entries.variant)) {
    return { ok: false, reason: 'the JavaScript sandbox (quickjs-emscripten) is not installed — run: npm ci' };
  }
  return {
    ok: true,
    core: pathToFileURL(entries.core).href,
    variant: pathToFileURL(entries.variant).href,
    readDirs: [core, variant, ffi],
  };
}

/** The python.wasm + stdlib zip + the WASI shim that hosts them. */
export function pyAssets(): Found<PyAssets> {
  const dir = pythonAssetDir();
  const wasm = join(dir, 'python.wasm');
  const zip = join(dir, 'python314.zip');
  if (!existsSync(wasm) || !existsSync(zip)) {
    return { ok: false, reason: `the Python sandbox files are missing (${dir}) — run: ${BUNDLE_COMMAND}` };
  }
  const shim = packageDir('@bjorn3/browser_wasi_shim');
  if (!shim || !existsSync(join(shim, 'dist', 'index.js'))) {
    return { ok: false, reason: 'the Python sandbox shim (@bjorn3/browser_wasi_shim) is not installed — run: npm ci' };
  }
  return { ok: true, shim: pathToFileURL(join(shim, 'dist', 'index.js')).href, wasm, zip, readDirs: [shim, dir] };
}
