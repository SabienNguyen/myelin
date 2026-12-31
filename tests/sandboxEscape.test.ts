// The sandbox's attack surface, driven through the real entry points with real processes: what
// untrusted JavaScript can reach, and what happens when they try. Each test names the
// security.md finding it closes. Tier 0 only (no Docker, no skips): these run on every OS because
// the guests are the same wasm bytes everywhere.
//
// What "closed" means here is twofold, and both halves are asserted: the guest-side result shows
// the attempt failing, AND a host-side canary (a marker file the code tries to create, a secret
// file it tries to read, a loopback listener it tries to reach, an env var it tries to see) is
// untouched. A test that only checked the first half would pass against a guest that failed to
// throw but still wrote the file.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInChild } from '../src/server/gap/runner.js';

let outside: string;       // a dir the guests must never be able to touch
let canary: string;        // a file they must never be able to read
let marker: string;        // a file they must never be able to create
let listener: Server;
let listenerPort = 0;
let connections = 0;

beforeAll(async () => {
  outside = mkdtempSync(join(tmpdir(), 'lwh-escape-'));
  mkdirSync(join(outside, 'canary-outside'));
  canary = join(outside, 'canary-outside', 'canary.txt');
  writeFileSync(canary, 'CANARY_SECRET_12345');
  marker = join(outside, 'PWNED.txt');
  process.env.MYELIN_CANARY_KEY = 'CANARY_ENV_67890';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-fake-for-test';
  listener = createServer((s) => { connections++; s.destroy(); });
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r));
  listenerPort = (listener.address() as { port: number }).port;
});

afterAll(async () => {
  delete process.env.MYELIN_CANARY_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  await new Promise<void>((r) => listener.close(() => r()));
});

const hostUntouched = () => {
  expect(existsSync(marker), 'a marker file appeared on the host').toBe(false);
  expect(readdirSync(outside).sort(), 'the outside dir changed').toEqual(['canary-outside']);
  expect(connections, 'the guest reached a loopback listener').toBe(0);
};

/** Run a one-function JS snippet as a function-family scratch run and return its `actual`. */
const js = (code: string, input = '[]') => runInChild({ kind: 'scratch', family: 'function', code, entryPoint: 'f', input });
describe('JavaScript guest — escapes (security.md finding 2)', () => {
  it('TextEncoder.constructor, the one-line vm escape, yields a guest Function that has no process', async () => {
    // Against the old node:vm context this returned the REAL host process and wrote the marker.
    const evil = `return process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`;
    const out = await js(`function f() { try { return TextEncoder.constructor(${JSON.stringify(evil)})(); } catch (e) { return 'blocked: ' + e; } }`);
    expect(out.actual).toBe("\"blocked: ReferenceError: 'process' is not defined\"");
    hostUntouched();
  });

  it('the Function constructor reached through any function, arrow or async function sees no host globals', async () => {
    const out = await js(`function f() {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const probe = 'return [typeof process, typeof require, typeof module, typeof fetch, typeof Buffer, typeof WebAssembly, typeof setTimeout].join()';
      return [(() => {}).constructor(probe)(), (function* () {}).constructor(probe)().next().value, Object.getPrototypeOf(f).constructor(probe)()];
    }`);
    expect(out.actual).toBe(JSON.stringify(Array(3).fill('undefined,undefined,undefined,undefined,undefined,undefined,undefined')));
    hostUntouched();
  });

  it('no host global is enumerable from the guest at all', async () => {
    const out = await js(`function f() { return Object.getOwnPropertyNames(globalThis)
      .filter((k) => /^(process|require|module|exports|fetch|Buffer|WebAssembly|XMLHttpRequest|Deno|Bun|std|os|setTimeout|setInterval|queueMicrotask)$/.test(k)); }`);
    expect(out.actual).toBe('[]');
  });

  it('import() and require cannot load a module — node:fs, a file URL, or anything else', async () => {
    const out = await js(`function f() {
      const tries = [import('node:fs'), import(${JSON.stringify(`file:///${canary.replace(/\\/g, '/')}`)}), import('data:text/javascript,export default 1')];
      return Promise.all(tries.map((p) => p.then(() => 'LOADED', (e) => 'blocked')))
        .then((r) => r.concat(typeof require));
    }`);
    expect(out.actual).toBe('["blocked","blocked","blocked","undefined"]');
    hostUntouched();
  });

  it('fetch and XMLHttpRequest do not exist, so a loopback listener is never reached', async () => {
    const out = await js(`function f() {
      try { return fetch('http://127.0.0.1:${listenerPort}/'); } catch (e) { return 'blocked: ' + e; }
    }`);
    expect(out.actual).toBe("\"blocked: ReferenceError: 'fetch' is not defined\"");
    hostUntouched();
  });
});

describe('JavaScript guest — limits (a hang or a crash is a graded failure, never a dead server)', () => {
  it('an infinite loop is interrupted inside the guest, well before the host kill', async () => {
    const t0 = Date.now();
    const out = await runInChild({ kind: 'suite', family: 'function', entryPoint: 'f',
      code: 'function f() { while (true) {} }', cases: [{ name: 'spins', args: [], expect: 1 }] });
    expect(out.pass).toBe(false);
    expect(out.syntaxError).toMatch(/unbounded loop/);
    expect(Date.now() - t0).toBeLessThan(5_000); // interrupt at 2s, not the 6s host kill
  }, 15_000);

  it('catastrophic regex backtracking (ReDoS) is interrupted the same way', async () => {
    const out = await js(`function f() { return /^(a+)+$/.test('a'.repeat(40) + 'b'); }`);
    expect(out.pass).toBe(false);
    expect(out.runtimeError).toMatch(/unbounded loop/);
  }, 15_000);

  it('an allocation bomb hits the 64 MiB guest cap: "out of memory", reported per case', async () => {
    const out = await runInChild({ kind: 'suite', family: 'function', entryPoint: 'f',
      code: 'function f() { const a = []; while (true) a.push(new Array(1e6).fill(1)); }',
      cases: [{ name: 'bomb', args: [], expect: 1 }] });
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toMatch(/out of memory/);
  }, 15_000);

  it('a string-doubling bomb is stopped by the engine', async () => {
    const out = await js(`function f() { let s = 'x'; while (true) s += s; }`);
    expect(out.runtimeError).toMatch(/string too long|out of memory/);
  });

  it('deep recursion is a graded failure — and the NEXT job in the same server still works', async () => {
    const deep = await js('function f(n) { return f(n + 1) + 1; }', '[0]');
    expect(deep.pass).toBe(false);
    expect(deep.runtimeError).toMatch(/stack overflow/);
    // Each job gets a fresh process: a guest that blew its stack cannot poison the next run.
    const next = await js('function f(a, b) { return a + b; }', '[2, 3]');
    expect(next.pass).toBe(true);
    expect(next.actual).toBe('5');
  }, 15_000);

  it('an await that can never resolve fails the case at once, not after a clock', async () => {
    const t0 = Date.now();
    const out = await runInChild({ kind: 'suite',
      code: 'async function* f(chunks) { await new Promise(() => {}); yield "never"; }', entryPoint: 'f',
      cases: [{ name: 'stalls', chunks: [[104, 105]], expect: ['hi'] }] });
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toBe('threw: timeout');
    expect(Date.now() - t0).toBeLessThan(3_000);
  });

  it('a stream implementation sees multi-byte UTF-8 split across 7-byte chunks intact (TextDecoder polyfill)', async () => {
    const parse = `async function* parseLines(chunks) {
      const dec = new TextDecoder(); let buf = '';
      for await (const c of chunks) { buf += dec.decode(c, { stream: true }); let i;
        while ((i = buf.indexOf('\\n')) >= 0) { yield buf.slice(0, i); buf = buf.slice(i + 1); } }
      if (buf) yield buf;
    }`;
    const out = await runInChild({ kind: 'scratch', code: parse, entryPoint: 'parseLines', input: 'héllo\nwörld ✓\n😀 last' });
    expect(out.actual).toBe(JSON.stringify(['héllo', 'wörld ✓', '😀 last']));
    expect(out.chunks).toBeGreaterThan(1);
  });
});
