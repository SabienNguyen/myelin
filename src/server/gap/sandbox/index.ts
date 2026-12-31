// The sandbox's front door. exec.ts and runner.ts ask THIS module whether a runtime can run and
// then run it; neither spawns a program on its own. The invariant everything here protects:
// untrusted code runs inside a boundary or not at all. A runtime whose boundary is missing is
// reported unavailable WITH the reason, and `runOnce`/`compileOnce` refuse before any process
// starts — there is no host fallback to fall into.
//
// Routing (SandboxRuntime.sandbox):
//   wasm-js  QuickJS-in-WebAssembly, one-shot child        (always available once `npm ci` ran)
//   wasm-py  CPython-WASI on an in-memory WASI shim         (needs `npm run bundle:python-wasi`)
//   docker   hardened container                             (needs Docker, its daemon and the image)
// Not here yet: an OS-sandbox tier (MXC / Seatbelt / bwrap) for bash, ruby, c, rust and friends
// without Docker. Until it lands those runtimes are Docker-or-unavailable on EVERY OS.

import { jsAssets, pyAssets } from './assets.js';
import {
  compileDocker, containerName, containerUser, dockerArgs, dockerStatus, MAX_OUTPUT_BYTES, runDocker,
} from './docker.js';
import { GUEST_MEM_BYTES, GUEST_STACK_BYTES, CASE_MS } from './quickjs.js';
import { PY_MEM_BYTES } from './pythonWasi.js';
import type { ProgramRun, SandboxRuntime, SandboxStatus } from './types.js';
import { runGuest, type GuestLimits } from './wasm.js';

export type { ProgramRun, SandboxKind, SandboxRuntime, SandboxStatus, Tier } from './types.js';

/** What a program may run, wall-clock, per case. Generous next to the guests' own deadlines: this
 *  is the backstop that kills what an in-guest interrupt cannot reach. */
export const PROGRAM_WALL_MS = 6_000;
/** Container cases get longer: `go run` compiles per case, and a cold container start adds real
 *  seconds that have nothing to do with the learner's program. */
export const CONTAINER_WALL_MS = 30_000;

export const wallMsFor = (rt: SandboxRuntime): number => (rt.sandbox === 'docker' ? CONTAINER_WALL_MS : PROGRAM_WALL_MS);

export function guestLimits(over: Partial<GuestLimits> = {}): GuestLimits {
  return {
    wallMs: PROGRAM_WALL_MS, caseMs: CASE_MS, memBytes: GUEST_MEM_BYTES, stackBytes: GUEST_STACK_BYTES, outBytes: MAX_OUTPUT_BYTES, ...over,
  };
}

async function probe(rt: SandboxRuntime): Promise<SandboxStatus & { cacheable: boolean }> {
  if (rt.sandbox === 'wasm-js') {
    const a = jsAssets();
    return a.ok
      ? { available: true, tier: 'wasm', backend: 'quickjs-wasm', cacheable: false }
      : { available: false, tier: 'wasm', backend: 'quickjs-wasm', reason: `${rt.id}: ${a.reason}`, cacheable: false };
  }
  if (rt.sandbox === 'wasm-py') {
    const a = pyAssets();
    return a.ok
      ? { available: true, tier: 'wasm', backend: 'cpython-wasi', cacheable: false }
      : { available: false, tier: 'wasm', backend: 'cpython-wasi', reason: `${rt.id}: ${a.reason}`, cacheable: false };
  }
  return dockerStatus(rt);
}

const statusCache = new Map<string, SandboxStatus>();

/**
 * The boundary behind a runtime, with the reason it is missing when it is. Only Docker verdicts that
 * cannot change mid-session are cached (a `docker info` is seconds); the WebAssembly checks are a
 * few stat calls and are never cached, so assets bundled — or deleted — mid-session are seen at
 * once, and neither a stale "unavailable" nor a stale "available" outlives the change.
 */
export async function sandboxStatus(rt: SandboxRuntime): Promise<SandboxStatus> {
  const hit = statusCache.get(rt.id);
  if (hit) return hit;
  const { cacheable, ...status } = await probe(rt);
  if (cacheable) statusCache.set(rt.id, status);
  return status;
}

/** The program as the sandbox gets it: the text for the WebAssembly guests, the temp dir that
 *  holds it for a container. */
export interface ProgramSource { code: string; dir?: string }

const guestFailure = (kind: string, message: string): ProgramRun => (kind === 'timeout'
  ? { stdout: '', exitCode: null, killed: true }
  : { stdout: '', exitCode: null, killed: false, spawnError: message });

/** Run one program once (one case: its stdin and argv). Never spawns when the boundary is absent. */
export async function runOnce(rt: SandboxRuntime, src: ProgramSource, args: string[], stdin: string): Promise<ProgramRun> {
  const status = await sandboxStatus(rt);
  if (!status.available) return { stdout: '', exitCode: null, killed: false, spawnError: status.reason ?? `${rt.id} is not available` };

  if (rt.sandbox === 'docker') {
    const name = containerName();
    return runDocker(dockerArgs(rt, src.dir!, args, { user: containerUser(), name }), stdin, CONTAINER_WALL_MS, name);
  }
  const limits = guestLimits(rt.sandbox === 'wasm-py' ? { memBytes: PY_MEM_BYTES } : {});
  const out = await runGuest<{ stdout: string; exitCode: number | null; killed: boolean }>(
    rt.sandbox === 'wasm-py' ? 'py-program' : 'js-program',
    { code: src.code, stdin, args },
    limits,
    // Past the in-guest deadline: process start + engine boot happen outside it.
    PROGRAM_WALL_MS + 2_000,
  );
  return out.ok ? out.value : guestFailure(out.kind, out.message);
}

/** Compile once per suite (compiled runtimes, docker only). Null on success, else the complaint. */
export async function compileOnce(rt: SandboxRuntime, src: ProgramSource): Promise<string | null> {
  const status = await sandboxStatus(rt);
  if (!status.available) return status.reason ?? `${rt.id} is not available`;
  return compileDocker(rt, src.dir!, CONTAINER_WALL_MS);
}
