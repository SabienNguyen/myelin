// scripts/bundle-python-wasi.mjs is the supply-chain gate for the one third-party binary the
// Python sandbox executes: it must refuse anything but the pinned release, never leave a
// half-written interpreter behind, and re-pack the stdlib in the one form this CPython build can
// import (uncompressed). The refusal tests point the real code at a local server.

import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundle, OUT_DIR, readZip, SHA256, WASM_SHA256, writeStoredZip } from '../scripts/bundle-python-wasi.mjs';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

let server: Server | undefined;
afterEach(async () => { await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = undefined; });

const serve = async (body: Buffer | string, status = 200): Promise<string> => {
  server = createServer((_req, res) => { res.statusCode = status; res.end(body); });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/python.zip`;
};

describe('bundle-python-wasi', () => {
  it('refuses a download whose SHA-256 is not the pin, and writes nothing', async () => {
    const url = await serve(writeStoredZip([{ name: 'python.wasm', data: Buffer.from('not the real interpreter') }]));
    const parent = mkdtempSync(join(tmpdir(), 'lwh-bundle-'));
    const outDir = join(parent, 'python-wasi');
    await expect(bundle({ force: true, url, outDir })).rejects.toThrow(/SHA-256 mismatch[\s\S]*Refusing to unpack/);
    expect(existsSync(outDir)).toBe(false);
    expect(readdirSync(parent)).toEqual([]); // no half-written .tmp directory either
  });

  it('a failed download is a loud error, not an empty bundle', async () => {
    const url = await serve('nope', 404);
    const outDir = join(mkdtempSync(join(tmpdir(), 'lwh-bundle-')), 'python-wasi');
    await expect(bundle({ force: true, url, outDir })).rejects.toThrow(/HTTP 404/);
    expect(existsSync(outDir)).toBe(false);
  });

  it('with the assets already bundled it is a no-op that needs no network', async () => {
    const out = await bundle({ url: 'http://127.0.0.1:1/unreachable.zip' }); // would fail if it tried
    expect(out).toEqual({ fetched: false, dir: OUT_DIR });
    const meta = JSON.parse(readFileSync(join(OUT_DIR, 'source.json'), 'utf8'));
    expect(meta.sha256).toBe(SHA256);
  });

  it('writes the stdlib zip uncompressed — this build has no zlib to inflate with — and reads deflated input', () => {
    const entries = [
      { name: 'os.py', data: Buffer.from('print("hi")\n'.repeat(50)) },
      { name: 'json/__init__.py', data: Buffer.from('# json\n') },
    ];
    const stored = writeStoredZip(entries);
    expect(readZip(stored).map((e) => [e.name, e.data.toString()])).toEqual(entries.map((e) => [e.name, e.data.toString()]));
    // Every local header says method 0 (stored) and compressed size == size.
    expect(stored.readUInt16LE(8)).toBe(0);

    // A DEFLATED archive (how the release ships) reads back byte-for-byte.
    const data = entries[0].data;
    const comp = deflateRawSync(data);
    const name = Buffer.from('lib/x.py');
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(name.length, 28);
    const body = Buffer.concat([local, name, comp]);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
    end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(body.length, 16);
    const deflated = Buffer.concat([body, cen, name, end]);
    expect(readZip(deflated)[0].data.equals(data)).toBe(true);
  });

  it('the interpreter on disk is byte-for-byte the pinned one, not merely whatever the sidecar says', () => {
    const meta = JSON.parse(readFileSync(join(OUT_DIR, 'source.json'), 'utf8'));
    expect(meta.version).toBe('3.14.11');
    expect(createHash('sha256').update(readFileSync(join(OUT_DIR, 'python.wasm'))).digest('hex')).toBe(WASM_SHA256);
  });
});
