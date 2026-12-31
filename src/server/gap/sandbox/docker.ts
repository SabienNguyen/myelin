// Tier 2: hardened Docker, for the runtimes WebAssembly cannot host (bash, ruby, c, rust, sqlite,
// typescript, cuda, and the go/java that always lived here).
//
// Every flag below closes a specific hole in `docker run`'s permissive defaults:
//   --network none                      no sockets: nothing to exfiltrate to, nothing to scan
//   --read-only + --tmpfs /tmp          the image cannot be modified; scratch space is RAM, capped
//   --cap-drop ALL                      no capabilities (no raw sockets, chown, mount...)
//   --security-opt no-new-privileges    setuid binaries in the image cannot regain any
//   --memory (= --memory-swap)          a runaway allocation hits the cgroup, not the host; the swap
//                                       equal to memory stops it paging out past the cap
//   --pids-limit                        a fork bomb stops at the limit
//   --user                              never root inside the container
//   -v dir:/work:ro                     the program is read-only; only compile mounts it writable
// The host's environment is never forwarded (docker passes only explicit -e flags), and the docker
// CLI itself runs with an allow-listed env so it never holds API keys either.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dockerCliEnv } from './env.js';
import type { ProgramRun, SandboxRuntime, SandboxStatus } from './types.js';

export const MAX_OUTPUT_BYTES = 256 * 1024;
const RUN_LIMITS = { memory: '512m', cpus: '1', pids: '128' };
// rustc and cc legitimately need more headroom than the program they build.
const COMPILE_LIMITS = { memory: '1g', cpus: '2', pids: '256' };

export interface DockerOpts {
  /** uid:gid inside the container. Pure input so the argv is testable on any OS. */
  user?: string;
  /** --name, so a timeout can `docker kill` the container (killing the CLI leaves it running). */
  name?: string;
}

/** The identity to run as: the host user on POSIX (a bind-mounted 0700 temp dir is unreadable to
 *  anyone else), `nobody` where Docker Desktop's file sharing ignores host ownership anyway. */
export function containerUser(): string {
  return typeof process.getuid === 'function' && typeof process.getgid === 'function'
    ? `${process.getuid()}:${process.getgid()}`
    : '65534:65534';
}

export const containerName = (): string => `myelin-${randomBytes(6).toString('hex')}`;

function hardened(limits: typeof RUN_LIMITS, mount: string, rt: SandboxRuntime, opts: DockerOpts): string[] {
  return [
    'run', '--rm', '-i',
    '--network', 'none',
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--memory', limits.memory,
    '--memory-swap', limits.memory,
    '--cpus', limits.cpus,
    '--pids-limit', limits.pids,
    '--user', opts.user ?? '65534:65534',
    // exec: `go run` and friends execute what they build under /tmp; docker's default tmpfs is noexec.
    '--tmpfs', '/tmp:rw,exec,nosuid,size=256m',
    '-e', 'HOME=/tmp',
    ...(opts.name ? ['--name', opts.name] : []),
    ...(rt.gpus ? ['--gpus', 'all'] : []),
    '-v', mount,
    '-w', '/work',
  ];
}

/** The argv for one case run — pure, so the sandboxing flags are pinned by a unit test rather
 *  than trusted. `--entrypoint` is always set so an image's own ENTRYPOINT cannot change what runs. */
export function dockerArgs(rt: SandboxRuntime, dir: string, args: string[], opts: DockerOpts = {}): string[] {
  const cmd = rt.compileArgv ? ['/work/prog'] : rt.containerCmd!;
  return [
    ...hardened(RUN_LIMITS, `${dir}:/work:ro`, rt, opts),
    '--entrypoint', cmd[0],
    rt.image!,
    ...cmd.slice(1),
    // stdinProgram runtimes (sqlite) read the program from stdin; a path would be parsed as SQL.
    ...(rt.compileArgv || rt.stdinProgram ? [] : [`/work/${rt.file}`]),
    ...args,
  ];
}

/** The compile step: same container hardening, but /work is writable so the binary can land
 *  there. The compiler runs inside the sandbox too — `#include "/path/to/secret"` makes gcc echo
 *  the file in its error output when it runs on the host. */
export function dockerCompileArgs(rt: SandboxRuntime, dir: string, opts: DockerOpts = {}): string[] {
  const argv = rt.compileArgv!.map((a) => (a === '$SRC' ? `/work/${rt.file}` : a === '$OUT' ? '/work/prog' : a));
  return [
    ...hardened(COMPILE_LIMITS, `${dir}:/work`, rt, opts),
    '--entrypoint', argv[0],
    rt.image!,
    ...argv.slice(1),
  ];
}

function probeOk(args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = spawn('docker', args, { stdio: 'ignore', env: dockerCliEnv(), windowsHide: true });
    probe.on('error', () => resolve(false));
    probe.on('close', (code) => resolve(code === 0));
  });
}

/**
 * Is this runtime's container usable right now? The reason carries the fix, because "go is not
 * available" has three different remedies (install Docker / start the daemon / pull the image).
 * `cacheable` is false for the two states a user fixes mid-session.
 */
export async function dockerStatus(rt: SandboxRuntime): Promise<SandboxStatus & { cacheable: boolean }> {
  const base = { tier: 'docker' as const, backend: 'docker' };
  const why = `${rt.id} runs only inside a Docker container (nothing untrusted runs directly on this machine)`;
  if (!(await probeOk(['--version']))) {
    return { ...base, available: false, cacheable: true, reason: `${why}, and Docker is not installed` };
  }
  if (!(await probeOk(['info']))) {
    return { ...base, available: false, cacheable: false, reason: `${why}, and the Docker daemon is not running — start Docker and try again` };
  }
  if (!(await probeOk(['image', 'inspect', rt.image!]))) {
    return { ...base, available: false, cacheable: false, reason: `the ${rt.image} image is not present — run: docker pull ${rt.image}` };
  }
  return { ...base, available: true, cacheable: true };
}

function killContainer(name: string): void {
  const k = spawn('docker', ['kill', name], { stdio: 'ignore', env: dockerCliEnv(), windowsHide: true });
  k.on('error', (e) => console.error(`[sandbox] could not docker kill ${name}: ${e.message}`));
}

/**
 * Run one `docker` invocation with stdin, a wall clock and an output cap. On timeout the
 * CONTAINER is killed by name: SIGKILL on the docker CLI alone would leave the program running
 * (and burning CPU) inside the daemon, `--rm` notwithstanding.
 */
export function runDocker(argv: string[], stdin: string, wallMs: number, name?: string): Promise<ProgramRun> {
  return new Promise((resolve) => {
    const child = spawn('docker', argv, { stdio: ['pipe', 'pipe', 'pipe'], env: dockerCliEnv(), windowsHide: true });
    let stdout = '';
    let killed = false;
    let settled = false;
    const stop = () => {
      killed = true;
      child.kill('SIGKILL');
      if (name) killContainer(name);
    };
    const finish = (r: ProgramRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      resolve(r);
    };
    const killer = setTimeout(stop, wallMs);
    child.stdout.setEncoding('utf8'); // a decoder: chunk boundaries must not split a multi-byte character
    child.stdout.on('data', (d: string) => {
      stdout += d;
      // Output cap: a program printing in a loop must not buffer the server into the ground.
      if (stdout.length > MAX_OUTPUT_BYTES) stop();
    });
    child.stderr.resume(); // drained so a chatty program can't deadlock the pipe
    child.on('error', (e) => finish({ stdout: '', exitCode: null, killed: false, spawnError: e.message }));
    child.on('close', (code) => finish({ stdout, exitCode: code, killed }));
    child.stdin.on('error', () => { /* program exited without reading stdin — fine */ });
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

/** Compile once. Returns null on success, else the compiler's complaint (stderr, or the reason it
 *  could not run) — which the caller puts in syntaxError, the slot every other family uses. */
export function compileDocker(rt: SandboxRuntime, dir: string, wallMs: number): Promise<string | null> {
  const name = containerName();
  const argv = dockerCompileArgs(rt, dir, { user: containerUser(), name });
  return new Promise((resolve) => {
    const child = spawn('docker', argv, { stdio: ['ignore', 'ignore', 'pipe'], env: dockerCliEnv(), windowsHide: true });
    let stderr = '';
    let settled = false;
    const finish = (v: string | null) => { if (!settled) { settled = true; clearTimeout(killer); resolve(v); } };
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      killContainer(name);
      finish(`the compile step ran past ${Math.round(wallMs / 1000)}s and was stopped`);
    }, wallMs);
    child.stderr.on('data', (d) => { if (stderr.length < 64 * 1024) stderr += d; });
    child.on('error', (e) => finish(`could not start docker: ${e.message}`));
    child.on('close', (code) => finish(code === 0 ? null : (stderr.trim().slice(0, 1500) || `compiler exited with code ${code}`)));
  });
}
