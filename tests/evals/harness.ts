// Shared plumbing for the harness evals: a real Engram child on a temp vault, the real chat route
// (session, grading, guard, loop, adapters), and a simulated provider behind ANTHROPIC_BASE_URL.
// Scenarios script what the provider says and assert on what the learner and the vault end up
// with; nothing here reaches into the app's internals.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildChatRoute } from '../../src/server/chatRoute.js';
import { seedStagedBlocks } from '../../src/server/blockLedger.js';
import { Engram } from '../../src/server/mcp.js';
import { loadThread } from '../../src/server/sessionStore.js';
import { resetForcedToolFallback } from '../../src/server/llm/forcedToolFallback.js';
import { ENGRAM_SERVER } from '../lwRepo.js';
import { AnthropicSim, type SimModelSpec } from './anthropicSim.js';

export const STUDENT = 'kid';
export const DEFAULT_MODEL = 'claude-sonnet-5';

const SOLID_PAGE = '---\ntitle: Arithmetic\ndifficulty: 1\nstatus: solid\nsources: ["https://example.edu/arithmetic"]\n---\n'
  + `Addition, subtraction, multiplication and division over the integers. ${'Detail. '.repeat(80)}`;

type Msg = { id: string; role: 'user' | 'assistant'; parts: any[]; metadata?: any };

export interface TurnResult {
  status: number;
  /** Every `data:` chunk of the UI stream, parsed. */
  chunks: any[];
  /** All streamed prose, including a closing error note. */
  text: string;
  /** `error` when the turn failed (the closing note says why), else the model's finish reason. */
  finishReason?: string;
  /** Names of tools the stream announced. */
  tools: string[];
  /** The thread as persisted once the turn ended. */
  thread: Msg[];
}

export interface World {
  vault: string;
  lw: Engram;
  scenario(opts?: ScenarioOptions): Scenario;
  /** A scenario against the real Anthropic API instead of the simulator (the opt-in live tier). */
  live(models?: ScenarioOptions['models']): LiveScenario;
  close(): Promise<void>;
}

export interface ScenarioOptions {
  /** Model ids per role; every role defaults to DEFAULT_MODEL. */
  models?: Partial<Record<'tutor' | 'grader' | 'quiz_gen' | 'card_gen' | 'compile', string>>;
  simModels?: Record<string, SimModelSpec>;
  /** Passed to the chat route (the reset summarizer and clock). */
  seams?: Parameters<typeof buildChatRoute>[2];
}

/** One engram child and one vault for a whole test file: spawning is the slow part. Scenarios in
 *  the file isolate themselves by thread id and student. */
export async function createWorld(): Promise<World> {
  const vault = mkdtempSync(join(tmpdir(), 'lwh-eval-'));
  mkdirSync(join(vault, 'pages'), { recursive: true });
  writeFileSync(join(vault, 'pages', 'arith.md'), SOLID_PAGE);
  const lw = await Engram.connect({
    vault, student: STUDENT, engram: { ...ENGRAM_SERVER, embeddings: 'fake' },
  } as any);
  const live: { close(): Promise<void> }[] = [];
  return {
    vault, lw,
    scenario(opts) { const s = new Scenario(vault, lw, opts); live.push(s); return s; },
    live(models) { const s = new LiveScenario(vault, lw, models); live.push(s); return s; },
    async close() {
      for (const s of live) await s.close();
      await lw.close();
      rmSync(vault, { recursive: true, force: true });
    },
  };
}

const ENV_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'OLLAMA_BASE_URL'] as const;
const ROLES = ['tutor', 'grader', 'quiz_gen', 'card_gen', 'compile'] as const;

let scenarioCount = 0;

/** The learner's side of a chat: send, answer a block, read back the thread and the student file.
 *  What it talks to (a simulator or the real API) is the subclass's business. */
export abstract class Driver {
  app!: ReturnType<typeof buildChatRoute>;
  readonly cfg: any;
  /** The thread a call uses when it names none; unique per scenario because the vault is shared. */
  readonly threadId = `eval-${++scenarioCount}`;
  protected ready!: Promise<void>;
  private serial = 0;

  constructor(readonly vault: string, readonly lw: Engram, models: Partial<Record<(typeof ROLES)[number], string>> = {}) {
    this.cfg = {
      vault, student: STUDENT,
      models: Object.fromEntries(ROLES.map((r) => [r, { model: models[r] ?? DEFAULT_MODEL }])),
    };
  }

  /** Resolves once the app is wired. */
  async start(): Promise<this> { await this.ready; return this; }

  protected saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
  protected saveEnv(): void { for (const k of ENV_KEYS) this.saved[k] = process.env[k]; }
  protected restoreEnv(): void {
    for (const k of ENV_KEYS) {
      if (this.saved[k] === undefined) delete process.env[k];
      else process.env[k] = this.saved[k];
    }
  }

  // ── the learner's side ───────────────────────────────────────────────────────────────────────

  thread(threadId = this.threadId): Msg[] { return loadThread(this.vault, threadId) as Msg[]; }

  /** Write a thread exactly as an earlier version of the app stored it. Its blocks count as
   *  staged by this server, the way the boot migration treats threads saved before the ledger. */
  seedThread(threadId: string, messages: unknown[]): void {
    const dir = join(this.vault, '.harness', 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${threadId}.json`), JSON.stringify(messages));
    seedStagedBlocks(this.vault, threadId, messages);
  }

  userMessage(text: string): Msg {
    return { id: `u-${++this.serial}-${Math.random().toString(36).slice(2, 8)}`, role: 'user', parts: [{ type: 'text', text }] };
  }

  /** A learner message sent on top of the persisted thread, the way the client re-sends it. */
  async send(text: string, opts: { threadId?: string; mode?: string; command?: string } = {}): Promise<TurnResult> {
    const threadId = opts.threadId ?? this.threadId;
    return this.post(threadId, [...this.thread(threadId), this.userMessage(text)], opts);
  }

  /** The learner answers a staged block; the client resubmits history ending on that assistant
   *  message. `output` is what the block's component returns. */
  async answer(toolCallId: string, output: unknown, opts: { threadId?: string; mode?: string } = {}): Promise<TurnResult> {
    const threadId = opts.threadId ?? this.threadId;
    const messages = this.thread(threadId);
    const part = messages.flatMap((m) => m.parts).find((p) => p.toolCallId === toolCallId);
    if (!part) throw new Error(`no tool part ${toolCallId} in thread ${threadId}`);
    part.state = 'output-available';
    part.output = output;
    return this.post(threadId, messages, opts);
  }

  async post(threadId: string, messages: unknown[], opts: { mode?: string; command?: string } = {}): Promise<TurnResult> {
    await this.ready;
    const res = await this.app.request('/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages, threadId, mode: opts.mode ?? 'chat', ...(opts.command ? { command: opts.command } : {}) }),
    });
    const raw = await res.text();
    await this.settled(threadId);
    const chunks = raw.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
    return {
      status: res.status, chunks,
      text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta).join(''),
      finishReason: chunks.find((c) => c.type === 'finish')?.finishReason,
      tools: chunks.filter((c) => c.type === 'tool-input-available').map((c) => c.toolName),
      thread: res.status === 200 ? this.thread(threadId) : [],
    };
  }

  /** The turn's last write (its thread save) lands just after the stream closes. */
  private async settled(threadId: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const run = await (await this.app.request(`/api/thread/${threadId}/run`)).json() as { running: boolean };
      if (!run.running) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`thread ${threadId} still running after 5s`);
  }

  // ── what the vault holds ─────────────────────────────────────────────────────────────────────

  /** The harness's guardrail log, or '' when nothing was ever logged. */
  guardrailLog(): string {
    try {
      return readFileSync(join(this.vault, '.harness', 'guardrail.log'), 'utf8');
    } catch (e: any) {
      if (e?.code === 'ENOENT') return '';
      throw e;
    }
  }

  /** Engram's student file. Read-only: Engram is the one writer of students/. */
  student(name = STUDENT): Record<string, { level: string; evidence: { kind: string; note: string }[] }> {
    try {
      return JSON.parse(readFileSync(join(this.vault, 'students', `${name}.json`), 'utf8'));
    } catch (e: any) {
      if (e?.code === 'ENOENT') return {};
      throw e;
    }
  }
}

/** The last assistant message's text parts, joined. */
export const assistantText = (thread: Msg[]): string =>
  [...thread].reverse().find((m) => m.role === 'assistant')?.parts
    .filter((p) => p.type === 'text').map((p) => p.text).join('') ?? '';

export const toolParts = (thread: Msg[], name: string): any[] =>
  thread.flatMap((m) => m.parts).filter((p) => p.type === `tool-${name}`);

/** A driver whose provider is the simulator: it starts one, points the app at it through the
 *  environment (the adapter reads both variables per request) and gives scripts a place to live. */
export class Scenario extends Driver {
  sim!: AnthropicSim;

  constructor(vault: string, lw: Engram, private readonly opts: ScenarioOptions = {}) {
    super(vault, lw, opts.models);
    this.ready = this.boot();
  }

  private async boot(): Promise<void> {
    this.saveEnv();
    this.sim = await AnthropicSim.start({ models: this.opts.simModels });
    process.env.ANTHROPIC_BASE_URL = this.sim.url;
    process.env.ANTHROPIC_API_KEY = this.sim.apiKey;
    resetForcedToolFallback(); // process-wide memory of which models refused a forced tool
    this.app = buildChatRoute(this.lw, this.cfg, this.opts.seams);
  }

  async close(): Promise<void> {
    await this.ready;
    await this.sim.close();
    this.restoreEnv();
  }
}

/** A driver whose provider is the real Anthropic API, keyed by ANTHROPIC_API_KEY. */
export class LiveScenario extends Driver {
  constructor(vault: string, lw: Engram, models?: ScenarioOptions['models']) {
    super(vault, lw, models);
    this.ready = (async () => {
      this.saveEnv();
      delete process.env.ANTHROPIC_BASE_URL; // a gateway variable in the shell must not redirect a live run
      resetForcedToolFallback();
      this.app = buildChatRoute(this.lw, this.cfg);
    })();
  }

  async close(): Promise<void> { await this.ready; this.restoreEnv(); }
}
