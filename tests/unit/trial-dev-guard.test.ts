/**
 * Offline development-trial budget guard (scripts/trial-dev-guard.mjs).
 * Every test uses a temp ledger and either a local loopback fake upstream
 * or an in-memory fake fetch. No credentials, no real network, no paid
 * model call. Covers the 0286 reproduction (7th HTTP request + >6000 output
 * allowed), independent per-request caps, conservative usage settlement and
 * release, retention on unknown/error/interrupted responses, in-process and
 * cross-process concurrency, the parent wrap-up reserve, round-vs-HTTP
 * accounting, and explicit config/old-ledger refusal.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// @ts-expect-error .mjs has no type declarations
import { DEV_TRIAL_DEFAULTS, devTrialOptionsFromEnv, installDevTrialGuard, readDevTrialLedger } from '../../scripts/trial-dev-guard.mjs';
import { enterDelegateChildIdentity, exitDelegateChildIdentity } from '../../src/harness/delegate-identity.ts';

const PRICING = { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 2 };
const GUARD_PATH = fileURLToPath(new URL('../../scripts/trial-dev-guard.mjs', import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function tmpLedgerPath() {
  return join(mkdtempSync(join(tmpdir(), 'tdg-')), 'dev-budget.json');
}

function guardOptions(ledgerPath: string, extra: any = {}) {
  const { limits, ...rest } = extra;
  return {
    ledgerPath,
    pricing: PRICING,
    maxCostMicroUsd: 1_000_000,
    rounds: 3,
    ...rest,
    limits: {
      parentTailMicroUsd: 0,
      maxInputBytesPerRequest: 200_000,
      taskMs: 60_000,
      ...(limits ?? {}),
    },
  };
}

function usage(prompt: number, completion: number) {
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function jsonReply(res: ServerResponse, obj: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function sseReply(res: ServerResponse, sse: string) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(sse);
}

function sseComplete(prompt: number, completion: number, finish = 'stop') {
  return 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }], usage: null }) + '\n\n'
    + 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: usage(prompt, completion) }) + '\n\n'
    + 'data: [DONE]\n\n';
}

type UpstreamHandler = (body: string, index: number, res: ServerResponse) => void | Promise<void>;

async function startUpstream(t: any, handler: UpstreamHandler) {
  const bodies: string[] = [];
  let hits = 0;
  const sockets = new Set<any>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits += 1;
      const body = Buffer.concat(chunks).toString('utf8');
      bodies.push(body);
      Promise.resolve(handler(body, hits - 1, res)).catch(() => {
        try { res.destroy(); } catch { /* server already closed */ }
      });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as any;
  t.after(async () => {
    for (const socket of sockets) socket.destroy?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    url: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    hits: () => hits,
    bodies: () => [...bodies],
  };
}

async function withGuard<T>(options: any, fn: (g: any) => Promise<T>): Promise<T> {
  const guard = installDevTrialGuard(options);
  try {
    return await fn(guard);
  } finally {
    guard.restore();
  }
}

function rejectsWithCode(promise: Promise<unknown>, code: string) {
  return assert.rejects(promise, (e: any) => {
    assert.equal(e.code, code, `expected ${code}, got ${e?.code}: ${e?.message ?? e}`);
    return true;
  });
}

test('explicit budget, ledger and rounds are required; version-1 old ledger is untouched', () => {
  const ledgerPath = tmpLedgerPath();
  assert.throws(
    () => installDevTrialGuard({ pricing: PRICING, maxCostMicroUsd: 1000, rounds: 1, limits: { parentTailMicroUsd: 0 } }),
    (e: any) => e.code === 'dev-ledger-required',
  );
  assert.throws(
    () => installDevTrialGuard({ ledgerPath, pricing: PRICING, rounds: 1, limits: { parentTailMicroUsd: 0 } }),
    (e: any) => e.code === 'dev-budget-required',
  );
  assert.throws(
    () => installDevTrialGuard({ ledgerPath, pricing: PRICING, maxCostMicroUsd: 1000, limits: { parentTailMicroUsd: 0 } }),
    (e: any) => e.code === 'dev-rounds-required',
  );
  assert.throws(
    () => installDevTrialGuard({ ledgerPath, pricing: PRICING, maxCostMicroUsd: 1000, rounds: 0 }),
    (e: any) => e.code === 'invalid-rounds',
  );
  assert.throws(
    () => installDevTrialGuard({ ledgerPath, maxCostMicroUsd: 1000, rounds: 1 }),
    (e: any) => e.code === 'unverified-pricing',
  );
  assert.equal(DEV_TRIAL_DEFAULTS.maxOutputTokensPerRequest, 128_000, '128k is the example runaway per-request ceiling');

  const oldPath = tmpLedgerPath();
  const oldText = JSON.stringify({
    version: 1, count: 6, chargedMicroUsd: 33600, reservedOutputTokens: 36000,
    actualOutputTokens: 6942, unknownOutputResponses: 0, createdAtMs: 1, updatedAtMs: 2, deadlineMs: 3,
  });
  writeFileSync(oldPath, oldText);
  assert.throws(() => readDevTrialLedger(oldPath), (e: any) => e.code === 'dev-ledger-old-account');
  assert.throws(
    () => installDevTrialGuard(guardOptions(oldPath)),
    (e: any) => e.code === 'dev-ledger-old-account',
  );
  assert.equal(readFileSync(oldPath, 'utf8'), oldText, 'the old strict ledger is never rewritten');
  assert.equal(existsSync(`${oldPath}.lock`), false, 'the old ledger is not even locked');
});

test('0286 reproduction: 7 HTTP requests and a >6000-token reviewer output are allowed, settled and released', async (t) => {
  let bigSeen = false;
  const up = await startUpstream(t, (body, index, res) => {
    const parsed = JSON.parse(body);
    assert.equal(parsed.max_completion_tokens, 16_000, 'the outbound cap must not be forced to 6000/167');
    if (index === 5) {
      bigSeen = true;
      sseReply(res, sseComplete(24, 6421));
    } else {
      jsonReply(res, { usage: usage(20, 200) });
    }
  });
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: 1_000_000,
    rounds: 3,
    limits: { parentTailMicroUsd: 0, maxInputBytesPerRequest: 20_000, taskMs: 120_000 },
  }), async (g: any) => {
    for (let i = 0; i < 7; i++) {
      const res = await g.fetch(up.url, {
        method: 'POST',
        body: JSON.stringify({
          messages: [{ role: 'user', content: `0286 round ${i + 1}` }],
          max_completion_tokens: 16_000,
        }),
      });
      assert.equal(res.status, 200, `request ${i + 1} was allowed`);
      const text = await res.text();
      if (i === 5) assert.match(text, /"completion_tokens":6421/);
      if (i === 5) {
        const mid = g.readLedger();
        assert.equal(mid.httpRequestCount, 6);
        assert.ok(mid.chargedMicroUsd < 6 * (16_000 * 2), 'prior settlements released the unused reservation');
        assert.ok(mid.releasedMicroUsd > 0);
        assert.equal(mid.settledResponses, 6);
      }
    }
  });
  assert.equal(bigSeen, true);
  assert.equal(up.hits(), 7, 'the parent 7th request reached the upstream');
  assert.equal(up.bodies().length, 7);
  const ledger = readDevTrialLedger(ledgerPath);
  assert.equal(ledger.roundsBudget, 3, 'rounds budget is recorded separately');
  assert.equal(ledger.httpRequestCount, 7, 'HTTP attempts are counted separately from rounds');
  assert.equal(ledger.settledResponses, 7);
  assert.equal(ledger.unknownOutputResponses, 0);
  assert.equal(ledger.errorResponses, 0);
  assert.equal(ledger.interruptedResponses, 0);
  assert.equal(ledger.actualOutputTokens, 5 * 200 + 6421 + 200);
  assert.equal(ledger.reservedOutputTokens, ledger.actualOutputTokens, 'only actual output stays reserved after settlement');
  assert.equal(ledger.releasedOutputTokens, 7 * 16_000 - ledger.actualOutputTokens);
  const actualPrompt = 6 * 20 + 24;
  const actualCost = actualPrompt * 1 + ledger.actualOutputTokens * 2;
  assert.equal(ledger.chargedMicroUsd, actualCost);
  assert.equal(ledger.spentMicroUsd, actualCost);
  assert.equal(ledger.releasedMicroUsd, 7 * (Buffer.byteLength(up.bodies()[0]!) + 32_000) - actualCost);
});

test('per-request output cap is independent: repeated smaller caps stay intact, missing caps get the 128k example, oversized caps clamp', async (t) => {
  const up = await startUpstream(t, (_body, _index, res) => {
    jsonReply(res, { usage: usage(10, 100) });
  });
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: 50_000_000,
    limits: { parentTailMicroUsd: 0, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
  }), async (g: any) => {
    const bodies = [
      JSON.stringify({ q: 'a', max_tokens: 1000 }),
      JSON.stringify({ q: 'a', max_tokens: 1000 }),
      JSON.stringify({ q: 'a', max_completion_tokens: 200_000 }),
      JSON.stringify({ q: 'a' }),
    ];
    for (const body of bodies) {
      const res = await g.fetch(up.url, { method: 'POST', body });
      assert.equal(res.status, 200);
      await res.text();
    }
    const sent = up.bodies().map((body) => JSON.parse(body));
    assert.deepEqual(sent.map((b) => b.max_tokens ?? b.max_completion_tokens), [1000, 1000, 128_000, 128_000]);
    assert.equal(sent[0].max_tokens, 1000, 'first smaller cap preserved');
    assert.equal(sent[1].max_tokens, 1000, 'second request keeps its own full cap, no cumulative slicing');
    assert.equal(sent[2].max_completion_tokens, 128_000, 'oversized cap clamped to the example runaway ceiling');
    assert.equal(sent[2].max_tokens, undefined);
    assert.equal(sent[3].max_tokens, 128_000, 'missing cap injected with the per-request ceiling');
  });
  const ledger = readDevTrialLedger(ledgerPath);
  assert.equal(ledger.httpRequestCount, 4);
  assert.equal(ledger.actualOutputTokens, 400);
  assert.equal(ledger.reservedOutputTokens, 400);
  assert.equal(ledger.releasedOutputTokens, 2 * 900 + 2 * 127_900);
  assert.equal(ledger.chargedMicroUsd, 4 * (10 * 1 + 100 * 2));
});

test('conservative settlement releases the difference and budgets by actual spend', async (t) => {
  const up = await startUpstream(t, (_body, _index, res) => {
    jsonReply(res, { usage: usage(5, 100) });
  });
  const body = JSON.stringify({ q: 'hi', max_tokens: 1000 });
  const estimate = Buffer.byteLength(body) * PRICING.inputUsdPerMillionTokens + 1000 * PRICING.outputUsdPerMillionTokens;
  const actual = 5 * PRICING.inputUsdPerMillionTokens + 100 * PRICING.outputUsdPerMillionTokens;
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: estimate + 4 * actual,
    limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 1000, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
  }), async (g: any) => {
    for (let i = 0; i < 5; i++) {
      const res = await g.fetch(up.url, { method: 'POST', body });
      assert.equal(res.status, 200, `request ${i + 1} fits the actual-spend budget`);
      await res.text();
      const ledger = g.readLedger();
      assert.equal(ledger.chargedMicroUsd, (i + 1) * actual);
      assert.equal(ledger.releasedMicroUsd, (i + 1) * (estimate - actual));
    }
  });
  const ledger = readDevTrialLedger(ledgerPath);
  assert.equal(ledger.httpRequestCount, 5);
  assert.equal(ledger.settledResponses, 5);
  assert.equal(ledger.chargedMicroUsd, 5 * actual);
  assert.equal(ledger.spentMicroUsd, 5 * actual);
  assert.equal(ledger.releasedMicroUsd, 5 * (estimate - actual));
  assert.equal(ledger.reservedOutputTokens, 500);
  assert.equal(ledger.releasedOutputTokens, 4500);
  assert.equal(ledger.actualOutputTokens, 500);
  assert.equal(ledger.actualInputTokens, 25);
});

test('budget regressions: invalid bodies/caps, oversized input and cost-limit deny before any upstream call or charge', async () => {
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return new Response(JSON.stringify({ usage: usage(1, 1) }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: 100,
    fetch: fake,
    limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 100, taskMs: 60_000 },
  }), async (g: any) => {
    await rejectsWithCode(g.fetch('http://127.0.0.1/x', { method: 'POST', body: JSON.stringify({ q: 'x'.repeat(200), max_tokens: 10 }) }), 'input-over-bound');
    await rejectsWithCode(g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{"n":2}' }), 'invalid-n');
    await rejectsWithCode(g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{"max_tokens":0}' }), 'invalid-max-tokens');
    await rejectsWithCode(g.fetch('http://127.0.0.1/x', { method: 'POST', body: 'not json' }), 'output-limit-unverifiable');
    await rejectsWithCode(g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{"q":"hi","max_tokens":100}' }), 'cost-limit');
    assert.equal(calls, 0, 'denied requests never reached the upstream');
    const ledger = g.readLedger();
    assert.equal(ledger.httpRequestCount, 0);
    assert.equal(ledger.chargedMicroUsd, 0);
    assert.equal(ledger.reservedOutputTokens, 0);
  });
});

test('a shared ledger refuses a mismatched explicit budget/rounds config without rewriting it', () => {
  const ledgerPath = tmpLedgerPath();
  const first = installDevTrialGuard(guardOptions(ledgerPath, { maxCostMicroUsd: 5000 }));
  first.restore();
  const before = readFileSync(ledgerPath, 'utf8');
  assert.throws(
    () => installDevTrialGuard(guardOptions(ledgerPath, { maxCostMicroUsd: 6000 })),
    (e: any) => e.code === 'dev-budget-mismatch',
  );
  assert.throws(
    () => installDevTrialGuard(guardOptions(ledgerPath, { maxCostMicroUsd: 5000, rounds: 5 })),
    (e: any) => e.code === 'dev-budget-mismatch',
  );
  assert.equal(readFileSync(ledgerPath, 'utf8'), before, 'mismatched installs leave the ledger untouched');
  const again = installDevTrialGuard(guardOptions(ledgerPath, { maxCostMicroUsd: 5000 }));
  again.restore();
});

test('unknown, incomplete and over-bound usage retains the full reservation', async (t) => {
  const cases: { name: string; reply: (res: ServerResponse) => void; counter: string }[] = [
    { name: 'missing usage', reply: (res) => jsonReply(res, { ok: true }), counter: 'unknownOutputResponses' },
    { name: 'incomplete usage', reply: (res) => jsonReply(res, { usage: { completion_tokens: 5 } }), counter: 'usageMismatchResponses' },
    { name: 'over-bound output usage', reply: (res) => jsonReply(res, { usage: usage(5, 101) }), counter: 'usageMismatchResponses' },
    { name: 'over-bound input usage', reply: (res) => jsonReply(res, { usage: usage(999, 5) }), counter: 'usageMismatchResponses' },
  ];
  for (const entry of cases) {
    const up = await startUpstream(t, (_body, _index, res) => entry.reply(res));
    const ledgerPath = tmpLedgerPath();
    const body = JSON.stringify({ q: 'retain', max_tokens: 100 });
    const estimate = Buffer.byteLength(body) * 1 + 100 * 2;
    await withGuard(guardOptions(ledgerPath, {
      maxCostMicroUsd: 100_000,
      limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
    }), async (g: any) => {
      const res = await g.fetch(up.url, { method: 'POST', body });
      await res.text();
      const ledger = g.readLedger();
      assert.equal(ledger[entry.counter], 1, entry.name);
      assert.equal(ledger.settledResponses, 0, entry.name);
      assert.equal(ledger.chargedMicroUsd, estimate, `${entry.name}: pre-charge retained`);
      assert.equal(ledger.reservedOutputTokens, 100, `${entry.name}: output reservation retained`);
      assert.equal(ledger.releasedMicroUsd, 0, entry.name);
      assert.equal(ledger.releasedOutputTokens, 0, entry.name);
    });
  }
});

test('HTTP errors, premature SSE closes, missing stream usage and timeouts all retain the reservation', async (t) => {
  const body = JSON.stringify({ q: 'retain', max_tokens: 100 });
  const estimate = Buffer.byteLength(body) * 1 + 100 * 2;
  const checkRetained = (ledger: any, counter: string, name: string) => {
    assert.equal(ledger[counter], 1, name);
    assert.equal(ledger.settledResponses, 0, name);
    assert.equal(ledger.chargedMicroUsd, estimate, `${name}: pre-charge retained`);
    assert.equal(ledger.reservedOutputTokens, 100, `${name}: reservation retained`);
    assert.equal(ledger.releasedMicroUsd, 0, name);
    assert.equal(ledger.releasedOutputTokens, 0, name);
  };

  {
    const up = await startUpstream(t, (_b, _i, res) => jsonReply(res, { usage: usage(5, 5) }, 500));
    const ledgerPath = tmpLedgerPath();
    await withGuard(guardOptions(ledgerPath, {
      maxCostMicroUsd: 100_000,
      limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
    }), async (g: any) => {
      const res = await g.fetch(up.url, { method: 'POST', body });
      assert.equal(res.status, 500);
      await res.text();
      checkRetained(g.readLedger(), 'errorResponses', 'HTTP 500 with usage');
    });
  }
  {
    const up = await startUpstream(t, (_b, _i, res) => {
      // Usage arrives, but the stream closes without [DONE] or finish_reason.
      sseReply(res, 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'cut' } }], usage: usage(5, 5) }) + '\n\n');
    });
    const ledgerPath = tmpLedgerPath();
    await withGuard(guardOptions(ledgerPath, {
      maxCostMicroUsd: 100_000,
      limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
    }), async (g: any) => {
      const res = await g.fetch(up.url, { method: 'POST', body });
      await res.text();
      checkRetained(g.readLedger(), 'interruptedResponses', 'premature SSE close with usage');
    });
  }
  {
    const up = await startUpstream(t, (_b, _i, res) => {
      sseReply(res, 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\n'
        + 'data: [DONE]\n\n');
    });
    const ledgerPath = tmpLedgerPath();
    await withGuard(guardOptions(ledgerPath, {
      maxCostMicroUsd: 100_000,
      limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
    }), async (g: any) => {
      const res = await g.fetch(up.url, { method: 'POST', body });
      await res.text();
      checkRetained(g.readLedger(), 'unknownOutputResponses', 'complete SSE without usage');
    });
  }
  {
    const up = await startUpstream(t, (_b, _i, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'part' } }], usage: usage(5, 5) }) + '\n\n');
      setTimeout(() => {
        try { res.socket?.destroy(); } catch { /* already gone */ }
      }, 10);
    });
    const ledgerPath = tmpLedgerPath();
    await withGuard(guardOptions(ledgerPath, {
      maxCostMicroUsd: 100_000,
      limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
    }), async (g: any) => {
      const res = await g.fetch(up.url, { method: 'POST', body });
      await assert.rejects(res.text());
      checkRetained(g.readLedger(), 'interruptedResponses', 'socket cut mid-SSE');
    });
  }
  {
    const up = await startUpstream(t, (_b, _i, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
      setTimeout(() => {
        try {
          res.end(JSON.stringify({ usage: usage(5, 5) }));
        } catch { /* client already aborted */ }
      }, 400);
    });
    const ledgerPath = tmpLedgerPath();
    await withGuard(guardOptions(ledgerPath, {
      maxCostMicroUsd: 100_000,
      limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 20_000, taskMs: 80 },
    }), async (g: any) => {
      await rejectsWithCode(g.fetch(up.url, { method: 'POST', body }), 'trial-timeout');
      checkRetained(g.readLedger(), 'interruptedResponses', 'slow body timeout');
    });
  }
});

test('rounds budget is distinct from HTTP request count; lenient protection allows the tail', async () => {
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return new Response(JSON.stringify({ usage: usage(1, 1) }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    rounds: 1,
    maxCostMicroUsd: 100_000,
    fetch: fake,
    limits: {
      requestsPerRound: 2,
      parentTailRequests: 1,
      maxOutputTokensPerRequest: 10,
      maxInputBytesPerRequest: 1000,
      parentTailMicroUsd: 0,
      taskMs: 60_000,
    },
  }), async (g: any) => {
    assert.equal(g.config.roundsBudget, 1);
    assert.equal(g.config.requestBaseLimit, 2, 'rounds and HTTP attempts are separate: base HTTP protection is rounds x requestsPerRound');
    assert.equal(g.config.requestLimit, 3, 'the parent tail adds a separate HTTP slot');
    for (let i = 0; i < 3; i++) {
      const res = await g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{"q":"hi","max_tokens":10}' });
      await res.text();
    }
    await assert.rejects(
      g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{"q":"hi","max_tokens":10}' }),
      (e: any) => {
        assert.equal(e.code, 'request-limit');
        assert.match(e.message, /HTTP request 4/);
        assert.match(e.message, /rounds and HTTP attempts are counted separately/);
        return true;
      },
    );
    assert.equal(calls, 3);
    const ledger = g.readLedger();
    assert.equal(ledger.roundsBudget, 1);
    assert.equal(ledger.httpRequestCount, 3);
    assert.equal(ledger.requestBaseLimit, 2);
    assert.equal(ledger.requestLimit, 3);
  });
});

function runDevChild(options: any, url: string, body: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'tdg-xproc-'));
  const childPath = join(dir, 'child.mjs');
  writeFileSync(childPath, [
    "const { installDevTrialGuard } = await import(process.env.GUARD_URL);",
    "const guard = installDevTrialGuard(JSON.parse(process.env.DEV_OPTIONS));",
    "try {",
    "  const res = await guard.fetch(process.env.TARGET, { method: 'POST', body: process.env.REQ_BODY });",
    "  await res.text();",
    "  console.log('status:' + res.status);",
    "} catch (e) {",
    "  console.log('code:' + (e.code ?? e.name));",
    "} finally {",
    "  guard.restore();",
    "}",
    '',
  ].join('\n'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childPath], {
      env: {
        ...process.env,
        PATH: process.env.PATH ?? '',
        GUARD_URL: pathToFileURL(GUARD_PATH).href,
        DEV_OPTIONS: JSON.stringify(options),
        TARGET: url,
        REQ_BODY: body,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: any) => { stdout += chunk; });
    child.stderr.on('data', (chunk: any) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code: any) => {
      if (code !== 0) reject(new Error(`child exited ${code}: ${stderr}`));
      else resolve(stdout);
    });
  });
}

test('cross-process children share one ledger without overspending and cannot consume the parent wrap-up reserve', async (t) => {
  const body = JSON.stringify({ q: 'concurrent', max_tokens: 10 });
  const estimate = Buffer.byteLength(body) * 1 + 10 * 2;
  const up = await startUpstream(t, async (_body, _index, res) => {
    await sleep(120);
    jsonReply(res, { usage: usage(5, 5) });
  });
  const ledgerPath = tmpLedgerPath();
  const options = guardOptions(ledgerPath, {
    maxCostMicroUsd: 3 * estimate,
    rounds: 1,
    limits: {
      maxOutputTokensPerRequest: 10,
      maxInputBytesPerRequest: 10_000,
      taskMs: 60_000,
      requestsPerRound: 10,
      parentTailRequests: 1,
      parentTailMicroUsd: estimate,
    },
  });
  await withGuard(options, async (g: any) => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => runDevChild(options, up.url, body)),
    );
    const ok = results.filter((r) => r.includes('status:200'));
    const reserved = results.filter((r) => r.includes('code:parent-tail-reserved'));
    assert.equal(ok.length, 2, results.join(' | '));
    assert.equal(reserved.length, 3, results.join(' | '));
    assert.equal(up.hits(), 2, 'only two child requests reached the upstream');
    let ledger = g.readLedger();
    assert.equal(ledger.httpRequestCount, 2);
    assert.ok(ledger.chargedMicroUsd <= options.maxCostMicroUsd, 'children never overspend the shared ledger');
    assert.equal(ledger.settledResponses, 2);
    assert.equal(ledger.chargedMicroUsd, 2 * (5 * 1 + 5 * 2), 'children settle to actual cost');

    const res = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(res.status, 200, 'the parent process may still spend its wrap-up reserve');
    await res.text();
    assert.equal(up.hits(), 3);
    ledger = g.readLedger();
    assert.equal(ledger.httpRequestCount, 3);
    assert.equal(ledger.settledResponses, 3);
    assert.equal(ledger.chargedMicroUsd, 3 * (5 * 1 + 5 * 2));
    assert.equal(ledger.spentMicroUsd, ledger.chargedMicroUsd);
  });
});

test('cross-process children cannot consume the reserved parent HTTP slot', async (t) => {
  const body = JSON.stringify({ q: 'slot', max_tokens: 10 });
  const up = await startUpstream(t, (_body, _index, res) => jsonReply(res, { usage: usage(1, 1) }));
  const ledgerPath = tmpLedgerPath();
  const options = guardOptions(ledgerPath, {
    maxCostMicroUsd: 100_000,
    rounds: 1,
    limits: {
      maxOutputTokensPerRequest: 10,
      maxInputBytesPerRequest: 10_000,
      taskMs: 60_000,
      requestsPerRound: 1,
      parentTailRequests: 1,
      parentTailMicroUsd: 0,
    },
  });
  await withGuard(options, async (g: any) => {
    const results = await Promise.all([
      runDevChild(options, up.url, body),
      runDevChild(options, up.url, body),
    ]);
    const ok = results.filter((r) => r.includes('status:200'));
    const reserved = results.filter((r) => r.includes('code:parent-tail-reserved'));
    assert.equal(ok.length, 1, results.join(' | '));
    assert.equal(reserved.length, 1, results.join(' | '));
    assert.equal(up.hits(), 1);
    assert.equal(g.readLedger().httpRequestCount, 1);
    const res = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(up.hits(), 2);
    assert.equal(g.readLedger().httpRequestCount, 2);
  });
});

function runPreloadedChild(target: string, extraEnv: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'tdg-preload-'));
  const childPath = join(dir, 'child.mjs');
  writeFileSync(childPath, [
    "try {",
    "  const res = await fetch(process.env.TARGET, { method: 'POST', body: '{\"q\":\"preload\",\"max_tokens\":10}' });",
    "  await res.text();",
    "  console.log('status:' + res.status);",
    "} catch (e) {",
    "  console.log('code:' + (e.code ?? e.name));",
    "}",
    '',
  ].join('\n'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', GUARD_PATH, childPath], {
      env: {
        ...process.env,
        PATH: process.env.PATH ?? '',
        TARGET: target,
        ...extraEnv,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: any) => { stdout += chunk; });
    child.stderr.on('data', (chunk: any) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status: any) => resolve({ status, stdout, stderr }));
  });
}

test('preload entry uses explicit env budget/ledger, stays loopback-only and fails fast without explicit settings', async (t) => {
  const up = await startUpstream(t, (_body, _index, res) => jsonReply(res, { usage: usage(5, 5) }));
  const ledgerPath = tmpLedgerPath();
  const env = {
    MYOS_DEV_TRIAL: '1',
    MYOS_DEV_TRIAL_LEDGER: ledgerPath,
    MYOS_DEV_TRIAL_PRICING_JSON: JSON.stringify(PRICING),
    MYOS_DEV_TRIAL_BUDGET_USD: '0.01',
    MYOS_DEV_TRIAL_ROUNDS: '2',
    MYOS_DEV_TRIAL_PARENT_TAIL_USD: '0',
  };
  const ok = await runPreloadedChild(up.url, env);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /status:200/);
  const ledger = readDevTrialLedger(ledgerPath);
  assert.equal(ledger.httpRequestCount, 1);
  assert.equal(ledger.settledResponses, 1);
  assert.equal(ledger.roundsBudget, 2);
  assert.equal(ledger.chargedMicroUsd, 5 * 1 + 5 * 2);

  const denied = await runPreloadedChild('http://example.com/x', { ...env, MYOS_DEV_TRIAL_LEDGER: tmpLedgerPath() });
  assert.equal(denied.status, 0, denied.stderr);
  assert.match(denied.stdout, /code:non-local-upstream/);

  const oldPath = tmpLedgerPath();
  const oldText = JSON.stringify({ version: 1, count: 6 });
  writeFileSync(oldPath, oldText);
  const missing = await runPreloadedChild(up.url, {
    MYOS_DEV_TRIAL: '1',
    MYOS_TRIAL_BUDGET_FILE: oldPath,
    MYOS_DEV_TRIAL_PRICING_JSON: JSON.stringify(PRICING),
    MYOS_DEV_TRIAL_BUDGET_USD: '0.01',
    MYOS_DEV_TRIAL_ROUNDS: '2',
  });
  assert.notEqual(missing.status, 0, 'explicit enable without a dev ledger fails at startup');
  assert.match(missing.stderr, /dev-ledger-required/);
  assert.equal(readFileSync(oldPath, 'utf8'), oldText, 'MYOS_TRIAL_BUDGET_FILE is never used as a fallback');
});

test('env option parser requires explicit ledger, pricing, budget and rounds', () => {
  assert.throws(
    () => devTrialOptionsFromEnv({}),
    (e: any) => e.code === 'dev-ledger-required',
  );
  const base = {
    MYOS_DEV_TRIAL_LEDGER: '/tmp/x.json',
    MYOS_DEV_TRIAL_PRICING_JSON: JSON.stringify(PRICING),
    MYOS_DEV_TRIAL_BUDGET_USD: '1',
    MYOS_DEV_TRIAL_ROUNDS: '3',
  };
  assert.throws(
    () => devTrialOptionsFromEnv({ ...base, MYOS_DEV_TRIAL_PRICING_JSON: '' }),
    (e: any) => e.code === 'unverified-pricing',
  );
  assert.throws(
    () => devTrialOptionsFromEnv({ ...base, MYOS_DEV_TRIAL_BUDGET_USD: '' }),
    (e: any) => e.code === 'dev-budget-required',
  );
  assert.throws(
    () => devTrialOptionsFromEnv({ ...base, MYOS_DEV_TRIAL_ROUNDS: '' }),
    (e: any) => e.code === 'dev-rounds-required',
  );
  assert.throws(
    () => devTrialOptionsFromEnv({ ...base, MYOS_DEV_TRIAL_ROUNDS: 'x' }),
    (e: any) => e.code === 'invalid-rounds',
  );
  const parsed = devTrialOptionsFromEnv({
    ...base,
    MYOS_DEV_TRIAL_MAX_OUTPUT_TOKENS_PER_REQUEST: '16000',
    MYOS_DEV_TRIAL_REQUESTS_PER_ROUND: '4',
    MYOS_DEV_TRIAL_PARENT_TAIL_REQUESTS: '2',
    MYOS_DEV_TRIAL_PARENT_TAIL_USD: '0.05',
  });
  assert.equal(parsed.rounds, 3);
  assert.equal(parsed.limits.maxOutputTokensPerRequest, 16_000);
  assert.equal(parsed.limits.requestsPerRound, 4);
  assert.equal(parsed.limits.parentTailRequests, 2);
  assert.equal(parsed.limits.parentTailMicroUsd, 50_000);
});

test('same-process delegate child cannot use the tail HTTP slot; the parent can, and the mark lifts after the child span', async (t) => {
  const up = await startUpstream(t, (_body, _index, res) => jsonReply(res, { usage: usage(5, 5) }));
  const body = JSON.stringify({ q: 'same-process', max_tokens: 10 });
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: 100_000,
    rounds: 1,
    limits: {
      maxOutputTokensPerRequest: 10,
      maxInputBytesPerRequest: 10_000,
      taskMs: 60_000,
      requestsPerRound: 1,
      parentTailRequests: 1,
      parentTailMicroUsd: 0,
    },
  }), async (g: any) => {
    const res = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(up.hits(), 1);

    // Same PID, verified delegate-child identity: the tail slot is refused
    // before the upstream is touched and before any count/charge is added.
    await rejectsWithCode(
      g.runAsDelegateChild(() => g.fetch(up.url, { method: 'POST', body })),
      'parent-tail-reserved',
    );
    assert.equal(up.hits(), 1, 'the denied child request never reached the upstream');
    assert.equal(g.readLedger().httpRequestCount, 1, 'the denied child request was not counted');

    // The enter/exit form (durable background spans) restricts identically.
    const handle = g.enterDelegateChild();
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body }), 'parent-tail-reserved');
    g.exitDelegateChild(handle);
    assert.equal(up.hits(), 1);

    // A mark minted by a different guard install does not restrict this
    // guard: only the guard's own token is honored, so a foreign child
    // mark cannot take parent rights away (or grant them).
    const otherLedgerPath = tmpLedgerPath();
    const other = installDevTrialGuard(guardOptions(otherLedgerPath, {
      maxCostMicroUsd: 100_000,
      rounds: 1,
      limits: { maxOutputTokensPerRequest: 10, maxInputBytesPerRequest: 10_000, taskMs: 60_000, parentTailMicroUsd: 0 },
    }));
    try {
      const res2 = await other.runAsDelegateChild(() => g.fetch(up.url, { method: 'POST', body }));
      assert.equal(res2.status, 200, 'a foreign child mark is not this guard\'s child identity');
      await res2.text();
    } finally {
      other.restore();
    }
    assert.equal(up.hits(), 2);
    assert.equal(g.readLedger().httpRequestCount, 2, 'the parent used the tail slot');
  });
  const ledger = readDevTrialLedger(ledgerPath);
  assert.equal(ledger.requestBaseLimit, 1);
  assert.equal(ledger.requestLimit, 2);
  assert.equal(ledger.settledResponses, 2);
});

test('same-process delegate child cannot use the tail money reserve while a parent request can', async (t) => {
  const body = JSON.stringify({ q: 'same-process-money', max_tokens: 10 });
  const estimate = Buffer.byteLength(body) * 1 + 10 * 2;
  const up = await startUpstream(t, async (_body, _index, res) => {
    await sleep(150);
    jsonReply(res, { usage: usage(5, 5) });
  });
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: 3 * estimate,
    rounds: 1,
    limits: {
      maxOutputTokensPerRequest: 10,
      maxInputBytesPerRequest: 10_000,
      taskMs: 60_000,
      requestsPerRound: 10,
      parentTailRequests: 1,
      parentTailMicroUsd: estimate,
    },
  }), async (g: any) => {
    // Two in-flight parent pre-charges fill the child spend cap exactly;
    // their estimates stay charged until the slow upstream settles them.
    const inflight = [
      g.fetch(up.url, { method: 'POST', body }),
      g.fetch(up.url, { method: 'POST', body }),
    ];
    for (let i = 0; i < 100 && g.readLedger().httpRequestCount < 2; i++) await sleep(10);
    assert.equal(g.readLedger().httpRequestCount, 2);
    assert.equal(g.readLedger().chargedMicroUsd, 2 * estimate);

    await rejectsWithCode(
      g.runAsDelegateChild(() => g.fetch(up.url, { method: 'POST', body })),
      'parent-tail-reserved',
    );
    assert.ok(up.hits() <= 2, 'the denied child request added no upstream hit beyond the two in-flight parent requests');

    // The parent may still pre-charge into its own tail money reserve.
    inflight.push(g.fetch(up.url, { method: 'POST', body }));
    const responses = await Promise.all(inflight);
    for (const res of responses) {
      assert.equal(res.status, 200);
      await res.text();
    }
    assert.equal(up.hits(), 3);
    const ledger = g.readLedger();
    assert.equal(ledger.httpRequestCount, 3);
    assert.equal(ledger.settledResponses, 3);
    assert.equal(ledger.chargedMicroUsd, 3 * (5 * 1 + 5 * 2), 'settlement releases down to actual usage');
  });
});

test('repeated installation keeps the active fetch paired with its child-identity hook and does not let a later restore remove it', async (t) => {
  const up = await startUpstream(t, (_body, _index, res) => jsonReply(res, { usage: usage(5, 5) }));
  const body = JSON.stringify({ q: 'repeat-install', max_tokens: 10 });
  const ledgerPath = tmpLedgerPath();
  const otherLedgerPath = tmpLedgerPath();
  const g = installDevTrialGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: 100_000,
    rounds: 1,
    limits: {
      maxOutputTokensPerRequest: 10,
      maxInputBytesPerRequest: 10_000,
      taskMs: 60_000,
      requestsPerRound: 1,
      parentTailRequests: 1,
      parentTailMicroUsd: 0,
    },
  }));
  let other: any;
  try {
    other = installDevTrialGuard(guardOptions(otherLedgerPath, {
      maxCostMicroUsd: 100_000,
      rounds: 1,
      limits: { maxOutputTokensPerRequest: 10, maxInputBytesPerRequest: 10_000, taskMs: 60_000, parentTailMicroUsd: 0 },
    }));
    assert.equal(globalThis.fetch, g.fetch, 'a repeated install keeps the already active guarded fetch');

    const first = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(first.status, 200);
    await first.text();
    assert.equal(up.hits(), 1);

    // The product helper reads the global hook. If the repeated install had
    // replaced the hook while keeping the old fetch, this child mark would
    // be invisible to g.fetch and the child would take the parent tail.
    enterDelegateChildIdentity('job-repeat-install');
    try {
      await rejectsWithCode(g.fetch(up.url, { method: 'POST', body }), 'parent-tail-reserved');
    } finally {
      exitDelegateChildIdentity('job-repeat-install');
    }
    assert.equal(up.hits(), 1, 'the marked child never reached the upstream');
    assert.equal(g.readLedger().httpRequestCount, 1);

    // Restoring the non-active install must not remove the active hook.
    other.restore();
    other = undefined;
    enterDelegateChildIdentity('job-repeat-install-after-restore');
    try {
      await rejectsWithCode(g.fetch(up.url, { method: 'POST', body }), 'parent-tail-reserved');
    } finally {
      exitDelegateChildIdentity('job-repeat-install-after-restore');
    }
    assert.equal(up.hits(), 1);

    const wrap = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(wrap.status, 200, 'the parent still uses the tail slot');
    await wrap.text();
    assert.equal(up.hits(), 2);
    const ledger = g.readLedger();
    assert.equal(ledger.httpRequestCount, 2);
    assert.equal(ledger.settledResponses, 2);
  } finally {
    other?.restore();
    g.restore();
  }
});

test('a child request queued on the ledger lock keeps its entry identity after the background mark exits', async (t) => {
  const body = JSON.stringify({ q: 'queued-child', max_tokens: 10 });
  const estimate = Buffer.byteLength(body) * 1 + 10 * 2;
  const up = await startUpstream(t, (_body, _index, res) => jsonReply(res, { usage: usage(5, 5) }));
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: 2 * estimate,
    rounds: 1,
    limits: {
      maxOutputTokensPerRequest: 10,
      maxInputBytesPerRequest: 10_000,
      taskMs: 60_000,
      requestsPerRound: 10,
      parentTailRequests: 1,
      parentTailMicroUsd: estimate,
    },
  }), async (g: any) => {
    const first = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(first.status, 200);
    await first.text();
    assert.equal(up.hits(), 1);
    const before = g.readLedger();
    const lockDir = `${ledgerPath}.lock`;
    mkdirSync(lockDir);
    try {
      enterDelegateChildIdentity('bg-queued-child');
      const pending = g.fetch(up.url, { method: 'POST', body }).then(
        () => ({ ok: true, err: undefined }),
        (err: any) => ({ ok: false, err }),
      );
      await sleep(30);
      assert.equal(up.hits(), 1, 'the queued request waits for the held ledger lock');
      // The terminal commit releases the background child mark while the
      // request is still queued behind the lock.
      exitDelegateChildIdentity('bg-queued-child');
      rmSync(lockDir, { recursive: true, force: true });
      const outcome = await pending;
      assert.equal(outcome.ok, false);
      assert.equal(outcome.err?.code, 'parent-tail-reserved', 'the entry child identity still loses the parent tail money reserve');
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
    assert.equal(up.hits(), 1, 'the denied queued child never reached the upstream');
    const mid = g.readLedger();
    assert.equal(mid.httpRequestCount, before.httpRequestCount);
    assert.equal(mid.chargedMicroUsd, before.chargedMicroUsd);
    assert.equal(mid.reservedOutputTokens, before.reservedOutputTokens);

    const wrap = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(wrap.status, 200, 'the parent wrap-up still has its tail money reserve');
    await wrap.text();
    assert.equal(up.hits(), 2);
    const ledger = g.readLedger();
    assert.equal(ledger.httpRequestCount, 2);
    assert.equal(ledger.settledResponses, 2);
  });
});

test('a background child cancelled while queued on the ledger lock rejects before lock acquisition, sends nothing and leaves the parent tail', async (t) => {
  const body = JSON.stringify({ q: 'queued-cancel', max_tokens: 10 });
  const up = await startUpstream(t, (_body, _index, res) => jsonReply(res, { usage: usage(5, 5) }));
  const ledgerPath = tmpLedgerPath();
  await withGuard(guardOptions(ledgerPath, {
    maxCostMicroUsd: 100_000,
    rounds: 1,
    limits: {
      maxOutputTokensPerRequest: 10,
      maxInputBytesPerRequest: 10_000,
      taskMs: 60_000,
      requestsPerRound: 1,
      parentTailRequests: 1,
      parentTailMicroUsd: 0,
    },
  }), async (g: any) => {
    const first = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(first.status, 200);
    await first.text();
    assert.equal(up.hits(), 1);
    const before = g.readLedger();
    const lockDir = `${ledgerPath}.lock`;
    mkdirSync(lockDir);
    const ctl = new AbortController();
    try {
      enterDelegateChildIdentity('bg-cancel-queued');
      const pending = g.fetch(up.url, { method: 'POST', body, signal: ctl.signal }).then(
        () => ({ ok: true, err: undefined }),
        (err: any) => ({ ok: false, err }),
      );
      await sleep(30);
      assert.equal(up.hits(), 1, 'the pending request is still queued behind the ledger lock');
      // Cancel while queued; the terminal commit also releases the background mark.
      ctl.abort();
      exitDelegateChildIdentity('bg-cancel-queued');
      const outcome: any = await Promise.race([
        pending,
        sleep(500).then(() => ({ ok: false, err: new Error('still waiting for the held ledger lock after cancellation') })),
      ]);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.err?.name, 'AbortError', `a cancelled queued request rejects as interrupted, got ${outcome.err?.message ?? outcome.err}`);
      assert.equal(existsSync(lockDir), true, 'the cancelled request never acquired the held ledger lock');
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
    assert.equal(up.hits(), 1, 'the cancelled request sent nothing to the upstream');
    const mid = g.readLedger();
    assert.equal(mid.httpRequestCount, before.httpRequestCount, 'the cancelled request was not counted');
    assert.equal(mid.chargedMicroUsd, before.chargedMicroUsd);
    assert.equal(mid.reservedOutputTokens, before.reservedOutputTokens);
    assert.equal(mid.interruptedResponses, 0, 'nothing was attempted, so no response category is recorded');

    const wrap = await g.fetch(up.url, { method: 'POST', body });
    assert.equal(wrap.status, 200, 'the parent still finishes on the tail HTTP slot');
    await wrap.text();
    assert.equal(up.hits(), 2);
    const ledger = g.readLedger();
    assert.equal(ledger.httpRequestCount, 2);
    assert.equal(ledger.settledResponses, 2);
  });
});

test('SSE error payloads retain the full pre-charge even after usage and a completion signal', async (t) => {
  const body = JSON.stringify({ q: 'sse-error', max_tokens: 100 });
  const estimate = Buffer.byteLength(body) * 1 + 100 * 2;
  const errChunk = 'data: ' + JSON.stringify({ error: { message: 'boom', type: 'server_error' } }) + '\n\n';
  const completeChunk = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: usage(5, 5) }) + '\n\n';
  const cases: { name: string; sse: string; status?: number }[] = [
    { name: 'error after usage and completion, then DONE and a clean close', sse: completeChunk + errChunk + 'data: [DONE]\n\n' },
    { name: 'error before usage and completion', sse: errChunk + completeChunk + 'data: [DONE]\n\n' },
    { name: 'event: error after usage and completion', sse: completeChunk + 'event: error\n' + errChunk + 'data: [DONE]\n\n' },
  ];
  for (const entry of cases) {
    const up = await startUpstream(t, (_b, _i, res) => sseReply(res, entry.sse));
    const ledgerPath = tmpLedgerPath();
    await withGuard(guardOptions(ledgerPath, {
      maxCostMicroUsd: 100_000,
      limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
    }), async (g: any) => {
      const res = await g.fetch(up.url, { method: 'POST', body });
      assert.equal(res.status, 200, entry.name);
      await res.text();
      const ledger = g.readLedger();
      assert.equal(ledger.errorResponses, 1, entry.name);
      assert.equal(ledger.settledResponses, 0, entry.name);
      assert.equal(ledger.chargedMicroUsd, estimate, `${entry.name}: pre-charge retained`);
      assert.equal(ledger.reservedOutputTokens, 100, `${entry.name}: reservation retained`);
      assert.equal(ledger.releasedMicroUsd, 0, entry.name);
      assert.equal(ledger.releasedOutputTokens, 0, entry.name);
    });
  }
  {
    // A non-streaming JSON error with complete usage retains identically.
    const up = await startUpstream(t, (_b, _i, res) => jsonReply(res, { error: { message: 'boom' }, usage: usage(5, 5) }));
    const ledgerPath = tmpLedgerPath();
    await withGuard(guardOptions(ledgerPath, {
      maxCostMicroUsd: 100_000,
      limits: { parentTailMicroUsd: 0, maxOutputTokensPerRequest: 100, maxInputBytesPerRequest: 20_000, taskMs: 60_000 },
    }), async (g: any) => {
      const res = await g.fetch(up.url, { method: 'POST', body });
      await res.text();
      const ledger = g.readLedger();
      assert.equal(ledger.errorResponses, 1, 'JSON error with usage');
      assert.equal(ledger.settledResponses, 0, 'JSON error with usage');
      assert.equal(ledger.chargedMicroUsd, estimate, 'JSON error with usage: pre-charge retained');
      assert.equal(ledger.reservedOutputTokens, 100);
    });
  }
});

test('money authorization rejects conflicting, over-precision and non-safe-integer amounts without rounding up', () => {
  const ledgerPath = tmpLedgerPath();
  const base = { ledgerPath, pricing: PRICING, rounds: 1, limits: { parentTailMicroUsd: 0 } };
  const throwsCode = (options: any, code: string) => assert.throws(
    () => installDevTrialGuard(options),
    (e: any) => e.code === code,
    `expected ${code}`,
  );
  // Conflicting amount parameters: both forms together are ambiguous.
  throwsCode({ ...base, budgetUsd: 1, maxCostMicroUsd: 1_000_000 }, 'invalid-budget');
  // Over-precision USD amounts are rejected, never rounded up: 0.0000001 USD
  // would previously ceil to 1 micro-USD, i.e. 10x the stated authorization.
  throwsCode({ ...base, budgetUsd: 0.1234567 }, 'invalid-budget');
  throwsCode({ ...base, budgetUsd: '0.0000001' }, 'invalid-budget');
  throwsCode({ ...base, budgetUsd: 0.0000005 }, 'invalid-budget');
  throwsCode({ ...base, budgetUsd: 1e-7 }, 'invalid-budget');
  throwsCode({ ...base, budgetUsd: 0.1 + 0.2 }, 'invalid-budget');
  throwsCode({ ...base, budgetUsd: 'not-a-number' }, 'invalid-budget');
  throwsCode({ ...base, budgetUsd: 0 }, 'invalid-budget');
  throwsCode({ ...base, budgetUsd: -1 }, 'invalid-budget');
  // Non-safe integers are rejected for every integer amount/limit field.
  throwsCode({ ...base, maxCostMicroUsd: Number.MAX_SAFE_INTEGER + 1 }, 'invalid-budget');
  throwsCode({ ...base, maxCostMicroUsd: 1_000_000, rounds: Number.MAX_SAFE_INTEGER + 1 }, 'invalid-rounds');
  throwsCode({ ...base, maxCostMicroUsd: 1_000_000, limits: { parentTailMicroUsd: Number.MAX_SAFE_INTEGER + 1 } }, 'invalid-limits');
  throwsCode({ ...base, maxCostMicroUsd: 1_000_000, limits: { maxOutputTokensPerRequest: Number.MAX_SAFE_INTEGER + 1 } }, 'invalid-limits');
  throwsCode({ ...base, maxCostMicroUsd: 1_000_000, limits: { requestsPerRound: 1.5 } }, 'invalid-limits');
  assert.equal(existsSync(ledgerPath), false, 'rejected amounts never create a ledger');

  // Exact whole-micro amounts still convert exactly, with no rounding up.
  const exact = [
    { budgetUsd: '1.00', micro: 1_000_000 },
    { budgetUsd: 2.5, micro: 2_500_000 },
    { budgetUsd: '0.000001', micro: 1 },
    { budgetUsd: 0.01, micro: 10_000 },
  ];
  for (const entry of exact) {
    const path = tmpLedgerPath();
    const g = installDevTrialGuard({ ledgerPath: path, pricing: PRICING, rounds: 1, budgetUsd: entry.budgetUsd, limits: { parentTailMicroUsd: 0 } });
    try {
      assert.equal(g.config.budgetMicroUsd, entry.micro, `budgetUsd ${String(entry.budgetUsd)} converts exactly`);
    } finally {
      g.restore();
    }
  }

  // The env parser applies the same exactness to the budget and the tail.
  const envBase = {
    MYOS_DEV_TRIAL_LEDGER: '/tmp/x.json',
    MYOS_DEV_TRIAL_PRICING_JSON: JSON.stringify(PRICING),
    MYOS_DEV_TRIAL_BUDGET_USD: '1',
    MYOS_DEV_TRIAL_ROUNDS: '3',
  };
  assert.throws(
    () => devTrialOptionsFromEnv({ ...envBase, MYOS_DEV_TRIAL_BUDGET_USD: '0.1234567' }),
    (e: any) => e.code === 'invalid-budget',
  );
  assert.throws(
    () => devTrialOptionsFromEnv({ ...envBase, MYOS_DEV_TRIAL_PARENT_TAIL_USD: '0.1234567' }),
    (e: any) => e.code === 'invalid-limits',
  );
  assert.equal(devTrialOptionsFromEnv({ ...envBase, MYOS_DEV_TRIAL_BUDGET_USD: '1.00' }).budgetUsd, '1.00', 'the raw decimal text reaches the exact conversion');
});
