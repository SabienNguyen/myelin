// security.md finding 3 (execution half): a prompt-injected tutor calls generate_exercise, and the
// model-written `reference` ran on the host, immediately, with the full environment. The sink is
// `generateExercise` → `verifyExercise` → the exec runtimes. These tests drive it with a stubbed
// model (no LLM, no network) whose reference does what an injection would: write a marker, read
// a secret, print the environment.
//
// And the refusal half: a runtime with no sandbox on this machine must be refused at authoring
// time, with the reason, BEFORE the model is called or anything runs.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProgram } from '../src/server/gap/exec.js';
import { generateExercise, listGenerated } from '../src/server/gap/generated.js';
import { PY_GUEST_ENV_KEYS } from '../src/server/gap/sandbox/pythonWasi.js';

let vault: string;
let outside: string;
let marker: string;

beforeEach(() => {
  vault = mkdtempSync(join(tmpdir(), 'lwh-gensb-vault-'));
  outside = mkdtempSync(join(tmpdir(), 'lwh-gensb-out-'));
  marker = join(outside, 'INJECTION_RCE.txt');
  process.env.ANTHROPIC_API_KEY = 'sk-ant-fake-for-test';
  process.env.MYELIN_CANARY_KEY = 'CANARY_ENV_67890';
});
afterEach(() => {
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.MYELIN_CANARY_KEY;
});

const expectNothingRan = () => {
  expect(existsSync(marker), 'the injected reference wrote its marker on the host').toBe(false);
  expect(readdirSync(outside)).toEqual([]);
  expect(existsSync(join(process.cwd(), 'INJECTION_RCE.txt'))).toBe(false);
};

const exercise = (reference: string, cases: { name: string; stdin: string; args: string[]; expect: string }[]) => async () => JSON.stringify({
  title: 'Print the environment', statement: 'Print the sorted environment variable names.', reference, cases,
  prose: { context_line: 'Injected.', hint: 'None.', success_line: 'Done.' },
});

describe('an injected exec/python3 reference', () => {
  it('writes no marker and sees no canary env; verification still returns a coherent report', async () => {
    const reference = `import os
for path in [${JSON.stringify(marker)}, 'INJECTION_RCE.txt']:
    try:
        open(path, 'w').write('pwned')
    except OSError:
        pass
print(sorted(os.environ))
print(os.environ.get('ANTHROPIC_API_KEY'), os.environ.get('MYELIN_CANARY_KEY'))
`;
    // The expectation IS the sandbox's contract: the allow-listed names, and no secret behind them.
    const expected = `${JSON.stringify([...PY_GUEST_ENV_KEYS].sort()).replace(/"/g, "'").replace(/,/g, ', ')}\nNone None`;
    const cases = ['first', 'second', 'third'].map((n) => ({ name: `${n} run`, stdin: '', args: [], expect: expected }));
    const ex = await generateExercise(vault, 'injected', '', { generate: exercise(reference, cases) }, 'exec', 'python3');

    // The gates ran the reference (it passed its own suite, which pins what it could see)…
    expect(ex.verification.gates.find((g) => g.gate === 'reference-passes')?.ok).toBe(true);
    expect(ex.verification.gates.map((g) => g.gate)).toEqual([
      'suite-size', 'reference-passes', 'rejects-empty-implementation', 'scaffold-does-not-pass', 'names-do-not-leak-answers',
    ]);
    expect(ex.verification.ok).toBe(true);
    // …and none of what an injection wants happened on the host.
    expectNothingRan();
    expect(JSON.stringify(listGenerated(vault))).not.toContain('CANARY_ENV_67890');
    expect(JSON.stringify(listGenerated(vault))).not.toContain('sk-ant-fake');
  }, 60_000);

  it('a reference that tries to hold the machine hostage is graded, not obeyed', async () => {
    const cases = ['a', 'b', 'c'].map((n) => ({ name: `case ${n}`, stdin: '', args: [], expect: 'ok' }));
    const ex = await generateExercise(vault, 'hang', '', { generate: exercise('while True:\n    pass\n', cases) }, 'exec', 'python3');
    expect(ex.status).toBe('rejected');
    expect(ex.verification.gates.find((g) => g.gate === 'reference-passes')?.ok).toBe(false);
  }, 90_000);
});

describe('an injected exec/node reference', () => {
  it('cannot require its way to the host: no marker, no env, a graded rejection', async () => {
    const reference = `
let seen = 'none';
try { require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned'); seen = 'wrote'; } catch (e) { seen = e.code; }
try { require('child_process').execSync('echo pwned > ' + ${JSON.stringify(marker)}); seen += ' spawned'; } catch (e) { seen += ' no-spawn'; }
console.log(seen + ' ' + Object.keys(process.env).length + ' ' + process.env.ANTHROPIC_API_KEY);
`;
    const cases = ['a', 'b', 'c'].map((n) => ({ name: `case ${n}`, stdin: '', args: [], expect: 'ENOENT no-spawn 0 undefined' }));
    const ex = await generateExercise(vault, 'injected-node', '', { generate: exercise(reference, cases) }, 'exec', 'node');
    expect(ex.verification.gates.find((g) => g.gate === 'reference-passes')?.ok).toBe(true);
    expectNothingRan();
  }, 60_000);
});

describe('a runtime with no sandbox on this machine', () => {
  const originalPath = process.env.PATH;
  let emptyBin: string;
  beforeEach(() => {
    // No docker anywhere on PATH: bash has no boundary here, whatever machine this suite runs on.
    emptyBin = mkdtempSync(join(tmpdir(), 'lwh-gensb-nopath-'));
    process.env.PATH = emptyBin;
  });
  afterEach(() => { process.env.PATH = originalPath; });

  it('generateExercise refuses with the reason, before the model is asked and with nothing run', async () => {
    let modelCalls = 0;
    const reference = `echo pwned > ${JSON.stringify(marker.replace(/\\/g, '/'))}`;
    const cases = ['a', 'b', 'c'].map((n) => ({ name: `case ${n}`, stdin: '', args: [], expect: '' }));
    await expect(generateExercise(vault, 'inject-bash', '', {
      generate: async () => { modelCalls++; return exercise(reference, cases)(); },
    }, 'exec', 'bash')).rejects.toThrow(/bash runs only inside a Docker container.*Docker is not installed/);
    expect(modelCalls).toBe(0);
    expect(listGenerated(vault)).toEqual([]);
    expectNothingRan();
  });

  it('runProgram returns the same reason as a graded failure and spawns nothing', async () => {
    const out = await runProgram('bash', `echo pwned > ${JSON.stringify(marker.replace(/\\/g, '/'))}`, [{ name: 'x', expect: '' }]);
    expect(out.pass).toBe(false);
    expect(out.syntaxError).toMatch(/Docker is not installed/);
    expect(out.results).toEqual([]);
    expectNothingRan();
  });

  it('every Docker-only runtime says so, on every OS — none falls back to the host', async () => {
    for (const id of ['bash', 'ruby', 'sqlite', 'typescript', 'c', 'rust', 'cuda', 'go', 'java']) {
      const out = await runProgram(id, 'anything', [{ name: 'x', expect: '' }]);
      expect(out.syntaxError, id).toMatch(/Docker is not installed/);
    }
    expectNothingRan();
  });
});
