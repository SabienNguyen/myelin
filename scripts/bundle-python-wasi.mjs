#!/usr/bin/env node
// Fetch the CPython-for-WASI build that the Python sandbox runs, verify it, and lay it out under
// vendor/python-wasi/ — the one place src/server/gap/sandbox/assets.ts looks.
//
// Why a script and not a commit: python.wasm is 30 MB and the stdlib another 10 MB. Neither belongs
// in git history, and neither belongs in an npm dependency whose install scripts we would then be
// trusting. Instead the release is PINNED here by version and by SHA-256 of the downloaded zip:
// a retagged or tampered release fails the check and nothing is written. Bump VERSION + SHA256
// together, deliberately, reading the release notes (it is a community build — CPython core
// developer Brett Cannon's cpython-wasi-build — not an official python.org artifact).
//
// What it builds from the release zip (python.wasm + lib/python3.14/**):
//   vendor/python-wasi/python.wasm      the interpreter, byte-for-byte
//   vendor/python-wasi/python314.zip    the stdlib re-packed UNCOMPRESSED. This build has no zlib
//                                       module, so zipimport cannot inflate a deflated archive;
//                                       "stored" entries are the only form it can read.
//   vendor/python-wasi/LICENSE, source.json
//
// Idempotent: a directory whose source.json matches the pin is left alone (pass --force to redo).
// Usage: node scripts/bundle-python-wasi.mjs [--force]

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

export const VERSION = '3.14.11';
export const RELEASE_URL = `https://github.com/brettcannon/cpython-wasi-build/releases/download/v${VERSION}/python-${VERSION}-wasi_sdk-24.zip`;
export const SHA256 = 'b14b2a33a64ab8b48cc21ab0fcc87d6164de8b60edb174d75a031ccea5112a81';
// The interpreter inside that zip. Pinned too so that what is ON DISK later can be checked against
// something other than the file's own sidecar.
export const WASM_SHA256 = '00805eb5041171135caa2f6b1412312f90f20649c9175004aba6e34c4445368f';
const STDLIB_PREFIX = 'lib/python3.14/';

const here = dirname(fileURLToPath(import.meta.url));
export const OUT_DIR = process.env.MYELIN_PYTHON_WASI_DIR ?? resolve(here, '..', 'vendor', 'python-wasi');

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** The entries of a zip as { name, data }, read from the central directory. Only what this
 *  release uses: stored and deflated entries, no zip64, no encryption. */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip: no end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip: bad central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (method !== 0 && method !== 8) throw new Error(`unsupported zip method ${method} for ${name}`);
    entries.push({ name, data: method === 8 ? inflateRawSync(raw) : Buffer.from(raw) });
  }
  return entries;
}

/** A zip whose entries are all STORED (method 0). */
export function writeStoredZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

function upToDate(outDir) {
  try {
    const meta = JSON.parse(readFileSync(join(outDir, 'source.json'), 'utf8'));
    return meta.sha256 === SHA256 && existsSync(join(outDir, 'python.wasm')) && existsSync(join(outDir, 'python314.zip'));
  } catch {
    return false; // no or unreadable source.json: not bundled yet
  }
}

/** `url` and `outDir` exist so a test can point the SAME code at a local server and a temp dir to
 *  prove a tampered download is refused; the pin (SHA256) is deliberately not a parameter. */
export async function bundle({ force = false, url = RELEASE_URL, outDir = OUT_DIR } = {}) {
  if (!force && upToDate(outDir)) return { fetched: false, dir: outDir };
  console.log(`python-wasi: downloading ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  const zip = Buffer.from(await res.arrayBuffer());
  const got = sha256(zip);
  if (got !== SHA256) {
    throw new Error(`SHA-256 mismatch for ${url}\n  expected ${SHA256}\n  got      ${got}\nRefusing to unpack an unverified interpreter.`);
  }

  const entries = readZip(zip);
  const wasm = entries.find((e) => e.name === 'python.wasm');
  const license = entries.find((e) => e.name === 'LICENSE');
  const stdlib = entries
    .filter((e) => e.name.startsWith(STDLIB_PREFIX) && !e.name.includes('/site-packages/') && !e.name.includes('/__pycache__/'))
    .map((e) => ({ name: e.name.slice(STDLIB_PREFIX.length), data: e.data }));
  if (wasm && sha256(wasm.data) !== WASM_SHA256) throw new Error('python.wasm inside the release does not match the pinned hash');
  if (!wasm || stdlib.length < 100 || !stdlib.some((e) => e.name === 'os.py')) {
    throw new Error('the release zip does not have the expected layout (python.wasm + lib/python3.14/**)');
  }

  // Build beside the target and rename in, so an interrupted run never leaves a half-written
  // python.wasm that a later `upToDate()` would trust.
  const tmp = `${outDir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, 'python.wasm'), wasm.data);
  writeFileSync(join(tmp, 'python314.zip'), writeStoredZip(stdlib));
  if (license) writeFileSync(join(tmp, 'LICENSE'), license.data);
  writeFileSync(join(tmp, 'source.json'), `${JSON.stringify({ version: VERSION, url: RELEASE_URL, sha256: SHA256, wasmSha256: sha256(wasm.data) }, null, 2)}\n`);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(dirname(outDir), { recursive: true });
  renameSync(tmp, outDir);
  console.log(`python-wasi: bundled CPython ${VERSION} -> ${outDir}`);
  return { fetched: true, dir: outDir };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bundle({ force: process.argv.includes('--force') }).catch((e) => {
    console.error(`python-wasi: ${e.message}`);
    process.exit(1);
  });
}
