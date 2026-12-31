// The Python guest: CPython compiled to WASI, hosted on an in-memory WASI implementation
// (@bjorn3/browser_wasi_shim) inside a one-shot host child (wasmHost.ts).
//
// Why the shim and not `node:wasi`: node:wasi maps guest paths onto REAL host directories, its own
// docs say not to rely on it for untrusted code, and a preopened stdlib dir turned out writable by
// the guest. The shim has no host filesystem to map. The guest sees exactly: a private in-memory
// copy of the stdlib zip at /lib (a write to it is allowed and dies with the job), an in-memory
// /work holding main.py (same), stdin/stdout/stderr, argv and the few env vars in PY_GUEST_ENV. There is no socket support (importing
// `socket` works, connecting has nothing to call), and `subprocess` hits a wasm trap, which the
// host reports as a crash of the GUEST program, not of the server.
//
// Limits: memory is capped by patching the wasm module's memory section (the release declares
// no maximum, i.e. 4 GiB); CPU cannot be capped from inside, so the parent kills the child on a
// wall clock; output past the cap aborts the run.
//
// Known limit, stated up front: this is the pure-stdlib interpreter. No numpy/pandas/torch, no
// ctypes, zlib, sqlite3, ssl, asyncio or multiprocessing. A mined or generated exercise that
// needs them fails verification here instead of running somewhere less safe.

/** Guest-visible environment: the whole of what `os.environ` shows. No host variable is copied in. */
export const PY_GUEST_ENV = [
  'PYTHONHOME=/', 'PYTHONPATH=/lib/python314.zip', 'PYTHONDONTWRITEBYTECODE=1',
  'PYTHONIOENCODING=utf-8', 'NO_COLOR=1',
];
export const PY_GUEST_ENV_KEYS = PY_GUEST_ENV.map((e) => e.split('=')[0]);

export const PY_MEM_BYTES = 256 * 1024 * 1024;

/**
 * Add a maximum to the module's single memory declaration. The shipped python.wasm declares
 * `min 640 pages, no max`, so without this a `bytearray` loop grows linear memory until the host
 * runs out. With the max set, CPython's allocator sees memory.grow fail and raises MemoryError.
 *
 * It refuses a module whose memory is ALREADY bounded or shared rather than overwriting it: that
 * means the release changed shape and the cap logic needs a human, not a silent re-patch.
 * Plain JS in a string so the host child and the unit test run the very same text.
 */
export const CAP_MEMORY_SRC = String.raw`
function capMemory(bytes, maxPages) {
  if (!(bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d)) throw new Error('not a wasm module');
  let p = 8;
  const rd = () => { let r = 0, s = 0, x; do { x = bytes[p++]; r += (x & 127) * Math.pow(2, s); s += 7; } while (x & 128); return r; };
  const enc = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return o; };
  while (p < bytes.length) {
    const idPos = p;
    const id = bytes[p++];
    const len = rd();
    const bodyStart = p;
    if (id === 5) {
      const count = rd();
      if (count !== 1) throw new Error('unexpected memory count ' + count);
      const flags = bytes[p++];
      if (flags !== 0) throw new Error('memory already has a maximum or is shared (flags ' + flags + ')');
      const min = rd();
      if (min > maxPages) throw new Error('module needs ' + min + ' pages, more than the cap of ' + maxPages);
      const body = [...enc(1), 1, ...enc(min), ...enc(maxPages)];
      const head = Uint8Array.from([5, ...enc(body.length), ...body]);
      const out = new Uint8Array(idPos + head.length + (bytes.length - (bodyStart + len)));
      out.set(bytes.subarray(0, idPos), 0);
      out.set(head, idPos);
      out.set(bytes.subarray(bodyStart + len), idPos + head.length);
      return out;
    }
    p = bodyStart + len;
  }
  throw new Error('no memory section');
}
`;

/** The same function, callable from the parent (used by tests and nothing on the hot path). */
export const capMemory = new Function(`${CAP_MEMORY_SRC}\nreturn capMemory;`)() as
  (bytes: Uint8Array, maxPages: number) => Uint8Array<ArrayBuffer>;

/** The host half, running in the Node child. Result: { stdout, exitCode, trap?, killed? }. */
export const RUN_PY_SOURCE = String.raw`
async function runPy(req) {
  const a = req.assets;
  const shim = await import(a.shim);
  const { readFileSync } = await import('node:fs');
  const mod = await WebAssembly.compile(capMemory(readFileSync(a.wasm), Math.floor(req.limits.memBytes / 65536)));
  const stdlib = new Uint8Array(readFileSync(a.zip));
  const enc = new TextEncoder();
  const chunks = [];
  let outLen = 0;
  let flooded = false;
  const stdout = new shim.ConsoleStdout((b) => {
    outLen += b.byteLength;
    if (outLen > req.limits.outBytes) { flooded = true; throw new Error('output limit exceeded'); }
    chunks.push(Buffer.from(b));
  });
  // Tracebacks go here and are dropped: the judge compares stdout and the exit code, like the
  // host-spawned runtimes did. A flood of stderr is bounded by the wall clock like any loop.
  const stderr = new shim.ConsoleStdout(() => {});
  const fds = [
    new shim.OpenFile(new shim.File(enc.encode(req.job.stdin))),
    stdout,
    stderr,
    new shim.PreopenDirectory('/lib', new Map([['python314.zip', new shim.File(stdlib, { readonly: true })]])),
    new shim.PreopenDirectory('/work', new Map([['main.py', new shim.File(enc.encode(req.job.code))]])),
  ];
  // debug:false is explicit because the shim treats an OMITTED option as "on": it then logs every
  // path the guest opens (the "wasi: ..." lines) and formats every syscall's arguments, which is
  // noise on a protocol channel and measurable time on every job.
  const wasi = new shim.WASI(['python', '-I', '/work/main.py', ...req.job.args], req.guest.env, fds, { debug: false });
  const inst = await WebAssembly.instantiate(mod, { wasi_snapshot_preview1: wasi.wasiImport });
  let exitCode = 0;
  let trap;
  try { exitCode = wasi.start(inst); } catch (e) {
    trap = String((e && e.message) || e).slice(0, 200);
    exitCode = 1;
  }
  const stdoutText = Buffer.concat(chunks).toString('utf8');
  if (flooded) return { stdout: stdoutText, exitCode: null, killed: true };
  return { stdout: stdoutText, exitCode, killed: false, ...(trap ? { trap } : {}) };
}
`;
