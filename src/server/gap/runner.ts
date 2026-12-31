// Executes untrusted JavaScript for the built-in sandbox: learner submissions, model-authored
// references, and functions mined from a repo the learner pointed us at.
//
// The code runs inside QuickJS compiled to WebAssembly (see sandbox/quickjs.ts), hosted by a
// one-shot child process (sandbox/wasm.ts). Three layers, innermost first:
//
//  1. The wasm guest. A separate JS engine in its own linear memory with NO imports: no process,
//     no require, no fetch, no timers, no host object of any kind. Code goes in as text and
//     results come out as JSON, so there is no host realm to climb into. This is the boundary.
//     (The node:vm context this replaced handed the code host-realm TextEncoder/Function objects,
//     and `TextEncoder.constructor('return process')()` was a one-line host takeover.)
//  2. Resource limits inside the guest: a 64 MiB heap, a 512 KiB stack, and an interrupt
//     deadline of 2s per case, so a `while (true) {}`, a ReDoS or an allocation bomb ends as a
//     graded failure rather than a hung server.
//  3. The host child: one job then exit, a scrubbed env (no API keys), `--permission` limiting
//     reads to the engine's own files with no spawn or workers, and a wall-clock SIGKILL from
//     here as the backstop for anything the in-guest interrupt cannot reach. Node's docs call
//     --permission a seat belt, not a guarantee, which is why it is layer 3 and not layer 1.
//
// Residual risk, stated plainly: a memory-safety bug in the WebAssembly engine or in QuickJS
// itself. Nothing else is reachable from guest code.

import { guestLimits } from './sandbox/index.js';
import { runGuest } from './sandbox/wasm.js';
import type { SuiteCase } from './streamConsumer.js';

/** Wall-clock ceiling for one child run. Generous next to the per-case 2s deadline inside the
 *  guest, because this one is the backstop that kills what an interrupt cannot reach. */
const KILL_AFTER_MS = 6_000;

export interface RunnerCaseResult { name: string; pass: boolean; expected?: string; actual?: string }
export interface RunnerResult {
  pass: boolean;
  results: RunnerCaseResult[];
  // The Pinned Contract's "the run could not be graded, and here is why" field. The name is looser
  // than its uses (the sidecar always put missing-entry-point and timeout messages here too) and it
  // is kept because the client already renders it in the right place.
  syntaxError?: string;
  trace?: { fired: string[] };
  scratch?: boolean;
  stressed?: boolean;
  actual?: string;
  chunks?: number;
  runtimeError?: string;
}

/** A function-family test case: plain values in, one value out. JSON-safe by construction — cases
 *  cross the child-process boundary as JSON, so `undefined` can never be an EXPECTED value (an
 *  implementation that returns undefined is exactly what the comparison must reject). */
export interface FnCase { name: string; args: unknown[]; expect: unknown }

/** `family` picks the calling convention: 'stream' (the default, and the only one that existed
 *  before generated exercises went any-domain) drives an async generator over hostile byte chunks;
 *  'function' calls `entryPoint(...args)` and deep-compares the (awaited) return value. */
export type RunnerJob =
  | { kind: 'suite'; family?: 'stream'; code: string; entryPoint: string; cases: SuiteCase[] }
  | { kind: 'suite'; family: 'function'; code: string; entryPoint: string; cases: FnCase[] }
  | { kind: 'scratch'; family?: 'stream'; code: string; entryPoint: string; input: string }
  | { kind: 'scratch'; family: 'function'; code: string; entryPoint: string; input: string };

/** Run one job in a fresh sandboxed child. Resolves to a graded result in every case — a hang,
 *  a crash or a missing sandbox is a RunnerResult with the reason in `syntaxError`, never a throw. */
export async function runInChild(job: RunnerJob, killAfterMs = KILL_AFTER_MS): Promise<RunnerResult> {
  const out = await runGuest<RunnerResult>('js-suite', job, guestLimits(), killAfterMs);
  if (out.ok) return out.value;
  const fail = (syntaxError: string): RunnerResult => ({ pass: false, results: [], syntaxError });
  switch (out.kind) {
    case 'timeout':
      return fail(`your code ran for more than ${Math.round(killAfterMs / 1000)}s without finishing — an unbounded loop somewhere?`);
    case 'start':
      return fail(`runner failed to start: ${out.message}`);
    case 'unavailable':
      return fail(out.message);
    default:
      return fail('the runner crashed before producing a result');
  }
}
