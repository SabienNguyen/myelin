// Myelin has one continuous chat and no notebooks. These pin the server side of that: the vault an
// older build left behind still loads, nothing it left is touched, and the thread and notebook
// management routes are gone.
import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/server/session.js', () => ({
  createTutorSession: () => ({
    respond: async () => new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } }),
  }),
}));

const { buildChatRoute } = await import('../src/server/chatRoute.js');
const { buildRestRoutes } = await import('../src/server/restRoutes.js');
const { Hono } = await import('hono');

const DEFAULT_THREAD = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'what is a limit?' }] },
  { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'the value a function approaches' }] },
];

/** A vault as the multi-conversation build left it: default.json, a second thread, and a notebook
 *  filing both. */
function legacyVault() {
  const vault = mkdtempSync(join(tmpdir(), 'lwh-onechat-'));
  const harness = join(vault, '.harness');
  mkdirSync(join(harness, 'sessions'), { recursive: true });
  writeFileSync(join(harness, 'sessions', 'default.json'), JSON.stringify(DEFAULT_THREAD));
  writeFileSync(join(harness, 'sessions', 't-old.json'), JSON.stringify([DEFAULT_THREAD[0]]));
  writeFileSync(join(harness, 'notebooks.json'), JSON.stringify([
    { id: 'nb-1', title: 'Calculus', createdAt: '2026-01-01T00:00:00.000Z', threads: ['t-old'], sources: [] },
  ]));
  return vault;
}

const cfgFor = (vault: string) => ({ vault, student: 'kid', models: { tutor: { model: 'claude-sonnet-5' } } } as any);
const lwStub = { call: async () => ({}), listSlugs: async () => [] } as any;

describe('one continuous chat on the server', () => {
  it('loads default.json from an older vault unchanged', async () => {
    const app = buildChatRoute(lwStub, cfgFor(legacyVault()));
    const res = await app.request('/api/thread/default');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(DEFAULT_THREAD);
  });

  it('leaves notebooks.json and the other thread files byte for byte alone while the chat runs', async () => {
    const vault = legacyVault();
    const nbPath = join(vault, '.harness', 'notebooks.json');
    const oldPath = join(vault, '.harness', 'sessions', 't-old.json');
    const before = [readFileSync(nbPath, 'utf8'), readFileSync(oldPath, 'utf8')];
    const app = buildChatRoute(lwStub, cfgFor(vault));
    const put = await app.request('/api/thread/default', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DEFAULT_THREAD),
    });
    expect(put.status).toBe(200);
    const chat = await app.request('/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [...DEFAULT_THREAD, { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'and a derivative?' }] }] }),
    });
    expect(chat.status).toBe(200);
    expect([readFileSync(nbPath, 'utf8'), readFileSync(oldPath, 'utf8')]).toEqual(before);
  });

  it('mounts no notebook or thread-management route', async () => {
    const vault = legacyVault();
    const app = new Hono();
    app.route('/', buildRestRoutes(lwStub, cfgFor(vault)));
    app.route('/', buildChatRoute(lwStub, cfgFor(vault)));
    const probes: [string, string][] = [
      ['GET', '/api/notebooks'],
      ['POST', '/api/notebooks'],
      ['GET', '/api/notebooks/nb-1'],
      ['PUT', '/api/notebooks/nb-1/threads/default'],
      ['GET', '/api/page/limits/notebooks'],
      ['GET', '/api/thread/default/notebook'],
      ['GET', '/api/threads'],
      ['DELETE', '/api/thread/t-old'],
    ];
    for (const [method, path] of probes) {
      const res = await app.request(path, { method, ...(method === 'GET' ? {} : { body: '{}', headers: { 'content-type': 'application/json' } }) });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(readFileSync(join(vault, '.harness', 'sessions', 't-old.json'), 'utf8')).toContain('what is a limit?');
  });
});
