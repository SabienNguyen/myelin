import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engram, EngramVaultLockedError, ENGRAM_VAULT_LOCKED_EXIT } from '../src/server/mcp.js';
import type { HarnessConfig } from '../src/server/config.js';
import { ENGRAM_SERVER, LW_REPO } from './lwRepo.js';

const REFUSES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'engram-refuses.cjs');

let vault: string;
beforeEach(() => {
  vault = mkdtempSync(join(tmpdir(), 'myelin-lock-'));
  mkdirSync(join(vault, 'pages'), { recursive: true });
});

const cfgFor = (args: string[], v = vault) => ({
  vault: v, student: 'kid',
  engram: { command: process.execPath, args, embeddings: 'fake' },
}) as unknown as HarnessConfig;

const lockfile = () => join(vault, '.index', 'engram.lock');

describe('an Engram that refuses because the vault is held (harness side of the contract)', () => {
  it('surfaces a boot error naming the vault and the other pid, not a generic MCP disconnect', async () => {
    mkdirSync(join(vault, '.index'), { recursive: true });
    writeFileSync(lockfile(), JSON.stringify({ pid: 424242, hostname: 'h', startedAt: 'then', token: 't' }));
    const err = await Engram.connect(cfgFor([REFUSES])).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(EngramVaultLockedError);
    const e = err as EngramVaultLockedError;
    expect(e.code).toBe('ENGRAM_VAULT_LOCKED');
    expect(e.vault).toBe(vault);
    expect(e.holderPid).toBe(424242);
    expect(e.message).toContain(`The vault ${vault} is already in use by another Engram (pid 424242)`);
    expect(e.message).toContain(lockfile()); // says which file to delete if nothing is running
    expect(e.message).not.toContain('mcp transport');
  });

  it('still says which vault when the lockfile is gone or unreadable, just not the pid', async () => {
    const err = await Engram.connect(cfgFor([REFUSES])).then(() => null, (e: unknown) => e) as EngramVaultLockedError;
    expect(err).toBeInstanceOf(EngramVaultLockedError);
    expect(err.holderPid).toBeNull();
    expect(err.message).toContain(vault);
    expect(err.message).not.toContain('pid');

    mkdirSync(join(vault, '.index'), { recursive: true });
    writeFileSync(lockfile(), 'not json');
    const again = await Engram.connect(cfgFor([REFUSES])).then(() => null, (e: unknown) => e) as EngramVaultLockedError;
    expect(again).toBeInstanceOf(EngramVaultLockedError);
    expect(again.holderPid).toBeNull();
  });

  it('keys on the exit status alone: any other failure keeps its own, unrewritten error', async () => {
    const err = await Engram.connect(cfgFor([REFUSES, '1'])).then(() => null, (e: unknown) => e);
    expect(err).not.toBeInstanceOf(EngramVaultLockedError);
    expect((err as Error).message).toBe('mcp transport closed: server exited (code 1)');
    expect(ENGRAM_VAULT_LOCKED_EXIT).toBe(75);
  });
});

// The real thing, against the sibling engram checkout. Needs the engram that has the vault lock: CI
// checks out engram master, so the engram PR that adds it must merge before this one.
describe.skipIf(!existsSync(LW_REPO))('two real Engrams on one vault', () => {
  const cfg = () => ({ vault, student: 'kid', engram: { ...ENGRAM_SERVER, embeddings: 'fake' } }) as unknown as HarnessConfig;
  const saved = process.env.ENGRAM_LOCK_WAIT_MS;
  afterEach(() => {
    if (saved === undefined) delete process.env.ENGRAM_LOCK_WAIT_MS;
    else process.env.ENGRAM_LOCK_WAIT_MS = saved;
  });

  it('the second Engram.connect fails with the holder\'s pid, and the first keeps serving', async () => {
    const first = await Engram.connect(cfg());
    try {
      const holder = JSON.parse(readFileSync(lockfile(), 'utf8')) as { pid: number };
      process.env.ENGRAM_LOCK_WAIT_MS = '0'; // the child inherits this; skip the restart grace
      const err = await Engram.connect(cfg()).then(() => null, (e: unknown) => e) as EngramVaultLockedError;
      expect(err).toBeInstanceOf(EngramVaultLockedError);
      expect(err.holderPid).toBe(holder.pid);
      expect(err.message).toContain(vault);
      expect(await first.listSlugs()).toEqual([]);
      await first.call('list_pages', {}); // the holder was undisturbed
    } finally {
      await first.close();
    }
  }, 60_000);

  it('a fresh Engram can follow a closed one straight away — a respawn is not a "vault in use" failure', async () => {
    // Engram.respawn() kills the dying child and boots the next one immediately; the predecessor
    // may still be exiting. Engram's default lock wait is what absorbs that.
    delete process.env.ENGRAM_LOCK_WAIT_MS;
    const first = await Engram.connect(cfg());
    await first.close();
    const second = await Engram.connect(cfg());
    await second.close();
  }, 60_000);
});
