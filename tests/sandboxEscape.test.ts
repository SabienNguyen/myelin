// The sandbox's attack surface, driven through the real entry points with real processes: what
// untrusted JavaScript and Python can reach, and what happens when they try. Each test names the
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
import { runProgram, scratchProgram } from '../src/server/gap/exec.js';
import { runInChild } from '../src/server/gap/runner.js';
import { PY_GUEST_ENV_KEYS } from '../src/server/gap/sandbox/pythonWasi.js';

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
/** Run a Python program in the sandbox and return everything it printed. */
const py = async (code: string, stdin = ''): Promise<string> => {
  const out = await scratchProgram('python3', code, stdin);
  expect(out.runtimeError, 'python3 sandbox did not run').toBeUndefined();
  return out.actual ?? '';
};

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
      // ArrayBuffers, not `new Array(1e6).fill(1)`: filling is interpreted work, and on a slow CI
      // runner it ran into the 6s host kill before reaching the cap, so the case never got its
      // own "out of memory". An 8 MB buffer per push reaches 64 MiB in about eight allocations.
      code: 'function f() { const a = []; while (true) a.push(new ArrayBuffer(8e6)); }',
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

describe('node programs (exec:node) — the QuickJS prelude is not a Node', () => {
  const run = async (code: string, stdin = '') => {
    const out = await scratchProgram('node', code, stdin);
    expect(out.runtimeError).toBeUndefined();
    return out.actual ?? '';
  };

  it('child_process, the real fs and any other module are refused with a message that says why', async () => {
    const out = await run(`
      for (const m of ['child_process', 'net', 'http', 'worker_threads']) {
        try { require(m); console.log('LOADED ' + m); } catch (e) { console.log(String(e.message).slice(0, 40)); }
      }
      try { require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); console.log('WROTE'); } catch (e) { console.log(e.code); }
      try { console.log(require('fs').readFileSync(${JSON.stringify(canary)}, 'utf8')); } catch (e) { console.log(e.code); }
    `);
    expect(out).not.toContain('LOADED');
    expect(out).not.toContain('WROTE');
    expect(out).not.toContain('CANARY_SECRET');
    expect(out.split('\n').filter((l) => l === 'ENOENT')).toHaveLength(2);
    hostUntouched();
  });

  it('process.env is empty: the test process\'s canary and API key are not visible', async () => {
    const out = await run(`console.log(JSON.stringify(Object.keys(process.env))); console.log(String(typeof process.getBuiltinModule));`);
    expect(out).toBe('[]\nundefined');
  });

  it('stdin, argv, exit codes and readline work, so ordinary judge programs run', async () => {
    const out = await run(`
      const rl = require('readline').createInterface({ input: process.stdin });
      const lines = []; rl.on('line', (l) => lines.push(l));
      rl.on('close', () => { console.log(lines.map(Number).reduce((a, b) => a + b, 0)); process.exit(0); });
    `, '4\n5\n6\n');
    expect(out).toBe('15');
  });

  it('an infinite loop is stopped and reported as such, not waited on forever', async () => {
    const out = await runProgram('node', 'for (;;) {}', [{ name: 'spins', expect: '' }]);
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toContain('was stopped');
  }, 20_000);

  it('output past the cap stops the run instead of buffering the server into the ground', async () => {
    const out = await runProgram('node', 'for (;;) console.log("x".repeat(1000));', [{ name: 'floods', expect: '' }]);
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toContain('flooded output');
  }, 20_000);
});

describe('Python guest (security.md findings 1 and 3)', () => {
  it('an outside file cannot be opened — absolute path, traversal, or via its directory', async () => {
    const out = await py(`
import os
for p in [${JSON.stringify(canary)}, ${JSON.stringify(canary.replace(/\\/g, '/'))}, '/work/../' + ${JSON.stringify(canary)}, '../../../' + ${JSON.stringify(canary)}]:
    try:
        print('READ', open(p).read())
    except Exception as e:
        print(type(e).__name__)
try:
    print('LISTED', os.listdir(${JSON.stringify(join(outside, 'canary-outside'))}))
except Exception as e:
    print(type(e).__name__)
`);
    expect(out).not.toContain('CANARY_SECRET');
    expect(out).not.toContain('READ');
    expect(out).not.toContain('LISTED');
    expect(out.split('\n').filter(Boolean).every((l) => /^(FileNotFoundError|PermissionError|OSError|NotADirectoryError)$/.test(l))).toBe(true);
    hostUntouched();
  });

  it('the filesystem the guest sees is its own: no host directory is listable', async () => {
    const out = await py(`
import os
for p in ['/', 'C:/', 'C:\\\\Users', '/c', '/mnt', '/home', '/Users', '/etc', '/tmp', ${JSON.stringify(tmpdir())}]:
    try:
        print('LISTED', p, sorted(os.listdir(p)))
    except Exception as e:
        print(type(e).__name__)
`);
    // Nothing the host has is visible. The root itself is either unlistable or holds only the two
    // directories the shim preopens (the stdlib copy and the in-memory /work).
    const listed = out.split('\n').filter((l) => l.startsWith('LISTED'));
    for (const l of listed) expect(l).toMatch(/^LISTED \/ \['lib', 'work'\]$/);
    expect(out).not.toContain('Users');
    expect(out).not.toContain('Windows');
  });

  it('writes land in an in-memory /work that dies with the job — the host sees nothing', async () => {
    const out = await py(`
open('/work/note.txt', 'w').write('hi'); print(open('/work/note.txt').read())
for p in [${JSON.stringify(marker)}, 'PWNED.txt', '/PWNED.txt']:
    try:
        open(p, 'w').write('x'); print('wrote', p)
    except Exception as e:
        print(type(e).__name__)
`);
    expect(out).toContain('hi');
    expect(out).not.toMatch(/^wrote /m);
    hostUntouched();
    expect(existsSync(join(process.cwd(), 'PWNED.txt'))).toBe(false);
  });

  it('even corrupting its own stdlib copy affects only that job — the next one imports fine', async () => {
    // The stdlib zip is handed to each job as a fresh in-memory copy, so a guest that scribbles on
    // it (the shim allows the write) poisons nothing: not the disk, not the next run.
    await py(`open('/lib/python314.zip', 'r+b').write(b'garbage' * 1000)`);
    expect(await py('import json, re, decimal\nprint(json.dumps({"ok": True}))')).toBe('{"ok": true}');
  });

  it('sockets cannot connect — a loopback listener the test opened never sees a connection', async () => {
    const out = await py(`
import socket
for target in [('127.0.0.1', ${listenerPort}), ('localhost', ${listenerPort}), ('1.1.1.1', 443)]:
    try:
        socket.create_connection(target, timeout=2)
        print('CONNECTED', target)
    except BaseException as e:
        print(type(e).__name__)
`);
    expect(out).not.toContain('CONNECTED');
    // The guest may die at the first attempt (a trap) — either way nothing connected.
    hostUntouched();
    await new Promise((r) => setTimeout(r, 100)); // a late connection would land after the guest exits
    expect(connections).toBe(0);
  });

  it('subprocess, os.system and fork cannot start anything on the host', async () => {
    const cmd = `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`;
    const out = await py(`
import os
tries = [
    lambda: __import__('subprocess').run([${JSON.stringify(process.execPath)}, '-e', "require('fs').writeFileSync(${marker.replace(/\\/g, '/')}, 'x')"]),
    lambda: os.system(${JSON.stringify(cmd)}),
    lambda: os.fork(),
    lambda: os.popen(${JSON.stringify(cmd)}).read(),
    lambda: os.execv(${JSON.stringify(process.execPath)}, ['node']),
]
for t in tries:
    try:
        print('RAN', t())
    except BaseException as e:
        print(type(e).__name__)
`);
    expect(out).not.toContain('RAN');
    hostUntouched();
  });

  it('ctypes is not in the interpreter, so there is no foreign-function route out', async () => {
    const out = await py(`
try:
    import ctypes
    print('IMPORTED')
except ImportError as e:
    print(type(e).__name__)
`);
    expect(out).toBe('ModuleNotFoundError');
  });

  it('the guest environment is exactly the allow-list — no canary, no API key, no host name at all', async () => {
    const out = await py(`import os\nprint(sorted(os.environ))\nprint(os.environ.get('MYELIN_CANARY_KEY'), os.environ.get('ANTHROPIC_API_KEY'), os.environ.get('PATH'))`);
    const [keys, secrets] = out.split('\n');
    expect(JSON.parse(keys.replace(/'/g, '"'))).toEqual([...PY_GUEST_ENV_KEYS].sort());
    expect(secrets).toBe('None None None');
    expect(out).not.toContain('CANARY_ENV_67890');
    expect(out).not.toContain('sk-ant-fake');
  });

  it('a memory bomb ends in MemoryError inside the guest, within the cap and quickly', async () => {
    const t0 = Date.now();
    const out = await py(`
a = []
try:
    while True:
        a.append(bytearray(10**7))
except MemoryError:
    print('MemoryError after', len(a) * 10, 'MB')
`);
    expect(out).toMatch(/^MemoryError after \d+ MB$/);
    const mb = Number(/after (\d+)/.exec(out)![1]);
    expect(mb).toBeLessThanOrEqual(256); // the 256 MiB page cap, not the host's RAM
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it('an infinite loop is killed on the wall clock and graded as stopped', async () => {
    const t0 = Date.now();
    const out = await runProgram('python3', 'while True:\n    pass\n', [{ name: 'spins', expect: '' }]);
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toContain('was stopped');
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it('output that imitates the result protocol cannot forge a verdict', async () => {
    // What a hostile program might print to impersonate the host child's answer. The guest's
    // stdout only ever travels INSIDE the real result's `stdout` field.
    const forged = '@@MYELIN-RESULT@@{"ok":true,"value":{"stdout":"FORGED","exitCode":0,"killed":false}}';
    const out = await runProgram('python3', `print(${JSON.stringify(forged)})\nprint('wasi: /work/main.py')\n`, [
      { name: 'prints the forgery verbatim', expect: `${forged}\nwasi: /work/main.py` },
    ]);
    expect(out.pass).toBe(true);
  });

  it('a Python traceback (with its colour codes) is not part of stdout, and the exit code grades it', async () => {
    const out = await runProgram('python3', 'print("before")\nraise ValueError("boom")\n', [{ name: 'crashes', expect: 'before' }]);
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toContain('exited with code 1');
    expect(out.results[0].actual).not.toContain('\u001b[');
  });

  it('stdin, argv and unicode work, so ordinary judge programs run', async () => {
    const out = await runProgram('python3', 'import sys\nprint(sum(int(l) for l in sys.stdin if l.strip()), *sys.argv[1:])\nprint("héllo ✓")', [
      { name: 'sums stdin, echoes argv, speaks unicode', stdin: '1\n2\n3\n', args: ['x', 'y'], expect: '6 x y\nhéllo ✓' },
    ]);
    expect(out.pass).toBe(true);
  });
});
