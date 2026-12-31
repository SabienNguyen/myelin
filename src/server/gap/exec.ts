// The exec exercise family: a whole PROGRAM under test, in whatever runtimes this machine can
// sandbox.
//
// This is the sandbox's generalist tier. The stream and function families run JavaScript functions
// (runner.ts); this one runs the learner's program as a whole — python3, node, bash, ruby, … —
// feeds each suite case its stdin and argv, and compares stdout. The judge model: nothing about
// the grading knows the language, so one family covers algorithm practice, CLI tools, text
// processing and scripting in every runtime we can run safely.
//
// Trust model: the code that arrives here is UNTRUSTED — a learner's submission, a model-authored
// reference that a prompt-injected web page may have written, or a function mined from someone
// else's repo. Nothing in this file spawns it on the host. Every runtime names the boundary it
// runs behind (`Runtime.sandbox`, see sandbox/index.ts):
//
//   python3, node   WebAssembly guests: CPython-WASI and QuickJS, in a one-shot child with no
//                   network, no host filesystem and no env. Always available once installed.
//   everything else a hardened Docker container: --network none, read-only rootfs, all
//                   capabilities dropped, memory/pids capped, the program mounted read-only.
//                   Available only when Docker, its daemon and the image are all present.
//
// A runtime with no boundary on this machine is reported unavailable with the reason and the fix —
// on every OS, with no fallback to running it directly. (bash, ruby, c, rust, sqlite3, typescript
// and cuda therefore need Docker until the OS-sandbox tier lands; go and java always did.)
// What the boundary costs: the WebAssembly guests are the pure-language subset — python3 is the
// standard library only (no numpy, ctypes, zlib, sqlite3, asyncio), node has fs/readline/util/os
// and nothing else — and exercises that need more fail verification instead of running somewhere
// less safe.
//
// What this still is not: an ENVIRONMENT. One file, one process, no network services, no
// database SERVERS (sqlite qualifies because :memory: lives and dies inside the one process), no
// filesystem fixtures. Claiming more would be the kind of lie this codebase exists to avoid.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunnerResult } from './runner.js';
import { compileOnce, runOnce, sandboxStatus, wallMsFor } from './sandbox/index.js';
import type { SandboxRuntime, SandboxStatus } from './sandbox/types.js';

export { dockerArgs } from './sandbox/docker.js';

export interface ExecCase {
  name: string;
  stdin?: string;
  args?: string[];
  /** Exact expected stdout, compared after trailing-whitespace trim on both sides. */
  expect: string;
}

export interface Runtime extends SandboxRuntime {
  /** Appended to the unavailable reason where the generic Docker advice would under-explain
   *  (cuda: the toolkit implies GPU hardware and a container GPU runtime). */
  installHint?: string;
  /** Comment prefix for scaffolds/statements in this runtime's language. */
  comment: string;
}

// The container images are pinned by tag, never pulled implicitly: a missing image is reported
// with the exact `docker pull` to run, because a grading request that silently starts a
// multi-gigabyte download is a hang report waiting to happen.
const RUNTIMES: Runtime[] = [
  { id: 'node', sandbox: 'wasm-js', file: 'main.js', comment: '//' },
  { id: 'python3', sandbox: 'wasm-py', file: 'main.py', comment: '#' },
  // TypeScript through node's own type stripping — no tsc, no install. Erasable syntax only:
  // enums and namespaces are out, which for judge-sized programs is the right trade against
  // dragging a compiler along. In a container because stripping needs a real node.
  {
    id: 'typescript', sandbox: 'docker', image: 'node:22-alpine',
    containerCmd: ['node', '--experimental-strip-types'], file: 'main.ts', comment: '//',
  },
  { id: 'bash', sandbox: 'docker', image: 'bash:5.2', containerCmd: ['bash'], file: 'main.sh', comment: '#' },
  { id: 'ruby', sandbox: 'docker', image: 'ruby:3.3-alpine', containerCmd: ['ruby'], file: 'main.rb', comment: '#' },
  // SQL through the sqlite3 shell against a fresh in-memory database per case. Each case's stdin
  // carries the fixture ("CREATE TABLE ...; INSERT ...;"); the learner's SQL runs after it, and
  // the expected output is the query's rows in the shell's default pipe-separated form. An SQL
  // error exits 1 (batch mode stops at the failing statement), which grades as a crash — same as
  // a python traceback.
  {
    id: 'sqlite', sandbox: 'docker', image: 'keinos/sqlite3:3.47.2',
    containerCmd: ['sqlite3', '-batch', ':memory:'], stdinProgram: true, file: 'main.sql', comment: '--',
  },
  // Compiled runtimes: one compile per suite, then the binary per case — both inside the container
  // (a compiler is a program that reads files: `#include "/secret"` makes gcc echo them).
  { id: 'c', sandbox: 'docker', image: 'gcc:14', compileArgv: ['cc', '$SRC', '-O2', '-o', '$OUT'], file: 'main.c', comment: '//' },
  { id: 'rust', sandbox: 'docker', image: 'rust:1.84-slim', compileArgv: ['rustc', '$SRC', '-O', '-o', '$OUT'], file: 'main.rs', comment: '//' },
  // CUDA for the GPU-learning path: same compile-once shape, via nvcc, with the GPUs passed
  // through. UNTESTED on a GPU machine — nothing here could exercise `--gpus`.
  {
    id: 'cuda', sandbox: 'docker', image: 'nvidia/cuda:12.6.3-devel-ubuntu24.04',
    compileArgv: ['nvcc', '$SRC', '-O2', '-o', '$OUT'], gpus: true, file: 'main.cu', comment: '//',
    installHint: 'cuda also needs an NVIDIA GPU and the NVIDIA Container Toolkit for Docker',
  },
  // `go run` compiles per case; `java Main.java` is the single-file source launcher (Java 11+).
  // Both are one-file judge runs — multi-file projects and services stay out of scope.
  { id: 'go', sandbox: 'docker', image: 'golang:1.24-alpine', containerCmd: ['go', 'run'], file: 'main.go', comment: '//' },
  { id: 'java', sandbox: 'docker', image: 'eclipse-temurin:21', containerCmd: ['java'], file: 'Main.java', comment: '//' },
];

export interface RuntimeStatus {
  id: string;
  available: boolean;
  /** When unavailable: what is missing and — where actionable — the exact command that fixes it. */
  reason?: string;
  /** The boundary this runtime runs behind, so the UI can say WHY it is (un)available. */
  sandbox?: SandboxStatus;
}

/**
 * Availability with the REASON attached. A runtime is available iff the boundary it runs behind is
 * (sandbox/index.ts caches the stable verdicts and re-probes the ones a user fixes mid-session:
 * daemon down, image not pulled, python assets not bundled yet).
 */
export async function runtimeStatus(id: string): Promise<RuntimeStatus> {
  const rt = RUNTIMES.find((r) => r.id === id);
  if (!rt) return { id, available: false, reason: `unknown runtime "${id}"` };
  const sandbox = await sandboxStatus(rt);
  if (sandbox.available) return { id, available: true, sandbox };
  const reason = rt.installHint ? `${sandbox.reason} — ${rt.installHint}` : sandbox.reason;
  return { id, available: false, reason, sandbox: { ...sandbox, reason } };
}

export async function runtimeAvailable(id: string): Promise<boolean> {
  return (await runtimeStatus(id)).available;
}

export function runtimeFor(id: string): Runtime | undefined {
  return RUNTIMES.find((r) => r.id === id);
}

export async function availableRuntimes(): Promise<string[]> {
  // Probed in parallel, like runtimeStatuses below. Sequentially this is the SUM of every probe,
  // and a container runtime's probe is up to three docker invocations — `docker info` on a cold
  // machine takes seconds, and the image-missing verdict is deliberately not cached, so it pays
  // that again on every call.
  const ok = await Promise.all(RUNTIMES.map((rt) => runtimeAvailable(rt.id)));
  return RUNTIMES.filter((_, i) => ok[i]).map((rt) => rt.id);
}

/** Every runtime with its status — the /api/gap/environments payload, reasons included. */
export async function runtimeStatuses(): Promise<RuntimeStatus[]> {
  return Promise.all(RUNTIMES.map((rt) => runtimeStatus(rt.id)));
}

/** Why a suite handed connection strings cannot run: the exercise's program must reach a real
 *  service (environment.ts), and the sandbox deliberately has no network. */
export const ENVIRONMENT_REFUSAL = 'this exercise needs its program to reach a live service (redis/postgres) over the network, '
  + 'and the sandbox has no network — environment exercises are unavailable until the OS-sandbox tier adds a scoped allowance';

const normalize = (s: string): string => s.replace(/\r\n/g, '\n').trimEnd();

/** The temp dir a container mounts. WebAssembly guests get the program as text and need none. */
function stage(rt: Runtime, code: string): string | undefined {
  if (rt.sandbox !== 'docker') return undefined;
  const dir = mkdtempSync(join(tmpdir(), 'lwh-exec-'));
  writeFileSync(join(dir, rt.file), code);
  return dir;
}

/**
 * Run the learner's program against the suite: one process per case, stdin/args in, stdout
 * compared after trailing-whitespace trim. Returns the RunnerResult shape everything downstream
 * already renders. A nonzero exit is a failure for that case with the exit named — a program that
 * crashes on an edge case should read as exactly that. Nothing is spawned unless the runtime's
 * boundary is up.
 */
export async function runProgram(
  runtimeId: string, code: string, cases: ExecCase[], envVars: Record<string, string> = {},
): Promise<RunnerResult> {
  const rt = runtimeFor(runtimeId);
  if (!rt) return { pass: false, results: [], syntaxError: `unknown runtime "${runtimeId}"` };
  if (Object.keys(envVars).length > 0) return { pass: false, results: [], syntaxError: ENVIRONMENT_REFUSAL };
  const status = await runtimeStatus(runtimeId);
  if (!status.available) {
    return { pass: false, results: [], syntaxError: status.reason ?? `${rt.id} is not available` };
  }
  const dir = stage(rt, code);
  const src = { code, dir };
  try {
    if (rt.compileArgv) {
      const compileError = await compileOnce(rt, src);
      if (compileError) return { pass: false, results: [], syntaxError: compileError };
    }
    const results: RunnerResult['results'] = [];
    const fired: string[] = [];
    for (const c of cases) {
      // stdinProgram runtimes: the case's stdin is the setup script, the learner's code follows it.
      const stdin = rt.stdinProgram ? `${c.stdin ?? ''}\n${code}` : c.stdin ?? '';
      const run = await runOnce(rt, src, c.args ?? [], stdin);
      if (run.spawnError) {
        return { pass: false, results: [], syntaxError: `could not start ${rt.id}: ${run.spawnError}` };
      }
      const actualOut = normalize(run.stdout);
      const expected = normalize(c.expect);
      const ok = !run.killed && run.exitCode === 0 && actualOut === expected;
      const row: RunnerResult['results'][number] = { name: c.name, pass: ok };
      if (!ok) {
        row.expected = expected;
        row.actual = run.killed
          ? `ran past ${Math.round(wallMsFor(rt) / 1000)}s (or flooded output) and was stopped`
          : run.exitCode !== 0
            ? `exited with code ${run.exitCode}${actualOut ? ` — stdout: ${actualOut.slice(0, 200)}` : ''}`
            : actualOut;
      }
      results.push(row);
      if (ok) fired.push(c.name);
    }
    return { pass: results.every((r) => r.pass), results, trace: { fired } };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** Scratch for programs: the learner's own stdin, their program's own stdout, nothing asserted. */
export async function scratchProgram(
  runtimeId: string, code: string, stdin: string, envVars: Record<string, string> = {},
): Promise<RunnerResult> {
  const rt = runtimeFor(runtimeId);
  if (!rt) return { pass: false, results: [], scratch: true, runtimeError: `unknown runtime "${runtimeId}"` };
  if (Object.keys(envVars).length > 0) return { pass: false, results: [], scratch: true, runtimeError: ENVIRONMENT_REFUSAL };
  const status = await runtimeStatus(runtimeId);
  if (!status.available) {
    return { pass: false, results: [], scratch: true, runtimeError: status.reason ?? `${rt.id} is not available` };
  }
  const dir = stage(rt, code);
  const src = { code, dir };
  try {
    if (rt.compileArgv) {
      const compileError = await compileOnce(rt, src);
      if (compileError) return { pass: false, results: [], scratch: true, runtimeError: compileError };
    }
    const run = await runOnce(rt, src, [], rt.stdinProgram ? `${stdin}\n${code}` : stdin);
    if (run.spawnError) {
      return { pass: false, results: [], scratch: true, runtimeError: `could not start ${rt.id}: ${run.spawnError}` };
    }
    if (run.killed) {
      return { pass: false, results: [], scratch: true, runtimeError: `ran past ${Math.round(wallMsFor(rt) / 1000)}s (or flooded output) and was stopped` };
    }
    return { pass: true, results: [], scratch: true, actual: normalize(run.stdout) };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
