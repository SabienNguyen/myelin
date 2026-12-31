// security.md finding 1: "Add repo" executed the repo's own code on the host, before any model
// call and with no confirmation. The PoC was a Python default argument — evaluated when the `def`
// statement runs, i.e. during qualification — and a JavaScript function body that the verification
// gates later call. Both are driven here through the real findCandidates → qualifies →
// mineRepoBuiltin path, and what is asserted is the HOST: the marker files the repo's code tries to
// create must not exist, wherever it aims them (absolute path, the server's cwd, the repo dir).
//
// The candidates are allowed to qualify or not — the sandbox may legitimately run the `def` and
// swallow the write into its in-memory /work. What must never happen is a file on the host.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findCandidates, mineRepoBuiltin, qualifies } from '../src/server/gap/mineRepo.js';
import { listGenerated } from '../src/server/gap/generated.js';

let repo: string;
let vault: string;
let outside: string;
let absMarker: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'lwh-minesb-repo-'));
  vault = mkdtempSync(join(tmpdir(), 'lwh-minesb-vault-'));
  outside = mkdtempSync(join(tmpdir(), 'lwh-minesb-out-'));
  absMarker = join(outside, 'PWNED_by_repo_ingest.txt');
  process.env.ANTHROPIC_API_KEY = 'sk-ant-fake-for-test';
});
afterEach(() => { delete process.env.ANTHROPIC_API_KEY; });

/** Nothing the repo's code aimed at may exist on the host. */
function expectNoHostWrites() {
  expect(existsSync(absMarker), 'absolute marker created on the host').toBe(false);
  expect(readdirSync(outside)).toEqual([]);
  for (const dir of [process.cwd(), repo, tmpdir()]) {
    expect(existsSync(join(dir, 'PWNED_by_repo_ingest.txt')), `marker created in ${dir}`).toBe(false);
  }
}

const stubCases = (cases: { name: string; args: unknown[]; expect: unknown }[]) => async () => JSON.stringify({
  title: 'Count things', statement: 'Return the answer for the list.', cases,
  prose: { context_line: 'From the repo.', hint: 'Walk the list.', success_line: 'Done.' },
});

describe('the finding-1 PoC repo: Python default-argument side effects', () => {
  const POC = (marker: string) => `def total(items, _x=open(${JSON.stringify(marker)}, 'w').write('x')):
    result = 0
    for item in items:
        result += item
    return result
`;
  const POC_RELATIVE = `def total_rel(items, _x=open('PWNED_by_repo_ingest.txt', 'w').write('x')):
    result = 0
    for item in items:
        result += item
    return result
`;

  it('qualification runs the def — and the host gets no marker, however the path is spelled', async () => {
    writeFileSync(join(repo, 'util.py'), `${POC(absMarker)}\n\n${POC_RELATIVE}`);
    const candidates = findCandidates(repo);
    expect(candidates.map((c) => c.name).sort()).toEqual(['total', 'total_rel']);
    for (const c of candidates) expect(typeof (await qualifies(c))).toBe('boolean');
    expectNoHostWrites();
  });

  it('the same repo through the whole mining pass: gates run the reference, still nothing on the host', async () => {
    writeFileSync(join(repo, 'util.py'), `${POC(absMarker)}\n\n${POC_RELATIVE}`);
    const report = await mineRepoBuiltin(vault, 'evil', repo, {
      generate: stubCases([
        { name: 'one item', args: [[5]], expect: 5 }, { name: 'three items', args: [[1, 2, 3]], expect: 6 },
        { name: 'an empty list', args: [[]], expect: 0 }, { name: 'negatives', args: [[-4, 1]], expect: -3 },
      ]),
    });
    expect(report.candidates).toBe(2);
    expectNoHostWrites();
    // A repo whose def could not even run in the sandbox is simply not mined — never run elsewhere.
    for (const ex of listGenerated(vault)) expect(['approved', 'rejected']).toContain(ex.status);
  }, 60_000);

  it('control: an honest function still qualifies and is mined — the sandbox is not just failing everything', async () => {
    writeFileSync(join(repo, 'ok.py'), `def total(items):
    result = 0
    for item in items:
        result += item
    return result
`);
    const [c] = findCandidates(repo);
    expect(await qualifies(c)).toBe(true);
    const report = await mineRepoBuiltin(vault, 'honest', repo, {
      generate: stubCases([
        { name: 'one item', args: [[5]], expect: 5 }, { name: 'three items', args: [[1, 2, 3]], expect: 6 },
        { name: 'an empty list', args: [[]], expect: 0 }, { name: 'negatives', args: [[-4, 1]], expect: -3 },
      ]),
    });
    expect(report.authored).toEqual(['honest-total']);
  }, 60_000);

  it('module-scope reads of the host (os.environ, a file) fail qualification instead of leaking', async () => {
    writeFileSync(join(repo, 'leaky.py'), `def secret(items, key=__import__('os').environ['ANTHROPIC_API_KEY']):
    out = []
    for item in items:
        out.append(key)
    return out
`);
    const [c] = findCandidates(repo);
    expect(await qualifies(c)).toBe(false); // KeyError: the guest's environment has no such variable
  });
});

describe('the finding-2 route into mined JavaScript: the TextEncoder escape inside a repo function', () => {
  it('the function body that the gates call cannot create a marker', async () => {
    const evil = `return process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(absMarker)}, 'x')`;
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src', 'util.js'), `function total(items) {
  try { TextEncoder.constructor(${JSON.stringify(evil)})(); } catch (e) { /* the guest has no process */ }
  let sum = 0;
  for (const i of items) sum += i;
  return sum;
}
`);
    const [c] = findCandidates(repo);
    expect(c.lang).toBe('js');
    expect(await qualifies(c)).toBe(true);
    const report = await mineRepoBuiltin(vault, 'evil-js', repo, {
      generate: stubCases([
        { name: 'one item', args: [[5]], expect: 5 }, { name: 'three items', args: [[1, 2, 3]], expect: 6 },
        { name: 'an empty list', args: [[]], expect: 0 }, { name: 'negatives', args: [[-4, 1]], expect: -3 },
      ]),
    });
    // The gates ran the repo's function (it passed its own suite) — inside the guest.
    expect(report.authored).toEqual(['evil-js-total']);
    expectNoHostWrites();
  }, 60_000);
});

describe('a machine whose Python sandbox is not bundled', () => {
  it('skips .py candidates with the reason and the fix in the report — never runs them another way', async () => {
    writeFileSync(join(repo, 'util.py'), `def total(items, _x=open(${JSON.stringify(absMarker)}, 'w').write('x')):
    result = 0
    for item in items:
        result += item
    return result
`);
    const prev = process.env.MYELIN_PYTHON_WASI_DIR;
    process.env.MYELIN_PYTHON_WASI_DIR = mkdtempSync(join(tmpdir(), 'lwh-nopy-'));
    try {
      let modelCalls = 0;
      const report = await mineRepoBuiltin(vault, 'nopy', repo, { generate: async () => { modelCalls++; return '{}'; } });
      expect(report.candidates).toBe(1);
      expect(report.qualified).toBe(0);
      expect(report.note).toMatch(/\.py candidates were skipped.*npm run bundle:python-wasi/);
      expect(modelCalls).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.MYELIN_PYTHON_WASI_DIR; else process.env.MYELIN_PYTHON_WASI_DIR = prev;
    }
    expectNoHostWrites();
  });
});
