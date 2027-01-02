// A vault another Myelin already holds. Unlike an engram that cannot START (degradedBoot.test.ts:
// bind anyway, say why at every route), a held vault is a healthy app the user forgot they had
// open, so the second server must not come up as a broken twin beside it. It names the vault and
// the holder and stops: as a plain process with Engram's own exit status, and inside the desktop
// shell by throwing to electron/main.mjs, which shows the message in its boot-failure window.
//
// index.ts is the process entry point, so — as in degradedBoot.test.ts — every module with a
// boot-time side effect is mocked out.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';

// hoisted: the serve() mock factory runs before module-scope consts exist.
const boot = vi.hoisted(() => ({ served: null as { fetch: (req: Request) => Response | Promise<Response> } | null }));

vi.mock('@hono/node-server', () => ({
  serve: vi.fn((opts: { fetch: (req: Request) => Response | Promise<Response> }) => {
    boot.served = opts;
    return {};
  }),
}));
vi.mock('node-cron', () => ({ default: { schedule: vi.fn() } }));
vi.mock('../src/server/credentials.js', () => ({
  applyCredentials: vi.fn(),
  credentialsPath: vi.fn(() => '/nonexistent/credentials.json'),
}));
vi.mock('../src/server/settings.js', () => ({ applySettings: vi.fn() }));
vi.mock('../src/server/setupRoutes.js', async () => {
  const { Hono } = await import('hono');
  const app = new Hono();
  app.get('/api/setup', (c) => c.json({ blocked: true }));
  return { buildSetupRoutes: vi.fn(() => app), needsApiKey: vi.fn(() => []) };
});
vi.mock('../src/server/staticRoutes.js', () => ({ buildStaticRoutes: vi.fn(() => ({ found: false })) }));
vi.mock('../src/server/mcp.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/server/mcp.js')>();
  return {
    ...real, // the real EngramVaultLockedError: index.ts matches on it with instanceof
    Engram: {
      connect: vi.fn(async () => {
        throw new real.EngramVaultLockedError(VAULT, 4242, `${VAULT}/.index/engram.lock`);
      }),
    },
  };
});
vi.mock('../src/server/restRoutes.js', async () => {
  const { Hono } = await import('hono');
  return { buildRestRoutes: vi.fn(() => new Hono()) };
});
vi.mock('../src/server/chatRoute.js', async () => {
  const { Hono } = await import('hono');
  return { buildChatRoute: vi.fn(() => new Hono()) };
});
vi.mock('../src/server/ingestRoutes.js', async () => {
  const { Hono } = await import('hono');
  return { buildIngestRoutes: vi.fn(() => new Hono()) };
});
vi.mock('../src/server/gap/service.js', async () => {
  const { Hono } = await import('hono');
  return { buildBuiltinGapRoutes: vi.fn(() => new Hono()) };
});
vi.mock('../src/server/gap/generateSeam.js', () => ({ compileGenerate: vi.fn(() => vi.fn()) }));
vi.mock('../src/server/gapHelp.js', async () => {
  const { Hono } = await import('hono');
  return { buildGapHelpRoute: vi.fn(() => new Hono()) };
});
vi.mock('../src/server/seedPatternPages.js', () => ({ seedPatternPages: vi.fn(async () => {}) }));
vi.mock('../src/server/scheduler.js', () => ({ startScheduler: vi.fn() }));
vi.mock('../src/server/anki/client.js', () => ({
  AnkiClient: class {
    isUp = vi.fn(async () => true);
  },
}));
vi.mock('../src/server/ingest.js', () => ({
  ensureCompileDrain: vi.fn(),
  sweepInterruptedConversions: vi.fn(),
}));
vi.mock('../src/server/notify.js', () => ({ sendNotification: vi.fn(async () => false) }));
vi.mock('../src/server/anki/inbound.js', () => ({
  syncInbound: vi.fn(async () => ({ recorded: 0 })),
  backlogDays: vi.fn(() => 0),
}));
vi.mock('../src/server/anki/outbound.js', () => ({
  ankiOutboundTick: vi.fn(async () => ({
    pushed: 0, updated: 0, skipped: 0, failed: 0,
  })),
}));

const scratchVault = mkdtempSync(join(tmpdir(), 'myelin-degraded-'));
const VAULT = vi.hoisted(() => 'C:/vaults/held-by-someone-else');
vi.mock('../src/server/config.js', () => ({
  loadConfig: vi.fn(() => ({
    vault: scratchVault,
    port: 0,
    student: 'test-student',
    autoCompile: false,
    // The entry point does not exist either, so preflight composes its "how to fix this" text —
    // the degraded boot is supposed to forward that to the UI rather than only the terminal.
    engram: { command: 'node', args: ['/nonexistent/entry.js'] },
    schedule: { ankiSyncMinutes: 30, ankiBacklogNudgeDays: 3 },
    models: { compile: { model: 'test-model' } },
  })),
  configSource: vi.fn(() => ({ path: '/nonexistent/harness.config.json', found: false })),
}));


const electronVersion = Object.getOwnPropertyDescriptor(process.versions, 'electron');
let errors: string[];
beforeEach(() => {
  vi.resetModules();
  boot.served = null;
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.join(' ')); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  if (electronVersion) Object.defineProperty(process.versions, 'electron', electronVersion);
  else delete (process.versions as Record<string, unknown>).electron;
});

describe('boot with the vault held by another Engram', () => {
  it('as a plain process: prints who holds it, exits with engram\'s own status, never serves', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    await expect(import('../src/server/index.js')).rejects.toThrow('process.exit called');
    expect(exit).toHaveBeenCalledWith(75);
    const said = errors.join('\n');
    expect(said).toContain(`The vault ${VAULT} is already in use by another Engram (pid 4242)`);
    expect(said).not.toContain('mcp transport'); // the old, useless wording
    expect(boot.served).toBeNull();
  }, 30_000); // the first import compiles the whole server graph

  it('inside the desktop shell: throws the error to main.mjs rather than exiting the whole app', async () => {
    Object.defineProperty(process.versions, 'electron', { value: '40.0.0', configurable: true });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('must not exit'); }) as never);
    const err = await import('../src/server/index.js').then(() => null, (e: unknown) => e) as { code?: string; message?: string } | null;
    expect(exit).not.toHaveBeenCalled();
    expect(err?.code).toBe('ENGRAM_VAULT_LOCKED'); // what bootFailureText in main.mjs keys on
    expect(err?.message).toContain(VAULT);
    expect(boot.served).toBeNull();
  }, 30_000);
});
