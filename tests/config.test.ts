import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { DEFAULT_MODEL, defaultVaultPath, loadConfig } from '../src/server/config.js';

const valid = {
  vault: '/tmp/vault', student: 'sabien',
  models: {
    tutor: { model: 'claude-sonnet-5' }, grader: { model: 'claude-haiku-4-5' },
    quiz_gen: { model: 'claude-sonnet-5' }, card_gen: { model: 'claude-haiku-4-5' },
    compile: { model: 'claude-sonnet-5' },
  },
  engram: { command: 'npx', args: ['tsx', 'server.ts'], embeddings: 'fake' },
  schedule: { digestHour: 9, quietHours: [22, 8], ankiSyncMinutes: 30, ankiBacklogNudgeDays: 3 },
  port: 4820,
};

describe('loadConfig', () => {
  it('refuses an explicit HARNESS_CONFIG that does not exist instead of defaulting to the real vault', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'lwh-')), 'nope.json');
    const prev = process.env.HARNESS_CONFIG;
    process.env.HARNESS_CONFIG = missing;
    try {
      expect(() => loadConfig()).toThrow(/HARNESS_CONFIG points at .*does not exist/);
    } finally {
      if (prev === undefined) delete process.env.HARNESS_CONFIG; else process.env.HARNESS_CONFIG = prev;
    }
  });

  it('still uses the defaults when only the implicit config file is absent', () => {
    const prev = process.env.HARNESS_CONFIG;
    delete process.env.HARNESS_CONFIG;
    try {
      const missing = join(mkdtempSync(join(tmpdir(), 'lwh-')), 'harness.config.json');
      expect(loadConfig(missing).models.tutor.model).toBe(DEFAULT_MODEL);
    } finally {
      if (prev !== undefined) process.env.HARNESS_CONFIG = prev;
    }
  });

  it('loads a valid config and expands ~', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'harness.config.json');
    writeFileSync(p, JSON.stringify({ ...valid, vault: '~/somewhere' }));
    const cfg = loadConfig(p);
    expect(cfg.vault.startsWith('/')).toBe(true);
    expect(cfg.vault.includes('~')).toBe(false);
    expect(cfg.models.tutor.model).toBe('claude-sonnet-5');
    expect(cfg.autoCompile).toBe(true); // defaults on when unset
  });
  it('expands a ${VAR} in the vault path from the environment', () => {
    // The portable-fixtures mechanism the e2e configs use: a path computed at launch and handed in
    // by env, so nothing bakes one machine's absolute layout into the committed file.
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'harness.config.json');
    writeFileSync(p, JSON.stringify({ ...valid, vault: '${E2E_DIR}/.tmp-vault' }));
    process.env.E2E_DIR = '/somewhere/e2e';
    try {
      expect(loadConfig(p).vault).toBe('/somewhere/e2e/.tmp-vault');
    } finally {
      delete process.env.E2E_DIR;
    }
  });
  it('expands a ${VAR} inside a engram arg too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'harness.config.json');
    writeFileSync(p, JSON.stringify({
      ...valid,
      engram: { command: 'npx', args: ['tsx', '${ENGRAM_SRC}'], embeddings: 'fake' },
    }));
    process.env.ENGRAM_SRC = '/checkout/engram/src/server.ts';
    try {
      expect(loadConfig(p).engram.args).toEqual(['tsx', '/checkout/engram/src/server.ts']);
    } finally {
      delete process.env.ENGRAM_SRC;
    }
  });
  it('fills in a role the file leaves out', () => {
    // This test used to assert the opposite — that an omitted role was a boot error. That was the
    // right rule when config was mandatory and every field had to be stated; it is the wrong rule
    // now that the whole file is optional, because "omitted" and "absent file" have to mean the
    // same thing or a partial config becomes a trap.
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'partial.json');
    const { grader: _drop, ...restModels } = valid.models;
    writeFileSync(p, JSON.stringify({ ...valid, models: restModels }));
    expect(loadConfig(p).models.grader.model).toBe(DEFAULT_MODEL);
  });

  // The zero-cost first run: no role may default to a route that needs a paid key or a pulled
  // local model.
  it('defaults every role to the OpenRouter free router', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'empty.json');
    writeFileSync(p, '{}');
    const { models } = loadConfig(p);
    expect(Object.values(models).map((r) => r.model)).toEqual(Array(5).fill('openrouter:openrouter/free'));
  });

  it('still fails loud on a role that is present and wrong', () => {
    // Defaulting an ABSENT field is help; guessing what a MALFORMED one meant is not. A file the
    // user wrote themselves has to tell them when it is broken.
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'bad.json');
    writeFileSync(p, JSON.stringify({
      ...valid, models: { ...valid.models, grader: { model: 42 } },
    }));
    expect(() => loadConfig(p)).toThrow(/grader/);
  });
  it('refuses a claude-sdk: model id at boot, naming the role and the replacement routes', () => {
    // The subscription route was removed. Failing loud here is the safety property: a silent
    // fall-through would hand 'claude-sdk:sonnet' to the Anthropic API provider and bill a key
    // the user never meant to use for these calls.
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'harness.config.json');
    writeFileSync(p, JSON.stringify({
      ...valid, models: { ...valid.models, tutor: { model: 'claude-sdk:sonnet' } },
    }));
    expect(() => loadConfig(p)).toThrow(/claude-sdk:.*removed/s);
    expect(() => loadConfig(p)).toThrow(/tutor: "claude-sdk:sonnet"/);
    expect(() => loadConfig(p)).toThrow(/API key|ollama:/);
  });

  it('a role\'s sampler block parses and survives load intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'harness.config.json');
    const sampler = { topK: 20, minP: 0.05, repetitionPenalty: 1.05, stop: ['</s>'] };
    writeFileSync(p, JSON.stringify({
      ...valid, models: { ...valid.models, grader: { model: 'ollama:qwen3:8b', sampler } },
    }));
    const cfg = loadConfig(p);
    // The block rides through whole — models.ts hands it to the adapter opaquely.
    expect(cfg.models.grader.sampler).toEqual(sampler);
    // Absent stays absent: no defaults are invented for roles that never asked for tuning.
    expect(cfg.models.tutor.sampler).toBeUndefined();
  });
  it('still fails loud on a sampler knob of the wrong type', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'bad-sampler.json');
    writeFileSync(p, JSON.stringify({
      ...valid, models: { ...valid.models, grader: { model: 'ollama:q', sampler: { topK: 'high' } } },
    }));
    expect(() => loadConfig(p)).toThrow(/topK/);
  });

  it('honors an explicit autoCompile: false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'harness.config.json');
    writeFileSync(p, JSON.stringify({ ...valid, autoCompile: false }));
    expect(loadConfig(p).autoCompile).toBe(false);
  });
  it('per-role contextTokens and concurrency parse and default to undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lwh-'));
    const p = join(dir, 'harness.config.json');
    writeFileSync(p, JSON.stringify({ ...valid, models: { ...valid.models, compile: { model: 'ollama:x', contextTokens: 32768, concurrency: 2 } } }));
    const cfg = loadConfig(p);
    expect(cfg.models.compile.contextTokens).toBe(32768);
    expect(cfg.models.compile.concurrency).toBe(2);
    expect(cfg.models.tutor.contextTokens).toBeUndefined();
  });
});

// The README tells a new user to copy this file, so a field in it that disagrees with the code is
// not a stale comment — it is a silent relocation of the learner's vault on first boot.
describe('harness.config.example.json, the file the README says to copy', () => {
  const examplePath = fileURLToPath(new URL('../harness.config.example.json', import.meta.url));
  const example = () => JSON.parse(readFileSync(examplePath, 'utf8'));

  it('names the vault the code would have picked anyway', () => {
    const home = mkdtempSync(join(tmpdir(), 'lwh-home-'));
    try {
      mkdirSync(join(home, 'Documents'));
      expect(example().vault.replace('~', home)).toBe(defaultVaultPath(home));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('loads: every field it sets is one the schema still accepts', () => {
    const cfg = loadConfig(examplePath);
    expect(cfg.cacheTtl).toBe('5m');
    expect(cfg.student).toBe('your-name');
  });

  it('names all five model routes, so nobody reaches OpenRouter through the compat slot', () => {
    const note = example()._modelRoutes as string;
    for (const route of ['openrouter:', 'groq:', 'ollama:', 'openai:', 'ANTHROPIC_API_KEY']) {
      expect(note).toContain(route);
    }
    expect(note).toContain('OPENROUTER_API_KEY');
  });
});
