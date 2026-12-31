// Parent side of Tier 0: start the one-shot host child, hand it a job, kill it on the wall clock,
// and turn whatever came back (or didn't) into a typed outcome. Nothing here interprets the
// result — runner.ts and exec.ts map it onto their own result shapes.

import { spawn } from 'node:child_process';
import { guestHostEnv } from './env.js';
import { jsAssets, pyAssets } from './assets.js';
import { HOST_SOURCE, RESULT_MARK } from './wasmHost.js';
import { GUEST_HARNESS, GUEST_POLYFILLS, NODE_PRELUDE } from './quickjs.js';
import { PY_GUEST_ENV } from './pythonWasi.js';

export type GuestMode = 'js-suite' | 'js-program' | 'py-program';

export interface GuestLimits {
  /** In-guest deadline for a whole program run (js-program). */
  wallMs: number;
  /** In-guest deadline for ONE suite case (js-suite). */
  caseMs: number;
  memBytes: number;
  stackBytes: number;
  outBytes: number;
}

export type GuestOutcome<T> =
  | { ok: true; value: T }
  // timeout: killed on the wall clock. unavailable: assets missing, nothing was started.
  // start: the child could not be spawned. crash: it ran and produced no usable result.
  | { ok: false; kind: 'timeout' | 'unavailable' | 'start' | 'crash'; message: string };

type Prepared =
  | { ok: true; readDirs: string[]; assets: object; guest: object }
  | { ok: false; reason: string };

/** The files this mode's child may read, and the guest-side sources/env it is handed as data. */
function prepare(mode: GuestMode): Prepared {
  if (mode === 'py-program') {
    const a = pyAssets();
    if (!a.ok) return a;
    return { ok: true, readDirs: a.readDirs, assets: { shim: a.shim, wasm: a.wasm, zip: a.zip }, guest: { env: PY_GUEST_ENV } };
  }
  const a = jsAssets();
  if (!a.ok) return a;
  return {
    ok: true, readDirs: a.readDirs, assets: { core: a.core, variant: a.variant },
    guest: { polyfills: GUEST_POLYFILLS, harness: GUEST_HARNESS, nodePrelude: NODE_PRELUDE },
  };
}

/**
 * Run one job in a fresh child and return its result. `killAfterMs` is the parent's SIGKILL
 * deadline — the only CPU limit that works against a guest stuck inside a single wasm call.
 */
export function runGuest<T>(
  mode: GuestMode, job: unknown, limits: GuestLimits, killAfterMs: number,
): Promise<GuestOutcome<T>> {
  const prepared = prepare(mode);
  if (!prepared.ok) return Promise.resolve({ ok: false, kind: 'unavailable', message: prepared.reason });
  const request = { mode, job, limits, assets: prepared.assets, guest: prepared.guest };

  // Output is at most outBytes of program text plus JSON escaping; past 4x it is a flood.
  const stdoutCap = limits.outBytes * 4 + 1_048_576;

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      '--permission',
      ...prepared.readDirs.map((d) => `--allow-fs-read=${d}`),
      '--input-type=module', '-e', HOST_SOURCE,
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: guestHostEnv(),
      // The asset dir is readable by construction; the default (our cwd) is not.
      cwd: prepared.readDirs[0],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (o: GuestOutcome<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      resolve(o);
    };
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, kind: 'timeout', message: `the sandbox ran for more than ${Math.round(killAfterMs / 1000)}s and was killed` });
    }, killAfterMs);

    // A decoder, not per-chunk Buffer->string: a multi-byte character split across two chunks
    // would otherwise turn into two U+FFFD in the result line.
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      stdout += d;
      if (stdout.length > stdoutCap) {
        child.kill('SIGKILL');
        finish({ ok: false, kind: 'crash', message: 'the sandbox produced more output than its cap and was killed' });
      }
    });
    child.stderr.on('data', (d) => { if (stderr.length < 4096) stderr += d; });
    child.on('error', (e) => finish({ ok: false, kind: 'start', message: `the sandbox failed to start: ${e.message}` }));
    child.on('close', () => {
      const line = stdout.split('\n').reverse().find((l) => l.startsWith(RESULT_MARK));
      if (line) {
        try {
          const parsed = JSON.parse(line.slice(RESULT_MARK.length)) as { ok: boolean; value?: T; error?: string };
          if (parsed.ok) return finish({ ok: true, value: parsed.value as T });
          console.error(`[sandbox] host reported an error: ${parsed.error}`);
          return finish({ ok: false, kind: 'crash', message: 'the sandbox failed while running the program' });
        } catch (e) {
          console.error(`[sandbox] unreadable result line: ${(e as Error).message}`);
        }
      }
      // The child died with no result (an engine fault, a permission denial, an OOM kill). The
      // learner gets the generic line; the cause belongs in the server log.
      console.error(`[sandbox] ${mode} child exited without a result. stderr: ${stderr.trim().slice(0, 1500) || '(empty)'}`);
      finish({ ok: false, kind: 'crash', message: 'the sandbox crashed before producing a result' });
    });

    // A child that dies before reading its stdin makes this write emit EPIPE on the pipe. An
    // unhandled stream 'error' throws — and would take down the very process this child exists
    // to shield. 'close' above already turns an abnormal exit into a typed outcome.
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify(request));
    child.stdin.end();
  });
}
