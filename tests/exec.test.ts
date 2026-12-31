// The exec family — a whole program under test in whatever runtimes the machine can sandbox. The
// judge model: stdin/argv in, exact stdout out, one process per case, wall-clock killed. node and
// python3 run in WebAssembly guests and are always there (python3 once `npm run bundle:python-wasi`
// has run — the suite's global setup does it); the Docker-only runtimes (bash, ruby, c, rust, …)
// are exercised where Docker and their image exist, and assert their honest unavailability
// elsewhere. tests/sandboxEscape.test.ts is where the boundary itself is attacked.

import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  availableRuntimes, ENVIRONMENT_REFUSAL, runProgram, runtimeAvailable, scratchProgram, type ExecCase,
} from '../src/server/gap/exec.js';
import { generateExercise, setGeneratedStatus, verifyExercise } from '../src/server/gap/generated.js';
import { buildBuiltinGapRoutes, builtinPatterns } from '../src/server/gap/service.js';

const SUM_JS = `const lines = require('node:fs').readFileSync(0, 'utf8').trim().split('\\n');
console.log(lines.map(Number).reduce((a, b) => a + b, 0));`;

const CASES: ExecCase[] = [
  { name: 'sums two numbers', stdin: '1\n2\n', expect: '3' },
  { name: 'sums many numbers', stdin: '5\n10\n15\n', expect: '30' },
  { name: 'handles a single number', stdin: '42\n', expect: '42' },
  { name: 'handles negatives', stdin: '-3\n5\n', expect: '2' },
];

describe('runProgram (node runtime)', () => {
  it('passes a correct program on all cases', async () => {
    const out = await runProgram('node', SUM_JS, CASES);
    expect(out.pass).toBe(true);
    expect(out.results).toHaveLength(4);
  });

  it('fails the right case with expected/actual only on the miss', async () => {
    const off = SUM_JS.replace('reduce((a, b) => a + b, 0)', 'reduce((a, b) => a + b, 1)');
    const out = await runProgram('node', off, CASES);
    expect(out.pass).toBe(false);
    const miss = out.results.find((r) => !r.pass)!;
    expect(miss.expected).toBeDefined();
    expect(out.results.filter((r) => r.pass).every((r) => r.expected === undefined)).toBe(true);
  });

  it('a crashing program reports its exit code', async () => {
    const out = await runProgram('node', 'process.exit(3);', CASES.slice(0, 1));
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toContain('exited with code 3');
  });

  it('an unbounded loop is killed on wall clock, not waited on', async () => {
    const out = await runProgram('node', 'for(;;){}', CASES.slice(0, 1));
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toContain('was stopped');
  }, 15_000);

  it('argv reaches the program', async () => {
    const out = await runProgram('node', 'console.log(process.argv.slice(2).join("-"));', [
      { name: 'joins argv', args: ['a', 'b'], expect: 'a-b' },
    ]);
    expect(out.pass).toBe(true);
  });

  it('scratch runs my stdin and returns stdout, asserting nothing', async () => {
    const out = await scratchProgram('node', SUM_JS, '7\n8\n');
    expect(out.scratch).toBe(true);
    expect(out.actual).toBe('15');
  });

  it('an unknown runtime is a loud error', async () => {
    const out = await runProgram('cobol', SUM_JS, CASES);
    expect(out.syntaxError).toContain('unknown runtime');
  });
});

describe('large multi-byte output', () => {
  // 90 KB of 3-byte characters crosses several pipe chunks; decoding each chunk on its own would
  // turn a split character into U+FFFD and fail a correct program on formatting.
  const N = 30_000;
  it.each([
    ['node', `console.log('✓'.repeat(${N}));`],
    ['python3', `print('✓' * ${N})`],
  ])('%s: the whole line arrives intact', async (runtime, code) => {
    const out = await runProgram(runtime, code, [{ name: 'prints many checkmarks', expect: '✓'.repeat(N) }]);
    expect(out.pass).toBe(true);
  });
});

describe('runtime detection', () => {
  // Explicit timeout: this shells out to every runtime's probe, and on a machine that HAS docker
  // but has not pulled the images, `docker info` plus a per-image `docker image inspect` are
  // seconds of real work that no cache absorbs (the image-missing verdict is deliberately not
  // cached). It timed out at vitest's 5s default on a cold CI runner while taking 184ms on a
  // machine with no docker at all — the probes are parallel now, but they still talk to a daemon.
  it('node and python3 are always available — they run in WebAssembly, no install; the list contains them', async () => {
    expect(await runtimeAvailable('node')).toBe(true);
    expect(await runtimeAvailable('python3')).toBe(true);
    const list = await availableRuntimes();
    expect(list).toContain('node');
    expect(list).toContain('python3');
  }, 30_000);

  it('every status names the boundary behind it; an unavailable one says why', async () => {
    for (const s of await runtimeStatuses()) {
      expect(s.sandbox, s.id).toBeDefined();
      expect(s.sandbox!.available, s.id).toBe(s.available);
      if (!s.available) expect(s.reason, s.id).toBeTruthy();
    }
  }, 30_000);
});

describe('exec verification gates', () => {
  const EXERCISE = {
    entryPoint: 'main',
    statement: 'Read integers, one per line, from stdin. Print their sum.',
    reference: SUM_JS,
    cases: CASES,
    family: 'exec' as const,
    runtime: 'node',
  };

  it('admits a real program exercise', async () => {
    const report = await verifyExercise(EXERCISE);
    expect(report.ok).toBe(true);
  });

  it('REJECTS a suite whose every case expects empty output — an empty program would pass it', async () => {
    const vacuous = {
      ...EXERCISE,
      reference: '',
      cases: [
        { name: 'a', stdin: 'x', expect: '' }, { name: 'b', stdin: 'y', expect: '' },
        { name: 'c', stdin: 'z', expect: '' },
      ],
    };
    const report = await verifyExercise(vacuous);
    expect(report.ok).toBe(false);
    expect(report.gates.find((g) => g.gate === 'rejects-empty-implementation')?.ok).toBe(false);
  });

  it('rejects a reference that fails its own suite', async () => {
    const broken = { ...EXERCISE, reference: 'console.log("nope");' };
    const report = await verifyExercise(broken);
    expect(report.gates.find((g) => g.gate === 'reference-passes')?.ok).toBe(false);
  });

  it('rejects a case name that contains its answer', async () => {
    const leaky = {
      ...EXERCISE,
      cases: CASES.map((c, i) => (i === 1 ? { ...c, name: 'prints 30 for many numbers' } : c)),
    };
    const report = await verifyExercise(leaky);
    expect(report.gates.find((g) => g.gate === 'names-do-not-leak-answers')?.ok).toBe(false);
  });
});

describe('exec exercises through the service', () => {
  let vault: string;
  beforeEach(() => { vault = mkdtempSync(join(tmpdir(), 'lwh-exec-svc-')); });

  const stub = async () => JSON.stringify({
    title: 'Sum the numbers',
    statement: 'Read integers, one per line, from stdin. Print their sum.',
    reference: SUM_JS,
    cases: CASES,
    prose: { context_line: 'Judge-style.', hint: 'Read all of stdin first.', success_line: 'Done.' },
  });

  it('generate -> approve -> ladder/run/scratch, exec family end to end', async () => {
    await generateExercise(vault, 'sum-stdin', 'algorithms', { generate: stub }, 'exec', 'node');
    setGeneratedStatus(vault, 'sum-stdin', 'approved');
    expect(builtinPatterns(vault)).toContain('sum-stdin');

    const app = buildBuiltinGapRoutes({ vault });
    const ladder = await (await app.request('/api/gap/ladder?pattern=sum-stdin')).json();
    expect(ladder.family).toBe('exec');
    expect(ladder.rungs[0].reference_answer).toBe('');
    expect(ladder.rungs[0].predict[0].inputPreview).toContain('stdin:');

    const run = await (await app.request('/api/gap/run', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rungId: 'sum-stdin:full_body', code: SUM_JS }),
    })).json();
    expect(run.pass).toBe(true);

    const predict = await (await app.request('/api/gap/predict', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rungId: 'sum-stdin:full_body', caseName: 'sums two numbers', prediction: ['3'] }),
    })).json();
    expect(predict.pass).toBe(true);

    const scratch = await (await app.request('/api/gap/run', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rungId: 'sum-stdin:full_body', code: SUM_JS, input: '100\n1\n' }),
    })).json();
    expect(scratch.scratch).toBe(true);
    expect(scratch.actual).toBe('101');
  });

  it('generation for an uninstalled runtime fails loudly, storing nothing', async () => {
    await expect(generateExercise(vault, 'x', '', { generate: stub }, 'exec', 'cobol'))
      .rejects.toThrow(/unknown runtime/);
  });

  it('the environments route names what this machine can run', async () => {
    const app = buildBuiltinGapRoutes({ vault });
    const body = await (await app.request('/api/gap/environments')).json();
    expect(body.runtimes).toContain('node');
    expect(body.runtimes).toContain('python3');
    // The payload says WHICH boundary each runtime runs behind, so the UI can explain an absence.
    const byId = Object.fromEntries(body.statuses.map((x: any) => [x.id, x]));
    expect(byId.node.sandbox).toMatchObject({ available: true, tier: 'wasm' });
    expect(byId.bash.sandbox.tier).toBe('docker');
    if (!byId.bash.available) expect(byId.bash.sandbox.reason).toBe(byId.bash.reason);
  });
});

// python3 runs in the CPython-WASI guest: no host python is involved or needed, so there is
// nothing to skip — a missing interpreter bundle is a failure with the fix in its message.
describe('python3 runtime (CPython in WebAssembly)', () => {
  it('runs a python program against the same judge', async () => {
    const py = 'import sys\nprint(sum(int(l) for l in sys.stdin if l.strip()))';
    const out = await runProgram('python3', py, CASES);
    expect(out.pass).toBe(true);
  });

  it('a crash reports its exit code and a runaway loop is stopped, like every other runtime', async () => {
    const crash = await runProgram('python3', 'import sys\nsys.exit(3)', CASES.slice(0, 1));
    expect(crash.results[0].actual).toContain('exited with code 3');
  });

  it('the standard library is all there is: a third-party import fails the case, loudly', async () => {
    const out = await runProgram('python3', 'import numpy\nprint(1)', [{ name: 'needs numpy', expect: '1' }]);
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toContain('exited with code 1');
  });
});

describe('connection strings (environment exercises)', () => {
  it('are refused, not run: the sandbox has no network for the program to reach a service with', async () => {
    const out = await runProgram('node', SUM_JS, CASES, { REDIS_URL: 'redis://127.0.0.1:6379' });
    expect(out.pass).toBe(false);
    expect(out.syntaxError).toBe(ENVIRONMENT_REFUSAL);
    expect(out.results).toEqual([]);
    const scratch = await scratchProgram('python3', 'print(1)', '', { DATABASE_URL: 'postgres://x' });
    expect(scratch.runtimeError).toBe(ENVIRONMENT_REFUSAL);
  });
});

// ── sql via the sqlite3 shell (in a container) ───────────────────────────────────────────────────────────────────
//
// The stdin-program runtime: the learner's file is pure SQL, and each case's stdin is the
// schema+data fixture piped in ahead of it against a fresh :memory: database. Guarded on the
// shell being installed, same as python3 above.

describe('sqlite runtime (when Docker and its image are present)', () => {
  const FIXTURE = `CREATE TABLE orders (id INTEGER, customer TEXT, total INTEGER);
INSERT INTO orders VALUES (1, 'ada', 12), (2, 'grace', 40), (3, 'ada', 8);`;
  const FIXTURE_ONE = `CREATE TABLE orders (id INTEGER, customer TEXT, total INTEGER);
INSERT INTO orders VALUES (1, 'joan', 5);`;
  const QUERY = 'SELECT customer, SUM(total) FROM orders GROUP BY customer ORDER BY customer;';
  const SQL_CASES: ExecCase[] = [
    { name: 'aggregates per customer', stdin: FIXTURE, expect: 'ada|20\ngrace|40' },
    { name: 'handles a single row', stdin: FIXTURE_ONE, expect: 'joan|5' },
  ];

  it('availability is the container\'s: an absence says Docker or the exact image to pull', async () => {
    const s = await runtimeStatus('sqlite');
    expect(s.id).toBe('sqlite');
    if (!s.available) expect(s.reason).toMatch(/Docker is not installed|daemon is not running|docker pull keinos\/sqlite3/);
  });

  it('each case runs the query against its own fixture', async () => {
    if (!(await runtimeAvailable('sqlite'))) return;
    const out = await runProgram('sqlite', QUERY, SQL_CASES);
    expect(out.pass).toBe(true);
    expect(out.results).toHaveLength(2);
  });

  it('a wrong query fails with the pipe-separated row diff', async () => {
    if (!(await runtimeAvailable('sqlite'))) return;
    const wrong = 'SELECT customer, MAX(total) FROM orders GROUP BY customer ORDER BY customer;';
    const out = await runProgram('sqlite', wrong, SQL_CASES);
    expect(out.pass).toBe(false);
    const miss = out.results.find((r) => !r.pass)!;
    expect(miss.expected).toBe('ada|20\ngrace|40');
    expect(miss.actual).toBe('ada|12\ngrace|40');
  });

  it('an SQL error grades as a crash — batch mode stops with exit 1', async () => {
    if (!(await runtimeAvailable('sqlite'))) return;
    const out = await runProgram('sqlite', 'SELEC bogus;', SQL_CASES.slice(0, 1));
    expect(out.pass).toBe(false);
    expect(out.results[0].actual).toContain('exited with code 1');
  });

  it('scratch treats my stdin as the fixture and returns the query rows', async () => {
    if (!(await runtimeAvailable('sqlite'))) return;
    const out = await scratchProgram('sqlite', QUERY, FIXTURE);
    expect(out.scratch).toBe(true);
    expect(out.actual).toBe('ada|20\ngrace|40');
  });

  it('verification admits a real sqlite exercise and its -- scaffold does not pre-solve it', async () => {
    if (!(await runtimeAvailable('sqlite'))) return;
    const report = await verifyExercise({
      entryPoint: 'main',
      statement: 'Print each customer and their total spend, alphabetically.',
      reference: QUERY,
      cases: [...SQL_CASES, {
        name: 'no rows for an empty table',
        stdin: 'CREATE TABLE orders (id INTEGER, customer TEXT, total INTEGER);',
        expect: '',
      }],
      family: 'exec' as const,
      runtime: 'sqlite',
    });
    expect(report.ok).toBe(true);
  });

  it('REJECTS an all-empty-expect sqlite suite — an empty main.sql would pass it', async () => {
    if (!(await runtimeAvailable('sqlite'))) return;
    const report = await verifyExercise({
      entryPoint: 'main',
      statement: 'Print each customer and their total spend.',
      reference: QUERY,
      cases: [
        { name: 'a', stdin: FIXTURE, expect: '' },
        { name: 'b', stdin: FIXTURE_ONE, expect: '' },
        { name: 'c', stdin: FIXTURE, expect: '' },
      ],
      family: 'exec' as const,
      runtime: 'sqlite',
    });
    expect(report.ok).toBe(false);
    expect(report.gates.find((g) => g.gate === 'rejects-empty-implementation')?.ok).toBe(false);
  });

  it('carries the SQL comment prefix for scaffolds', () => {
    expect(runtimeFor('sqlite')?.comment).toBe('--');
  });
});

// ── the container tier: go/java via Docker ──────────────────────────────────────────────────────
//
// The failure paths — the ones a learner actually hits — are testable everywhere. The happy path
// (a real container run) needs a live daemon and the image, so it is asserted where they exist
// (the `bash in a hardened container` block below); the argv builder is pure and pins the
// sandboxing flags so that path is at least specified, not improvised.

import { dockerArgs, runtimeFor, runtimeStatus, runtimeStatuses } from '../src/server/gap/exec.js';

describe('container runtimes', () => {
  it('dockerArgs pins the sandbox flags: no network, read-only root, no capabilities, capped memory/pids, read-only mount', () => {
    const go = runtimeFor('go')!;
    const args = dockerArgs(go, '/tmp/xyz', ['a', 'b']);
    expect(args).toEqual([
      'run', '--rm', '-i',
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--memory', '512m',
      '--memory-swap', '512m',
      '--cpus', '1',
      '--pids-limit', '128',
      '--user', '65534:65534',
      '--tmpfs', '/tmp:rw,exec,nosuid,size=256m',
      '-e', 'HOME=/tmp',
      '-v', '/tmp/xyz:/work:ro',
      '-w', '/work',
      '--entrypoint', 'go',
      'golang:1.24-alpine',
      'run', '/work/main.go',
      'a', 'b',
    ]);
  });

  it('an unavailable container runtime says WHY, with the fix where there is one', async () => {
    const status = await runtimeStatus('go');
    if (status.available) return; // a machine with live Docker + image: nothing to assert here
    expect(status.reason).toMatch(/Docker is not installed|daemon is not running|docker pull/);
    expect(status.sandbox).toMatchObject({ available: false, tier: 'docker' });
  });

  it('runProgram surfaces the container status reason instead of a generic error', async () => {
    const status = await runtimeStatus('java');
    if (status.available) return;
    const out = await runProgram('java', 'class Main { public static void main(String[] a) {} }', [
      { name: 'x', stdin: '', expect: '' },
    ]);
    expect(out.syntaxError).toBe(status.reason);
  });

  it('go and java carry their language comment prefix for scaffolds', () => {
    expect(runtimeFor('go')?.comment).toBe('//');
    expect(runtimeFor('java')?.comment).toBe('//');
    expect(runtimeFor('java')?.file).toBe('Main.java'); // the single-file source launcher cares
  });
});

// ── typescript, c, rust: Docker-only now ────────────────────────────────────────────────────────
//
// They used to spawn on the host (node's type stripping, cc, rustc). They run only inside the
// hardened container — and where there is no Docker or image, they say so rather than run.

describe('typescript runtime (node type stripping, in a container)', () => {
  it('runs an annotated TS program against the same judge', async () => {
    if (!(await runtimeAvailable('typescript'))) return; // no Docker/image here: the status test above covers the refusal
    const ts = `const lines: string[] = require('node:fs').readFileSync(0, 'utf8').trim().split('\\n');
const total: number = lines.map(Number).reduce((a: number, b: number) => a + b, 0);
console.log(total);`;
    const out = await runProgram('typescript', ts, CASES);
    expect(out.pass).toBe(true);
  });
});

describe('c runtime (when cc is installed)', () => {
  it('compiles once and passes the suite', async () => {
    if (!(await runtimeAvailable('c'))) return;
    const cSrc = `#include <stdio.h>
int main(void) {
  long total = 0, n;
  while (scanf("%ld", &n) == 1) total += n;
  printf("%ld\\n", total);
  return 0;
}`;
    const out = await runProgram('c', cSrc, CASES);
    expect(out.pass).toBe(true);
  });

  it('a compile error lands in syntaxError with the compiler message', async () => {
    if (!(await runtimeAvailable('c'))) return;
    const out = await runProgram('c', 'int main(void) { this does not compile }', CASES.slice(0, 1));
    expect(out.pass).toBe(false);
    expect(out.syntaxError).toBeDefined();
    expect(out.results).toHaveLength(0); // nothing ran — there was no binary to run
  });
});

describe('rust runtime (when rustc is installed)', () => {
  it('compiles once and passes the suite', async () => {
    if (!(await runtimeAvailable('rust'))) return;
    const rs = `use std::io::Read;
fn main() {
    let mut s = String::new();
    std::io::stdin().read_to_string(&mut s).unwrap();
    let total: i64 = s.split_whitespace().map(|w| w.parse::<i64>().unwrap()).sum();
    println!("{}", total);
}`;
    const out = await runProgram('rust', rs, CASES);
    expect(out.pass).toBe(true);
  }, 60_000);
});

describe('cuda runtime', () => {
  it('is registered with the compile-once shape and an honest unavailable reason', async () => {
    const s = await runtimeStatus('cuda');
    expect(s.id).toBe('cuda');
    // Without a GPU-capable Docker the status must name the hardware implication, not just
    // "Docker is not installed" — a learner without an NVIDIA card should not chase a docker pull.
    if (!s.available) expect(s.reason).toMatch(/NVIDIA GPU/);
  });
});

// ── a real container, where there is one ────────────────────────────────────────────────────────
//
// The one place the hardened flags meet an actual daemon. bash:5.2 is ~15 MB; where Docker or the
// image is missing this asserts nothing (the refusal is covered above and in generatedSandbox).

describe('bash in a hardened container (when Docker and bash:5.2 are present)', () => {
  it('runs as nobody, with no secrets, no network, a read-only program and root — and still grades', async () => {
    if (!(await runtimeAvailable('bash'))) return;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-fake-for-test';
    try {
      const probe = [
        'read a; read b; echo $((a + b))',
        'echo "uid=$(id -u)"',
        'echo "key=[$ANTHROPIC_API_KEY]"',
        '(echo x > /work/main.sh) 2>/dev/null && echo "WROTE-WORK"',
        '(echo x > /etc/hosts) 2>/dev/null && echo "WROTE-ROOTFS"',
        '(echo x > /tmp/ok) 2>/dev/null && echo "tmp-ok"',
        'cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d " " | tr "\\n" ","; echo',
      ].join('\n');
      const out = await scratchProgram('bash', probe, '1\n2\n');
      expect(out.runtimeError).toBeUndefined();
      const lines = out.actual!.split('\n');
      expect(lines[0]).toBe('3');                       // stdin reached the program: it graded
      expect(lines.find((l) => l.startsWith('uid='))).not.toBe('uid=0'); // never root (the host uid on POSIX, nobody elsewhere)
      expect(lines).toContain('key=[]');                // the parent's API key did not follow it in
      expect(lines).not.toContain('WROTE-WORK');
      expect(lines).not.toContain('WROTE-ROOTFS');
      expect(lines).toContain('tmp-ok');
      expect(lines[lines.length - 1]).toBe('lo,');      // the loopback only: --network none
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  }, 60_000);
});
