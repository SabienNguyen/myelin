// The sandbox's pure pieces: argv builders, env scrubbing, the wasm memory patch, and the routing
// table. No network and (except two tiny real-process checks) no docker, so it runs everywhere.
// These are the parts a refactor could weaken without any behavioural test noticing — a dropped
// `--cap-drop`, an env allow-list that quietly grew, a cap that stopped capping.

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { availableRuntimes, dockerArgs, runProgram, runtimeFor, runtimeStatus, runtimeStatuses } from '../src/server/gap/exec.js';
import { unpacked } from '../src/server/gap/sandbox/assets.js';
import { dockerCompileArgs, containerUser } from '../src/server/gap/sandbox/docker.js';
import { BASE_ALLOW, DOCKER_CLI_ALLOW, dockerCliEnv, guestHostEnv, scrubbedEnv } from '../src/server/gap/sandbox/env.js';
import { capMemory } from '../src/server/gap/sandbox/pythonWasi.js';
import { HOST_SOURCE } from '../src/server/gap/sandbox/wasmHost.js';

/** Index of a flag's value, so assertions read "the value after --memory", not list positions. */
const after = (argv: string[], flag: string): string | undefined => argv[argv.indexOf(flag) + 1];

describe('docker argv', () => {
  const go = runtimeFor('go')!;

  it('pins every hardening flag: no network, read-only root, no caps, no new privileges, caps on memory and pids, ro mount', () => {
    const argv = dockerArgs(go, '/tmp/xyz', ['a', 'b']);
    expect(after(argv, '--network')).toBe('none');
    expect(argv).toContain('--read-only');
    expect(after(argv, '--cap-drop')).toBe('ALL');
    expect(after(argv, '--security-opt')).toBe('no-new-privileges');
    expect(after(argv, '--memory')).toBe('512m');
    expect(after(argv, '--memory-swap')).toBe('512m'); // swap == memory: no paging past the cap
    expect(after(argv, '--pids-limit')).toBe('128');
    expect(after(argv, '--cpus')).toBe('1');
    expect(argv).toContain('/tmp/xyz:/work:ro');
    expect(after(argv, '-w')).toBe('/work');
    // The image's own ENTRYPOINT must not decide what runs; the program path and args come last.
    expect(after(argv, '--entrypoint')).toBe('go');
    expect(argv.slice(argv.indexOf('golang:1.24-alpine'))).toEqual(['golang:1.24-alpine', 'run', '/work/main.go', 'a', 'b']);
  });

  it('never runs as root and never forwards the host environment', () => {
    const argv = dockerArgs(go, '/tmp/xyz', [], { user: '1000:1000', name: 'myelin-test' });
    expect(after(argv, '--user')).toBe('1000:1000');
    expect(after(argv, '--name')).toBe('myelin-test');
    expect(containerUser()).toMatch(/^\d+:\d+$/);
    expect(containerUser().startsWith('0:')).toBe(false);
    // The only -e is HOME; everything else the container sees is the image's own.
    const envFlags = argv.flatMap((a, i) => (a === '-e' ? [argv[i + 1]] : []));
    expect(envFlags).toEqual(['HOME=/tmp']);
    expect(argv).not.toContain('--privileged');
    expect(argv).not.toContain('--network=host');
  });

  it('a stdin-program runtime (sqlite) gets no program path — it would be parsed as SQL', () => {
    const argv = dockerArgs(runtimeFor('sqlite')!, '/tmp/xyz', []);
    expect(argv.slice(argv.indexOf('--entrypoint'))).toEqual([
      '--entrypoint', 'sqlite3', 'keinos/sqlite3:3.47.2', '-batch', ':memory:',
    ]);
  });

  it('compiled runtimes compile in the same hardened container, with /work writable only for that step', () => {
    const c = runtimeFor('c')!;
    const compile = dockerCompileArgs(c, '/tmp/xyz');
    expect(compile).toContain('/tmp/xyz:/work'); // writable: the binary lands here
    expect(compile).not.toContain('/tmp/xyz:/work:ro');
    expect(after(compile, '--network')).toBe('none');
    expect(compile).toContain('--read-only');
    expect(after(compile, '--cap-drop')).toBe('ALL');
    expect(compile.slice(compile.indexOf('--entrypoint'))).toEqual(['--entrypoint', 'cc', 'gcc:14', '/work/main.c', '-O2', '-o', '/work/prog']);
    // …and the per-case run executes the binary from the READ-ONLY mount.
    const run = dockerArgs(c, '/tmp/xyz', ['x']);
    expect(run).toContain('/tmp/xyz:/work:ro');
    expect(run.slice(run.indexOf('--entrypoint'))).toEqual(['--entrypoint', '/work/prog', 'gcc:14', 'x']);
  });

  it('cuda passes the GPUs through; nothing else does', () => {
    expect(dockerArgs(runtimeFor('cuda')!, '/t', [])).toContain('--gpus');
    expect(dockerArgs(runtimeFor('c')!, '/t', [])).not.toContain('--gpus');
  });
});

describe('scrubbedEnv', () => {
  const dirty = {
    ANTHROPIC_API_KEY: 'sk-live', OPENAI_COMPAT_API_KEY: 'k', MYELIN_CANARY_KEY: 'CANARY', GITHUB_TOKEN: 't',
    PATH: '/usr/bin', HOME: '/home/x', SystemRoot: 'C:\\Windows', DOCKER_HOST: 'tcp://d:2375',
  };

  it('drops everything not allow-listed — a new secret-bearing variable fails closed', () => {
    const env = scrubbedEnv({}, BASE_ALLOW, dirty);
    expect(env).toEqual({ SystemRoot: 'C:\\Windows' });
  });

  it('matches names case-insensitively (Windows spells it Path) and keeps the original spelling', () => {
    expect(scrubbedEnv({}, ['PATH'], { Path: 'C:\\bin', Home: 'x' })).toEqual({ Path: 'C:\\bin' });
  });

  it('extra entries are explicit opt-ins and win over the source', () => {
    expect(scrubbedEnv({ ELECTRON_RUN_AS_NODE: '1', SystemRoot: 'mine' }, BASE_ALLOW, dirty))
      .toEqual({ SystemRoot: 'mine', ELECTRON_RUN_AS_NODE: '1' });
  });

  it('the docker CLI env carries PATH/HOME/DOCKER_* but never an API key', () => {
    const env = scrubbedEnv({}, DOCKER_CLI_ALLOW, dirty);
    expect(Object.keys(env).sort()).toEqual(['DOCKER_HOST', 'HOME', 'PATH', 'SystemRoot']);
  });

  it('a real child started with the guest-host env cannot see the parent\'s secrets', () => {
    process.env.MYELIN_CANARY_KEY = 'CANARY_SECRET_12345';
    process.env.ANTHROPIC_API_KEY = 'sk-fake-for-test';
    try {
      const out = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], {
        env: { ...guestHostEnv(), ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8',
      });
      const keys: string[] = JSON.parse(out.stdout);
      expect(keys).toContain('ELECTRON_RUN_AS_NODE');
      expect(keys.filter((k) => /KEY|TOKEN|SECRET|CANARY/i.test(k))).toEqual([]);
      expect(Object.keys(dockerCliEnv()).some((k) => /KEY|TOKEN|SECRET|CANARY/i.test(k))).toBe(false);
    } finally {
      delete process.env.MYELIN_CANARY_KEY;
      delete process.env.ANTHROPIC_API_KEY;
    }
  });
});

describe('capMemory', () => {
  // A hand-assembled module: one memory (min 10 pages, NO maximum) exported as "mem".
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const exportMem = [0x07, 0x07, 0x01, 0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00];
  const unbounded = Uint8Array.from([...header, 0x05, 0x03, 0x01, 0x00, 0x0a, ...exportMem]);

  it('adds a maximum, and the engine then refuses to grow past it', () => {
    const memory = (bytes: Uint8Array<ArrayBuffer>) =>
      (new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.mem as WebAssembly.Memory);
    // Control: the unpatched module grows freely — which is exactly the hole being closed.
    expect(() => memory(unbounded).grow(100)).not.toThrow();
    const capped = memory(capMemory(unbounded, 20));
    expect(() => capped.grow(10)).not.toThrow(); // 10 -> 20, right at the cap
    expect(() => capped.grow(1)).toThrow(RangeError);
  });

  it('refuses a module whose memory is already bounded, or that is not wasm — a changed release needs a human', () => {
    const bounded = Uint8Array.from([...header, 0x05, 0x04, 0x01, 0x01, 0x0a, 0x14, ...exportMem]);
    expect(() => capMemory(bounded, 4096)).toThrow(/already has a maximum/);
    expect(() => capMemory(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), 4096)).toThrow(/not a wasm module/);
    expect(() => capMemory(Uint8Array.from(header), 4096)).toThrow(/no memory section/);
  });

  it('refuses a cap below what the module already needs', () => {
    expect(() => capMemory(unbounded, 5)).toThrow(/more than the cap/);
  });
});

describe('routing and the host child', () => {
  it('every runtime names its boundary; none can run unsandboxed', () => {
    expect(runtimeFor('node')?.sandbox).toBe('wasm-js');
    expect(runtimeFor('python3')?.sandbox).toBe('wasm-py');
    for (const id of ['typescript', 'bash', 'ruby', 'sqlite', 'c', 'rust', 'cuda', 'go', 'java']) {
      const rt = runtimeFor(id)!;
      expect(rt.sandbox, id).toBe('docker');
      expect(rt.image, id).toBeTruthy(); // a container runtime with no image could never be probed
    }
  });

  it('statuses carry the boundary behind each runtime, so the UI can say why', async () => {
    const statuses = await runtimeStatuses();
    for (const s of statuses) {
      expect(s.sandbox, s.id).toBeDefined();
      expect(s.sandbox!.available, s.id).toBe(s.available);
      if (!s.available) expect(s.reason, s.id).toBeTruthy();
    }
    const node = statuses.find((s) => s.id === 'node')!;
    expect(node.sandbox).toMatchObject({ available: true, tier: 'wasm', backend: 'quickjs-wasm' });
    const py = statuses.find((s) => s.id === 'python3')!;
    expect(py.sandbox).toMatchObject({ available: true, tier: 'wasm', backend: 'cpython-wasi' });
  }, 30_000);

  it('node and python3 are always on the list — no Docker needed', async () => {
    const list = await availableRuntimes();
    expect(list).toContain('node');
    expect(list).toContain('python3');
  }, 30_000);

  it('the host child\'s source fits a Windows command line (32,767 chars, before argv escaping)', () => {
    expect(HOST_SOURCE.length).toBeLessThan(20_000);
  });
});

describe('missing or relocated assets', () => {
  it('python3 without its interpreter bundle is unavailable WITH the fix, runs nothing, and recovers once bundled', async () => {
    const prev = process.env.MYELIN_PYTHON_WASI_DIR;
    process.env.MYELIN_PYTHON_WASI_DIR = mkdtempSync(join(tmpdir(), 'lwh-nopy-'));
    try {
      const s = await runtimeStatus('python3');
      expect(s.available).toBe(false);
      expect(s.reason).toContain('npm run bundle:python-wasi');
      expect(s.sandbox).toMatchObject({ available: false, tier: 'wasm', backend: 'cpython-wasi' });
      const out = await runProgram('python3', 'print(1)', [{ name: 'x', expect: '1' }]);
      expect(out.syntaxError).toContain('npm run bundle:python-wasi');
      expect(out.results).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.MYELIN_PYTHON_WASI_DIR; else process.env.MYELIN_PYTHON_WASI_DIR = prev;
    }
    // Not cached: the user runs the bundle script mid-session and the very next call sees it.
    expect((await runtimeStatus('python3')).available).toBe(true);
  });

  it('a packaged app\'s asar paths are redirected to app.asar.unpacked only when the unpacked twin exists', () => {
    const base = mkdtempSync(join(tmpdir(), 'lwh-asar-'));
    mkdirSync(join(base, 'app.asar.unpacked', 'vendor', 'python-wasi'), { recursive: true });
    const inAsar = join(base, 'app.asar', 'vendor', 'python-wasi');
    expect(unpacked(inAsar)).toBe(join(base, 'app.asar.unpacked', 'vendor', 'python-wasi'));
    // Not unpacked (or not in an asar at all): the path is returned untouched, so a missing asset
    // fails loudly on first read instead of resolving to something else.
    expect(unpacked(join(base, 'app.asar', 'dist-server'))).toBe(join(base, 'app.asar', 'dist-server'));
    expect(unpacked(join(base, 'plain', 'vendor'))).toBe(join(base, 'plain', 'vendor'));
  });
});
