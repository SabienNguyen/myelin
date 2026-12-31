// A scripted OpenAI-compatible chat-completions endpoint, for the one scenario that needs a second
// provider in the same thread (E5). It is deliberately thin: it checks nothing about the request
// beyond recording it, because the point of E5 is what a turn from this provider leaves in the
// stored thread (reasoning with no signature) for the Anthropic wire to cope with later.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StubTurn {
  /** Streamed as delta.reasoning_content, the DeepSeek/LiteLLM convention the adapter reads. */
  reasoning?: string;
  text?: string;
  toolCalls?: { name: string; input: unknown }[];
}

export class OpenAiStub {
  readonly requests: unknown[] = [];
  private readonly queue: StubTurn[] = [];
  private server!: Server;
  /** Base URL to hand the adapter (OLLAMA_BASE_URL): ends in /v1, the adapter appends the path. */
  url = '';

  static async start(): Promise<OpenAiStub> {
    const stub = new OpenAiStub();
    stub.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { res.writeHead(404).end(); return; }
        stub.requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        const turn = stub.queue.shift();
        if (!turn) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: '[openaiStub] no scripted turn for this request' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (delta: object, finish: string | null = null) =>
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
        if (turn.reasoning) send({ reasoning_content: turn.reasoning });
        if (turn.text) send({ content: turn.text });
        (turn.toolCalls ?? []).forEach((c, index) => send({
          tool_calls: [{ index, id: `call_stub_${index}`, function: { name: c.name, arguments: JSON.stringify(c.input) } }],
        }));
        send({}, turn.toolCalls?.length ? 'tool_calls' : 'stop');
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((resolve) => stub.server.listen(0, '127.0.0.1', resolve));
    stub.url = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}/v1`;
    return stub;
  }

  script(...turns: StubTurn[]): this { this.queue.push(...turns); return this; }

  get pending(): number { return this.queue.length; }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
