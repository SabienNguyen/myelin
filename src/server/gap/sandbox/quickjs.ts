// The JavaScript guest: QuickJS compiled to WebAssembly (quickjs-emscripten), driven from a
// one-shot host child (wasmHost.ts).
//
// Why this is a boundary and `node:vm` was not: the guest is a separate JS engine in its own
// linear memory. It has no host imports at all — nothing from the host realm is ever injected
// into it, so there is no host `Function` to climb to via `TextEncoder.constructor(...)` (the
// escape that worked against the vm context, security.md finding 2). Code goes in as text and
// results come out as JSON strings; the harness that compares results runs on the host side.
//
// Everything below that says "guest" is a string of JavaScript evaluated INSIDE QuickJS. The host
// runner (RUN_JS_SOURCE) is also a string, because the child is started with `-e` and a lone
// string constant cannot be left behind by tsc, asar packing or the AppImage the way a separate
// script file could. Rules for editing these strings: they are String.raw templates, so never use
// a backtick or `${` inside them, and keep them ES2020-plain (the guest is QuickJS, not V8).

/** Per-case budget inside the guest. A synchronous loop is interrupted at this deadline. */
export const CASE_MS = 2_000;
export const GUEST_MEM_BYTES = 64 * 1024 * 1024;
/** QuickJS's own recursion limit. Deep recursion must end as a catchable guest "stack overflow",
 *  which means this has to trip BEFORE the host V8's native stack does: every guest frame costs
 *  native wasm frames too, and at 512 KiB a plain `f(n+1)+1` recursion overflowed the host first
 *  (a RangeError out of the engine, state unusable). 384 KiB leaves headroom, at the price of
 *  ~2,200 frames of guest recursion — shallower than node's ~10,000, so very deep recursive
 *  exercises fail with "stack overflow" here. */
export const GUEST_STACK_BYTES = 384 * 1024;

/** The exercises' globals QuickJS lacks: TextEncoder/TextDecoder (UTF-8) and a silent console. */
export const GUEST_POLYFILLS = String.raw`
(function () {
  globalThis.TextEncoder = class TextEncoder {
    get encoding() { return 'utf-8'; }
    encode(input) {
      var s = input === undefined ? '' : String(input), out = [];
      for (var i = 0; i < s.length; i++) {
        var c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
          var d = s.charCodeAt(i + 1);
          if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
        }
        if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      }
      return Uint8Array.from(out);
    }
  };
  globalThis.TextDecoder = class TextDecoder {
    constructor() { this.encoding = 'utf-8'; this.fatal = false; this.pending = []; }
    decode(input, opts) {
      var stream = !!(opts && opts.stream);
      var b = this.pending;
      if (input !== undefined && input !== null) {
        var u = input instanceof ArrayBuffer ? new Uint8Array(input)
          : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : Uint8Array.from(input);
        b = b.concat(Array.from(u));
      }
      this.pending = [];
      var out = '', i = 0, n = b.length;
      while (i < n) {
        var c = b[i], need = 0, lo = 0x80, hi = 0xbf, cp = 0;
        if (c < 0x80) { out += String.fromCharCode(c); i++; continue; }
        if (c >= 0xc2 && c <= 0xdf) { need = 1; cp = c & 0x1f; }
        else if (c >= 0xe0 && c <= 0xef) { need = 2; cp = c & 0x0f; if (c === 0xe0) lo = 0xa0; if (c === 0xed) hi = 0x9f; }
        else if (c >= 0xf0 && c <= 0xf4) { need = 3; cp = c & 0x07; if (c === 0xf0) lo = 0x90; if (c === 0xf4) hi = 0x8f; }
        else { out += '\ufffd'; i++; continue; }
        var j = 1, bad = false;
        for (; j <= need; j++) {
          if (i + j >= n) break;
          var d = b[i + j];
          if (d < lo || d > hi) { bad = true; break; }
          lo = 0x80; hi = 0xbf; cp = (cp << 6) | (d & 0x3f);
        }
        if (bad) { out += '\ufffd'; i += j; continue; }
        if (j <= need) {
          if (stream) { this.pending = b.slice(i); break; }
          out += '\ufffd'; break;
        }
        out += String.fromCodePoint(cp); i += need + 1;
      }
      return out;
    }
  };
  var noop = function () {};
  globalThis.console = { log: noop, info: noop, warn: noop, error: noop, debug: noop };
})();
`;

/** Defined AFTER the learner's code has loaded, so a learner top-level `function ser` cannot
 *  collide with it. `ser` sorts keys so comparison is by VALUE, and maps `undefined` to a sentinel
 *  so a do-nothing implementation compares UNEQUAL to every JSON expectation instead of vanishing
 *  from JSON.stringify. */
export const GUEST_HARNESS = String.raw`
(function () {
  var sortKeys = function sk(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sk);
    return Object.keys(v).sort().reduce(function (o, k) { o[k] = sk(v[k]); return o; }, {});
  };
  var ser = function (v) { return JSON.stringify(v === undefined ? '\u0000undefined' : sortKeys(v)); };
  // String(e), not e.message: 'Error: boom' names the kind of failure, as it always did here.
  var msg = function (e) { return String(e); };
  var finish = function (o) { globalThis.__res = JSON.stringify(o); };
  var fn = globalThis.__fn;
  globalThis.__myelin = {
    callFn: function (args) {
      globalThis.__res = null;
      Promise.resolve().then(function () { return fn.apply(undefined, args); })
        .then(function (v) { finish({ ok: true, s: ser(v) }); }, function (e) { finish({ ok: false, err: msg(e) }); });
    },
    callStream: function (chunks) {
      globalThis.__res = null;
      (async function () {
        try {
          var out = [];
          var it = (async function* () { for (var i = 0; i < chunks.length; i++) yield Uint8Array.from(chunks[i]); })();
          for await (var v of fn(it)) out.push(v);
          finish({ ok: true, s: JSON.stringify(out) });
        } catch (e) { finish({ ok: false, err: msg(e) }); }
      })();
    },
  };
})();
`;

/** exec:node — the small Node-flavoured surface a judge-style program uses: argv, stdin (as an
 *  event stream, via readFileSync(0), or readline), stdout, exit codes, timers on a VIRTUAL clock
 *  (a sleep costs nothing and cannot hang the job), and `require` for exactly four modules.
 *  Anything else throws a message that says so — a program needing real Node modules must fail
 *  loudly here, never be handed to a host node. */
export const NODE_PRELUDE = String.raw`
(function () {
  var out = [], outLen = 0, cap = globalThis.__outCap, EXIT = { exit: true };
  var st = { exited: false, code: 0, flood: false };
  var stdinText = String(globalThis.__stdin || '');
  var fmt1 = function (a) {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return String(a.stack || a);
    if (a !== null && typeof a === 'object') { try { return JSON.stringify(a); } catch (e) { return String(a); } }
    return String(a);
  };
  var fmt = function (args) { return Array.prototype.map.call(args, fmt1).join(' '); };
  var write = function (s) {
    if (st.exited) return;
    s = String(s); outLen += s.length;
    if (outLen > cap) { st.flood = true; st.exited = true; throw EXIT; }
    out.push(s);
  };
  var guard = function (f) {
    return function () {
      try { return f.apply(this, arguments); }
      catch (e) { if (e !== EXIT && !st.exited) { st.exited = true; st.code = 1; } }
    };
  };

  var timers = [], seq = 0, now = 0;
  var addTimer = function (f, ms, args, repeat) {
    var id = ++seq, d = Math.max(0, +ms || 0);
    timers.push({ id: id, at: now + d, seq: id, f: f, args: args, every: repeat ? Math.max(1, d) : 0 });
    return id;
  };
  var clear = function (id) { timers = timers.filter(function (t) { return t.id !== id; }); };
  globalThis.setTimeout = function (f, ms) { return addTimer(f, ms, Array.prototype.slice.call(arguments, 2), false); };
  globalThis.setInterval = function (f, ms) { return addTimer(f, ms, Array.prototype.slice.call(arguments, 2), true); };
  globalThis.setImmediate = function (f) { return addTimer(f, 0, Array.prototype.slice.call(arguments, 1), false); };
  globalThis.clearTimeout = globalThis.clearInterval = globalThis.clearImmediate = clear;
  globalThis.queueMicrotask = function (f) { Promise.resolve().then(f); };

  var listeners = {}, scheduled = false, consumed = false;
  var emit = function (ev, arg) { (listeners[ev] || []).slice().forEach(function (f) { guard(f)(arg); }); };
  var schedule = function () {
    if (scheduled) return;
    scheduled = true;
    Promise.resolve().then(function () {
      if (listeners.readable) emit('readable');
      if (stdinText && !consumed) { consumed = true; emit('data', stdinText); }
      emit('end'); emit('close');
    });
  };
  var stdin = {
    isTTY: false, fd: 0,
    setEncoding: function () { return stdin; },
    on: function (ev, f) { (listeners[ev] = listeners[ev] || []).push(f); if (ev === 'data' || ev === 'end' || ev === 'readable') schedule(); return stdin; },
    read: function () { if (consumed || !stdinText) return null; consumed = true; return stdinText; },
    resume: function () { schedule(); return stdin; }, pause: function () { return stdin; },
    off: function () { return stdin; }, removeListener: function () { return stdin; }, unref: function () {},
  };
  stdin.once = stdin.addListener = stdin.on;
  stdin[Symbol.asyncIterator] = async function* () { if (stdinText) { consumed = true; yield stdinText; } };

  var lineIdx = 0;
  var lines = stdinText.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  var readline = {
    createInterface: function () {
      var ls = {}, sched = false, closed = false;
      var emitRl = function (ev, arg) { (ls[ev] || []).slice().forEach(function (f) { guard(f)(arg); }); };
      var rl = {
        on: function (ev, f) {
          (ls[ev] = ls[ev] || []).push(f);
          if (!sched && (ev === 'line' || ev === 'close')) {
            sched = true;
            Promise.resolve().then(function () {
              while (!closed && lineIdx < lines.length && !st.exited) emitRl('line', lines[lineIdx++]);
              if (!closed) { closed = true; emitRl('close'); }
            });
          }
          return rl;
        },
        close: function () { if (!closed) { closed = true; emitRl('close'); } },
        question: function (q, cb) { write(q); var l = lines[lineIdx++]; Promise.resolve().then(function () { guard(cb)(l === undefined ? '' : l); }); },
        setPrompt: function () {}, prompt: function () {}, pause: function () { return rl; }, resume: function () { return rl; },
      };
      rl.once = rl.addListener = rl.on;
      rl[Symbol.asyncIterator] = async function* () { while (!closed && lineIdx < lines.length) yield lines[lineIdx++]; };
      return rl;
    },
  };

  var enoent = function (p) { var e = new Error("ENOENT: no such file or directory, open '" + p + "'"); e.code = 'ENOENT'; return e; };
  var fs = {
    readFileSync: function (p) { if (p === 0 || p === '/dev/stdin') return stdinText; throw enoent(p); },
    writeFileSync: function (p, d) { if (p === 1 || p === '/dev/stdout') { write(d); return; } throw enoent(p); },
    writeSync: function (fd, d) { if (fd === 1) write(d); return String(d).length; },
    existsSync: function (p) { return p === '/dev/stdin'; },
  };

  var proc = {
    argv: globalThis.__argv, env: {}, platform: 'linux', version: 'v22.0.0', versions: { node: '22.0.0' }, pid: 1, exitCode: undefined,
    cwd: function () { return '/work'; },
    exit: function (c) { if (!st.exited) { st.exited = true; st.code = c === undefined ? (proc.exitCode || 0) : c; } throw EXIT; },
    nextTick: function (f) { var a = Array.prototype.slice.call(arguments, 1); Promise.resolve().then(function () { guard(f).apply(null, a); }); },
    on: function () { return proc; }, once: function () { return proc; },
    stdout: { write: function (s) { write(s); return true; }, isTTY: false, columns: 80 },
    stderr: { write: function () { return true; }, isTTY: false },
    stdin: stdin,
  };
  var mods = { fs: fs, readline: readline, os: { EOL: '\n' }, util: { format: fmt, inspect: fmt1 } };
  var req = function (name) {
    var key = String(name).replace(/^node:/, '');
    if (Object.prototype.hasOwnProperty.call(mods, key)) return mods[key];
    throw new Error("Cannot find module '" + name + "': this program runs in a sandbox with no Node.js modules except fs (stdin/stdout only), readline, util and os");
  };
  var mod = { exports: {} };
  req.main = mod;
  globalThis.require = req; globalThis.module = mod; globalThis.exports = mod.exports;
  globalThis.__filename = '/work/main.js'; globalThis.__dirname = '/work';
  globalThis.process = proc;
  var log = function () { write(fmt(arguments) + '\n'); };
  var quiet = function () {};
  globalThis.console = { log: log, info: log, debug: log, dir: log, table: log, error: quiet, warn: quiet, trace: quiet };

  globalThis.__node = {
    tick: function () {
      if (st.exited || !timers.length) return false;
      timers.sort(function (a, b) { return a.at - b.at || a.seq - b.seq; });
      var t = timers.shift();
      now = Math.max(now, t.at);
      if (t.every) { t.at = now + t.every; t.seq = ++seq; timers.push(t); }
      guard(t.f).apply(null, t.args);
      return true;
    },
    summary: function () {
      return JSON.stringify({ o: out.join(''), exited: st.exited, code: st.exited ? st.code : (proc.exitCode || 0), flood: st.flood });
    },
  };
})();
`;

/** The host half, running in the Node child. `req` carries the job, the guest sources above and
 *  the limits; the result is whatever the mode's caller expects (RunnerResult for a suite or
 *  scratch run, { stdout, exitCode, killed } for a program). */
export const RUN_JS_SOURCE = String.raw`
const serHost = (v) => {
  const sk = (x) => {
    if (x === null || typeof x !== 'object') return x;
    if (Array.isArray(x)) return x.map(sk);
    return Object.keys(x).sort().reduce((o, k) => { o[k] = sk(x[k]); return o; }, {});
  };
  return JSON.stringify(v === undefined ? '\u0000undefined' : sk(v));
};

async function runJs(req) {
  const core = await import(req.assets.core);
  const variant = (await import(req.assets.variant)).default;
  const QuickJS = await core.newQuickJSWASMModuleFromVariant(variant);
  const lim = req.limits;
  const LOOP_MSG = 'your code ran for more than ' + Math.round(lim.caseMs / 1000) + 's on one test case without finishing — an unbounded loop somewhere?';
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(lim.memBytes);
  rt.setMaxStackSize(lim.stackBytes);
  const st = { deadline: Infinity, interrupted: false };
  rt.setInterruptHandler(() => {
    if (Date.now() > st.deadline) { st.interrupted = true; return true; }
    return false;
  });
  const vm = rt.newContext();
  const arm = (ms) => { st.deadline = Date.now() + ms; st.interrupted = false; };
  const errText = (e) => (e && typeof e === 'object' ? (e.name ? e.name + ': ' + e.message : JSON.stringify(e)) : String(e));
  const run = (src) => {
    const r = vm.evalCode(src);
    if (r.error) { const t = errText(vm.dump(r.error)); r.error.dispose(); return { err: t }; }
    return { value: r.value };
  };
  const drop = (r) => { if (r.value) r.value.dispose(); };
  const pump = () => {
    for (let i = 0; i < 1000000 && rt.hasPendingJob() && !st.interrupted; i++) {
      const r = rt.executePendingJobs();
      if (r.error) { r.error.dispose(); break; }
    }
  };
  const readGlobal = (name) => { const h = vm.getProp(vm.global, name); const v = vm.dump(h); h.dispose(); return v; };

  if (req.mode === 'js-program') return runProgramJs();
  return runSuiteJs();

  function runProgramJs() {
    try { return runProgramJsUnsafe(); } catch (e) {
      // Host stack exhausted inside the engine (see GUEST_STACK_BYTES): report a crashed program.
      return { stdout: '', exitCode: 1, killed: false };
    }
  }

  function runProgramJsUnsafe() {
    const j = req.job;
    arm(lim.wallMs);
    drop(run('globalThis.__stdin = ' + JSON.stringify(j.stdin) + '; globalThis.__argv = ' + JSON.stringify(['node', '/work/main.js', ...j.args]) + '; globalThis.__outCap = ' + lim.outBytes + ';'));
    drop(run(req.guest.polyfills));
    drop(run(req.guest.nodePrelude));
    const top = run(j.code);
    drop(top);
    for (let i = 0; i < 1000000 && !st.interrupted; i++) {
      pump();
      if (st.interrupted) break;
      const t = run('__node.tick()');
      if (t.err) break;
      const ran = vm.dump(t.value);
      t.value.dispose();
      if (!ran) break;
    }
    if (st.interrupted) return { stdout: '', exitCode: null, killed: true };
    const s = run('__node.summary()');
    const sum = JSON.parse(vm.dump(s.value));
    if (sum.flood) return { stdout: sum.o, exitCode: null, killed: true };
    return { stdout: sum.o, exitCode: sum.exited ? sum.code : (top.err ? 1 : sum.code), killed: false };
  }

  function runSuiteJs() {
    const job = req.job;
    const loopFail = () => (job.kind === 'scratch'
      ? { pass: false, results: [], scratch: true, runtimeError: LOOP_MSG }
      : { pass: false, results: [], syntaxError: LOOP_MSG });
    arm(lim.caseMs);
    drop(run(req.guest.polyfills));
    arm(lim.caseMs);
    const loaded = run(job.code + '\n;' + job.entryPoint);
    if (loaded.err) return { pass: false, results: [], syntaxError: st.interrupted ? LOOP_MSG : loaded.err };
    if (vm.typeof(loaded.value) !== 'function') {
      loaded.value.dispose();
      return { pass: false, results: [], syntaxError: 'no function named ' + job.entryPoint + ' was defined' };
    }
    vm.setProp(vm.global, '__fn', loaded.value);
    loaded.value.dispose();
    arm(lim.caseMs);
    const h = run(req.guest.harness);
    if (h.err) return { pass: false, results: [], syntaxError: 'runner protocol error: ' + h.err };
    h.value.dispose();

    const callCase = (snippet) => {
      try {
        arm(lim.caseMs);
        const r = run('globalThis.__res = null; ' + snippet);
        if (r.err) return st.interrupted ? { loop: true } : { ok: false, err: r.err };
        r.value.dispose();
        pump();
        if (st.interrupted) return { loop: true };
        const s = readGlobal('__res');
        // The promise never settled and no job is left to settle it: an await on something that
        // cannot resolve. Reported like the old per-case timeout, without waiting out a clock.
        if (typeof s !== 'string') return { ok: false, err: 'timeout' };
        return JSON.parse(s);
      } catch (e) {
        // The HOST engine's stack ran out inside the guest (a RangeError unwound through wasm).
        // The guest's state is not trustworthy after that, so the job stops here — see below.
        return { ok: false, err: 'RangeError: stack overflow', fatal: true };
      }
    };
    const slices = (bytes) => { const out = []; for (let i = 0; i < bytes.length; i += 7) out.push(bytes.slice(i, i + 7)); return out; };

    const isFn = job.family === 'function';
    if (job.kind === 'scratch') {
      if (isFn) {
        let args;
        try { args = JSON.parse(String(job.input ?? '')); } catch {
          return { pass: false, results: [], scratch: true, runtimeError: 'write the arguments as a JSON array, e.g. [3, "abc"]' };
        }
        if (!Array.isArray(args)) args = [args];
        const o = callCase('__myelin.callFn(' + JSON.stringify(args) + ')');
        if (o.loop) return loopFail();
        return o.ok ? { pass: true, results: [], scratch: true, actual: o.s } : { pass: false, results: [], scratch: true, runtimeError: o.err };
      }
      // Deliberately awkward 7-byte slices: a scratch run that chunked on line boundaries would
      // quietly pass the very implementations the suite exists to catch.
      const chunks = slices([...new TextEncoder().encode(String(job.input ?? ''))]);
      const o = callCase('__myelin.callStream(' + JSON.stringify(chunks) + ')');
      if (o.loop) return loopFail();
      return o.ok ? { pass: true, results: [], scratch: true, actual: o.s, chunks: chunks.length } : { pass: false, results: [], scratch: true, runtimeError: o.err };
    }

    const results = [];
    const fired = [];
    for (let i = 0; i < job.cases.length; i++) {
      const c = job.cases[i];
      const o = callCase(isFn ? '__myelin.callFn(' + JSON.stringify(c.args) + ')' : '__myelin.callStream(' + JSON.stringify(c.chunks) + ')');
      if (o.loop) return loopFail();
      const want = isFn ? serHost(c.expect) : JSON.stringify(c.expect);
      const ok = o.ok === true && o.s === want;
      const row = { name: c.name, pass: ok };
      // expected/actual ship ONLY for a failing case — the client puts them behind a deliberate
      // reveal that caps the run's evidence, so there is no reason to send the answer for a case
      // the learner already passed.
      if (!ok) { row.expected = want; row.actual = o.ok ? o.s : 'threw: ' + o.err; }
      results.push(row);
      if (ok) fired.push(c.name);
      if (o.fatal) {
        for (const rest of job.cases.slice(i + 1)) results.push({ name: rest.name, pass: false, expected: isFn ? serHost(rest.expect) : JSON.stringify(rest.expect), actual: 'not run: the sandbox stopped after a stack overflow' });
        break;
      }
    }
    return { pass: results.every((r) => r.pass), results, trace: { fired } };
  }
}
`;
