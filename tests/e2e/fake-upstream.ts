/**
 * Fake OpenAI-compatible upstream for E2E: a loopback HTTP server that
 * answers /chat/completions with scripted SSE. It records every request
 * (model, messages, reasoning_effort, tool calls in the reply) so cases
 * can assert what MYOS actually sent, not just what the screen showed.
 *
 * Zero model cost. No real network egress.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';

export interface RequestRecord {
  model: string;
  messages: { role: string; content: unknown }[];
  reasoningEffort?: unknown;
  tools?: unknown;
  /** Raw parsed request body, so a test can assert the outbound output
   *  cap the budget guard forced onto the SDK's actual request. */
  body: Record<string, unknown>;
  at: number;
}

export interface ScriptEntry {
  /** ms to wait before the first byte */
  delayFirstByteMs?: number;
  /** plain text reply, streamed in chunks */
  text?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  /** text split points (defaults: whole text at once) */
  chunkSizes?: number[];
  /** ms to wait between text chunks (defaults: 20); a multi-block delayed
   *  stream needs a real per-chunk delay so mid-stream states are observable */
  chunkDelayMs?: number;
  /** emit a tool call instead of plain text */
  toolCall?: { name: string; arguments?: string };
  /** unused: the harness executes the tool and issues a new request, so the next script is the reply after a tool call */
  afterToolText?: string;
  /** final finish_reason for a text reply (default 'stop'; 'length' simulates a truncated answer) */
  finishReason?: string;
  /** hang forever (for timeout tests); caller closes */
  hang?: boolean;
  /** HTTP status instead of 200 (e.g. 403 region rejection) */
  status?: number;
  statusBody?: string;
}

export interface FakeUpstream {
  port: number;
  requests: RequestRecord[];
  /** timestamps (ms, mono) when each reply's last chunk was written */
  sentAt: number[];
  /**
   * Destroy live sockets and resolve once the server is fully closed.
   * Idempotent: later calls return the same promise. Closing a hung
   * (scripted `hang`) connection resolves instead of waiting forever.
   */
  close(): Promise<void>;
}

function chunk(model: string, delta: Record<string, unknown>, finish?: string | null, usage?: ScriptEntry['usage']): string {
  const body = {
    id: `chatcmpl-e2e`,
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    usage,
  };
  return `data: ${JSON.stringify(body)}\n\n`;
}

async function writeScript(res: ServerResponse, model: string, s: ScriptEntry, at: number[]): Promise<void> {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  if (s.hang) return;
  if (s.delayFirstByteMs) await wait(s.delayFirstByteMs);
  if (res.destroyed || res.writableEnded) return;
  if (s.toolCall) {
    const id = `call_${randomUUID().slice(0, 8)}`;
    // Public text (e.g. a purpose sentence) may precede the tool call in
    // the same response, as a real tool round does.
    if (s.text) {
      res.write(chunk(model, { role: 'assistant', content: '' }));
      const sizes = s.chunkSizes ?? [s.text.length];
      let pos = 0;
      for (const size of sizes) {
        const piece = s.text.slice(pos, pos + size);
        if (!piece) continue;
        res.write(chunk(model, { content: piece }));
        pos += size;
        await wait(s.chunkDelayMs ?? 20);
      }
      if (pos < s.text.length) res.write(chunk(model, { content: s.text.slice(pos) }));
    }
    res.write(chunk(model, { role: 'assistant', content: null, tool_calls: [{ index: 0, id, type: 'function', function: { name: s.toolCall.name, arguments: '' } }] }));
    const args = s.toolCall.arguments ?? '';
    if (args) res.write(chunk(model, { tool_calls: [{ index: 0, id, type: 'function', function: { arguments: args } }] }));
    res.write(chunk(model, {}, 'tool_calls'));
    at.push(Date.now());
    // End on tool_calls: a following `stop` finish would mark the turn
    // done and the harness would never execute the tool. The reply after
    // tool execution arrives as the next request's script.
  } else {
    const text = s.text ?? '';
    res.write(chunk(model, { role: 'assistant', content: '' }));
    const sizes = s.chunkSizes ?? [text.length];
    let pos = 0;
    for (const size of sizes) {
      const piece = text.slice(pos, pos + size);
      if (!piece) continue;
      res.write(chunk(model, { content: piece }));
      pos += size;
      await wait(s.chunkDelayMs ?? 20);
    }
    if (pos < text.length) res.write(chunk(model, { content: text.slice(pos) }));
    res.write(chunk(model, {}, s.finishReason ?? 'stop', s.usage));
    at.push(Date.now());
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

export type DynamicScriptHandler = (body: Record<string, unknown>, index: number) => ScriptEntry | Promise<ScriptEntry>;

export async function startFakeUpstream(scripts: ScriptEntry[], dynamic?: DynamicScriptHandler): Promise<FakeUpstream> {
  const requests: RequestRecord[] = [];
  const sentAt: number[] = [];
  let qi = 0;
  const sockets = new Set<Socket>();
  let closePromise: Promise<void> | undefined;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    if (!url.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found: ' + url, type: 'invalid_request_error' } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', async () => {
      let body: any = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {}
      requests.push({
        model: String(body.model ?? ''),
        messages: Array.isArray(body.messages) ? body.messages : [],
        reasoningEffort: body.reasoning_effort,
        tools: body.tools,
        body: body as Record<string, unknown>,
        at: Date.now(),
      });
      let script: ScriptEntry;
      if (dynamic) {
        const index = qi++;
        try {
          script = await dynamic(body as Record<string, unknown>, index);
        } catch (e) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String((e as Error)?.message ?? e), type: 'invalid_request_error' } }));
          return;
        }
      } else {
        // An unscripted request is a test bug or an app bug making extra
        // calls. It must be visible, never silently served by repeating
        // the last script: reply 500 and keep the record for assertions.
        if (qi >= scripts.length) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            error: {
              message: `unexpected extra request #${qi + 1}: no scripted reply (scripted ${scripts.length})`,
              type: 'invalid_request_error',
              code: 'unexpected_extra_request',
            },
          }));
          qi += 1;
          return;
        }
        script = scripts[qi]!;
        qi += 1;
      }
      if (script.status) {
        res.writeHead(script.status, { 'content-type': 'application/json' });
        res.end(script.statusBody ?? JSON.stringify({ error: { message: 'region unavailable', type: 'invalid_request_error', code: 'region_unavailable' } }));
        return;
      }
      writeScript(res, String(body.model ?? 'fake'), script, sentAt).catch(() => {
        try {
          res.end();
        } catch {}
      });
    });
  });
  server.on('connection', (sock: Socket) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    requests,
    sentAt,
    close() {
      closePromise ??= new Promise<void>((resolve) => {
        // server.close() alone waits for keep-alive and hung sockets;
        // destroying them makes cleanup prompt and reliable.
        for (const sock of sockets) sock.destroy();
        sockets.clear();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
      return closePromise;
    },
  };
}
