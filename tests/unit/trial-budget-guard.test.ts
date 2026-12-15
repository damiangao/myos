/**
 * Offline trial budget guard (scripts/trial-budget-guard.mjs): every test
 * runs against a local fake upstream or a mock fetch. No credentials, no
 * real network, no real-model call. Each test uses its own ledger file so
 * the persistent budget, the pre-charge and the caps are observed as
 * measured, including the concurrency (in-process and cross-process),
 * restart, shared-deadline, timeout (headers and slow body), SSE usage,
 * missing-price, over-USD-1 and retry cases.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// @ts-expect-error .mjs has no type declarations
import { installTrialBudgetGuard, readTrialBudgetLedger, TrialBudgetError, TRIAL_BUDGET_LIMITS } from '../../scripts/trial-budget-guard.mjs';

const PRICING = { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 2 };

function tmpLedgerPath() {
  return join(mkdtempSync(join(tmpdir(), 'tbg-')), 'budget.json');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Local fake upstream on 127.0.0.1; counts hits and answers with usage. */
async function fakeUpstream(t: any, opts: { delayMs?: number; bodyDelayMs?: number; outputTokens?: number; sse?: string } = {}) {
  let hits = 0;
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    hits += 1;
    const chunks: any[] = [];
    req.on('data', (chunk: any) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      const usageBody = JSON.stringify({ ok: true, usage: { output_tokens: opts.outputTokens ?? 5 } });
      const respond = () => {
        if (opts.sse !== undefined) {
          res.setHeader('content-type', 'text/event-stream');
          res.end(opts.sse);
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(usageBody);
      };
      if (opts.bodyDelayMs) {
        // Headers go out immediately; the body is withheld afterwards.
        res.writeHead(200, { 'content-type': 'application/json' });
        res.flushHeaders();
        setTimeout(() => res.end(usageBody), opts.bodyDelayMs);
      } else if (opts.delayMs) {
        setTimeout(respond, opts.delayMs);
      } else {
        respond();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as any;
  t.after(async () => {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    url: `http://127.0.0.1:${address.port}/x`,
    hits: () => hits,
    bodies: () => [...bodies],
    lastBody: () => bodies[bodies.length - 1],
  };
}

async function withGuard<T>(options: any, fn: (g: any) => Promise<T>): Promise<T> {
  const guard = installTrialBudgetGuard(options);
  try {
    return await fn(guard);
  } finally {
    guard.restore();
  }
}

async function rejectsWithCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (e: any) => {
    assert.ok(e instanceof TrialBudgetError, `expected TrialBudgetError, got ${String(e)}`);
    assert.equal(e.code, code);
    return true;
  });
}

/** A JSON body of exactly `size` bytes carrying max_tokens 167. */
function jsonBodyOfSize(size: number) {
  const base = JSON.stringify({ d: '', max_tokens: 167 });
  const body = JSON.stringify({ d: 'x'.repeat(size - base.length), max_tokens: 167 });
  assert.equal(Buffer.byteLength(body), size);
  return body;
}

test('allows a local fake upstream and records count, pre-charge and actual output', async (t) => {
  const up = await fakeUpstream(t, { outputTokens: 7 });
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    const res = await g.fetch(up.url, { method: 'POST', body: '{"q":"hi"}' });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(up.hits(), 1);
    const ledger = g.readLedger();
    assert.equal(ledger.count, 1);
    assert.ok(ledger.chargedMicroUsd > 0, 'the worst-case estimate is pre-charged');
    assert.equal(ledger.actualOutputTokens, 7);
    assert.equal(ledger.unknownOutputResponses, 0);
    assert.equal(ledger.reservedOutputTokens, Math.ceil(TRIAL_BUDGET_LIMITS.maxOutputTokens / TRIAL_BUDGET_LIMITS.maxRequests));
  });
  assert.equal(readTrialBudgetLedger(ledgerPath).count, 1);
});

test('initialized ledger deleted mid-run is not recreated and later sends are denied', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    assert.ok(existsSync(ledgerPath), 'first install initializes the ledger before any send');
    await (await g.fetch(up.url, { method: 'POST', body: '{}' })).text();
    assert.equal(up.hits(), 1);
    rmSync(ledgerPath, { force: true });
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{}' }), 'budget-ledger-missing');
    assert.equal(up.hits(), 1, 'a request after the initialized ledger vanished never reached the upstream');
    assert.equal(existsSync(ledgerPath), false, 'the missing initialized ledger is not recreated by pre-charge');
  });
});

test('input estimate uses one token per byte, not bytes/4', async () => {
  const ledgerPath = tmpLedgerPath();
  const body = '{"q":"éééé","max_tokens":10}';
  const underlying = async () => new Response(JSON.stringify({ usage: { output_tokens: 1 } }), { status: 200 });
  await withGuard({ ledgerPath, pricing: PRICING, fetch: underlying }, async (g: any) => {
    const res = await g.fetch('http://127.0.0.1/x', { method: 'POST', body });
    await res.text();
    const expected = Buffer.byteLength(body) * PRICING.inputUsdPerMillionTokens + 10 * PRICING.outputUsdPerMillionTokens;
    assert.equal(g.readLedger().chargedMicroUsd, Math.ceil(expected), 'every byte is charged as one input token');
  });
});

test('input estimate: a body that bytes/4 would pass is denied at the byte bound', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  const pricing = { inputUsdPerMillionTokens: 50, outputUsdPerMillionTokens: 0.01 };
  await withGuard({ ledgerPath, pricing }, async (g: any) => {
    await rejectsWithCode(
      g.fetch(up.url, { method: 'POST', body: jsonBodyOfSize(TRIAL_BUDGET_LIMITS.maxInputBytesPerRequest) }),
      'cost-limit',
    );
    assert.equal(up.hits(), 0);
    assert.equal(g.readLedger().count, 0);
  });
});

test('forces the outbound max_tokens or max_completion_tokens cap', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    await (await g.fetch(up.url, { method: 'POST', body: '{}' })).text();
    assert.equal(JSON.parse(up.lastBody()).max_tokens, 167, 'a missing cap is injected into the actual outbound body');
    await (await g.fetch(up.url, { method: 'POST', body: '{"max_tokens":9999}' })).text();
    assert.equal(JSON.parse(up.lastBody()).max_tokens, 167, 'an oversized cap is clamped to the allowance');
    await (await g.fetch(up.url, { method: 'POST', body: '{"max_completion_tokens":50}' })).text();
    const third = JSON.parse(up.lastBody());
    assert.equal(third.max_completion_tokens, 50, 'an existing smaller completion cap is kept');
    assert.equal(third.max_tokens, undefined);
    assert.equal(g.readLedger().reservedOutputTokens, 167 + 167 + 50, 'only the forced outbound cap is reserved');
  });
});

test('denies n other than 1, which would multiply the output cap', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{"n":2}' }), 'invalid-n');
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{"n":0}' }), 'invalid-n');
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{"n":"1"}' }), 'invalid-n');
    assert.equal(up.hits(), 0, 'multi-completion requests never reached the upstream');
    assert.equal(g.readLedger().count, 0, 'denied requests are not pre-charged');
    const res = await g.fetch(up.url, { method: 'POST', body: '{"n":1}' });
    await res.text();
    assert.equal(up.hits(), 1, 'n=1 is allowed');
    assert.equal(g.readLedger().count, 1);
  });
});

test('denies bodies whose output cap cannot be verified', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: 'not json' }), 'output-limit-unverifiable');
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{"max_tokens":0}' }), 'invalid-max-tokens');
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{"max_tokens":"167"}' }), 'invalid-max-tokens');
    assert.equal(up.hits(), 0);
    assert.equal(g.readLedger().count, 0);
  });
});

test('six requests: the forced outbound caps sum to exactly 1000 reserved tokens', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    for (let i = 0; i < 6; i++) {
      await (await g.fetch(up.url, { method: 'POST', body: '{}' })).text();
    }
    const caps = up.bodies().map((b: string) => JSON.parse(b).max_tokens);
    assert.deepEqual(caps, [167, 167, 167, 167, 166, 166]);
    assert.equal(caps.reduce((a: number, b: number) => a + b, 0), 1000);
    assert.equal(g.readLedger().reservedOutputTokens, 1000);
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{}' }), 'request-limit');
    assert.equal(up.hits(), 6);
  });
});

test('SSE: usage is parsed from the stream and the body passes through intact', async (t) => {
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'
    + 'data: {"choices":[],"usage":{"completion_tokens":42}}\n\n'
    + 'data: [DONE]\n\n';
  const up = await fakeUpstream(t, { sse });
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    const res = await g.fetch(up.url, { method: 'POST', body: '{"stream":true}' });
    assert.equal(await res.text(), sse, 'no stream chunk is dropped');
    const ledger = g.readLedger();
    assert.equal(ledger.actualOutputTokens, 42);
    assert.equal(ledger.unknownOutputResponses, 0);
  });
});

test('SSE without usage is counted as unknown, never as zero output', async (t) => {
  const sse = 'data: {"choices":[]}\n\ndata: [DONE]\n\n';
  const up = await fakeUpstream(t, { sse });
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    const res = await g.fetch(up.url, { method: 'POST', body: '{"stream":true}' });
    assert.equal(await res.text(), sse);
    const ledger = g.readLedger();
    assert.equal(ledger.actualOutputTokens, 0);
    assert.equal(ledger.unknownOutputResponses, 1, 'unknown usage is distinguishable from a reported zero');
    assert.equal(ledger.reservedOutputTokens, 167, 'the reservation still covers the unknown output');
  });
});

test('denies every request when pricing is missing, upstream never reached', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath }, async (g: any) => {
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{}' }), 'unverified-pricing');
    assert.equal(up.hits(), 0);
    assert.equal(g.readLedger().count, 0, 'a denied request is not pre-charged');
  });
});

test('denies pricing with unknown extra cost fields', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard(
    { ledgerPath, pricing: { ...PRICING, setupFeeUsd: 1 } },
    async (g: any) => {
      await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{}' }), 'unverified-pricing');
      assert.equal(up.hits(), 0);
    },
  );
});

test('denies non-local upstreams even with verified pricing (real requests stay disabled)', async () => {
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    await rejectsWithCode(g.fetch('http://example.com/x', { method: 'POST', body: '{}' }), 'non-local-upstream');
    assert.equal(g.readLedger().count, 0);
  });
});

test('rejects redirects', async () => {
  const ledgerPath = tmpLedgerPath();
  const underlying = async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/elsewhere' } });
  await withGuard({ ledgerPath, pricing: PRICING, fetch: underlying }, async (g: any) => {
    await rejectsWithCode(g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{}' }), 'redirect-rejected');
    assert.equal(g.readLedger().count, 1, 'the attempt was pre-charged before the redirect was seen');
  });
});

test('concurrency: 7 parallel attempts, only 6 are reserved and the 7th is denied', async (t) => {
  const up = await fakeUpstream(t, { delayMs: 30 });
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    const results = await Promise.allSettled(
      Array.from({ length: 7 }, () => g.fetch(up.url, { method: 'POST', body: '{}' })),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 6);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0] as any).reason.code, 'request-limit');
    assert.equal(up.hits(), 6, 'the denied 7th request never reached the upstream');
    assert.equal(g.readLedger().count, 6);
  });
});

const GUARD_PATH = fileURLToPath(new URL('../../scripts/trial-budget-guard.mjs', import.meta.url));

function runChildOnce(url: string, ledgerPath: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'tbg-xproc-'));
  const childPath = join(dir, 'child.mjs');
  writeFileSync(childPath, [
    "const { installTrialBudgetGuard } = await import(process.env.GUARD_URL);",
    "const guard = installTrialBudgetGuard({ ledgerPath: process.env.LEDGER, pricing: JSON.parse(process.env.PRICING) });",
    "try {",
    "  const res = await guard.fetch(process.env.TARGET, { method: 'POST', body: '{}' });",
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
        LEDGER: ledgerPath,
        PRICING: JSON.stringify(PRICING),
        TARGET: url,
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

test('cross-process concurrency: 7 processes on one ledger, only 6 reach the upstream', async (t) => {
  const up = await fakeUpstream(t, { delayMs: 50 });
  const ledgerPath = tmpLedgerPath();
  const outputs = await Promise.all(
    Array.from({ length: 7 }, () => runChildOnce(up.url, ledgerPath)),
  );
  const ok = outputs.filter((o) => o.includes('status:200'));
  const denied = outputs.filter((o) => o.includes('code:request-limit'));
  assert.equal(ok.length, 6, outputs.join(' | '));
  assert.equal(denied.length, 1, outputs.join(' | '));
  assert.equal(up.hits(), 6);
  const ledger = readTrialBudgetLedger(ledgerPath);
  assert.equal(ledger.count, 6);
  assert.equal(ledger.reservedOutputTokens, 1000);
});

test('restart: the persistent budget survives new guard instances on the same ledger file', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    await (await g.fetch(up.url, { method: 'POST', body: '{}' })).text();
    await (await g.fetch(up.url, { method: 'POST', body: '{}' })).text();
  });
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    assert.equal(g.readLedger().count, 2, 'count is restored from disk after restart');
    for (let i = 0; i < 4; i++) await (await g.fetch(up.url, { method: 'POST', body: '{}' })).text();
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{}' }), 'request-limit');
    assert.equal(g.readLedger().count, 6);
  });
  assert.equal(up.hits(), 6);
});

test('restart: a new instance cannot reset the shared deadline', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING, limits: { taskMs: 80 } }, async (g: any) => {
    await (await g.fetch(up.url, { method: 'POST', body: '{}' })).text();
  });
  await sleep(160);
  await withGuard({ ledgerPath, pricing: PRICING, limits: { taskMs: 80 } }, async (g: any) => {
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{}' }), 'trial-deadline-exceeded');
    assert.equal(up.hits(), 1, 'the restarted process sent nothing after the shared deadline');
    assert.equal(g.readLedger().count, 1);
  });
});

test('timeout: a slow upstream aborts and the pre-charge is kept (non-refundable)', async (t) => {
  const up = await fakeUpstream(t, { delayMs: 400 });
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING, limits: { taskMs: 100 } }, async (g: any) => {
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{}' }), 'trial-timeout');
    const ledger = g.readLedger();
    assert.equal(ledger.count, 1);
    assert.ok(ledger.chargedMicroUsd > 0, 'the timed-out attempt keeps its charge');
    assert.equal(up.hits(), 1);
  });
});

test('deadline after the ledger write: an expired request is never sent', async () => {
  const ledgerPath = tmpLedgerPath();
  let calls = 0;
  let hits = 0;
  const base = 1_000_000;
  // now() calls: install, entry check, pre-lock check, in-lock check are
  // before the deadline; the re-check after the ledger write is past it.
  const now = () => { calls += 1; return calls <= 4 ? base : base + 10_000; };
  const underlying = async () => {
    hits += 1;
    return new Response(JSON.stringify({ usage: { output_tokens: 1 } }), { status: 200 });
  };
  await withGuard({ ledgerPath, pricing: PRICING, fetch: underlying, now, limits: { taskMs: 1000 } }, async (g: any) => {
    await rejectsWithCode(g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{}' }), 'trial-deadline-exceeded');
    assert.equal(hits, 0, 'an already-expired request is never sent, despite the persisted pre-charge');
    assert.equal(g.readLedger().count, 1, 'the persisted pre-charge is kept, never refunded');
  });
});

test('deadline sampled for the timeout timer: the guard never sends after its own clock reports expiry', async () => {
  const ledgerPath = tmpLedgerPath();
  const base = 1_000_000;
  const deadlineMs = base + 1000;
  let calls = 0;
  let lastNow = base;
  let expiredSeenBeforeSend = false;
  let hits = 0;
  // The post-ledger sample is in time; only a second clock sample taken
  // for the timeout delay would report expiry. The guard must use one
  // sample for both, so it never sends after observing expiry.
  const now = () => { calls += 1; lastNow = calls <= 5 ? base : base + 10_000; return lastNow; };
  const underlying = async () => {
    hits += 1;
    expiredSeenBeforeSend = lastNow >= deadlineMs;
    return new Response(JSON.stringify({ usage: { output_tokens: 1 } }), { status: 200 });
  };
  await withGuard({ ledgerPath, pricing: PRICING, fetch: underlying, now, limits: { taskMs: 1000 } }, async (g: any) => {
    const res = await g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{}' });
    await res.text();
    assert.equal(hits, 1);
    assert.equal(expiredSeenBeforeSend, false, 'the request was sent only after the guard clock had already reported expiry (zero-delay timer path)');
  });
});

test('timeout: an unconsumed SSE body whose first read hangs is not a normal end', async () => {
  const ledgerPath = tmpLedgerPath();
  // A stream body that never enqueues: the guard's first pull hangs on
  // reader.read(), and cancelling the reader resolves that read as done
  // for ReadableStream bodies instead of rejecting it.
  const underlying = async () => new Response(
    new ReadableStream({ start() { /* never enqueues */ } }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  await withGuard({ ledgerPath, pricing: PRICING, fetch: underlying, limits: { taskMs: 100 } }, async (g: any) => {
    const res = await g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{"stream":true}' });
    // Deliberately do not consume the body before the deadline.
    await sleep(200);
    assert.equal(g.readLedger().unknownOutputResponses, 1, 'unknown usage is recorded at timeout even though the body was never consumed');
    await rejectsWithCode(res.text(), 'trial-timeout');
  });
});

test('timeout: an unconsumed SSE body records unknown usage at timeout and reading it errors', async (t) => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[]}\n\n');
    setTimeout(() => {
      try {
        res.end('data: {"choices":[],"usage":{"completion_tokens":9}}\n\ndata: [DONE]\n\n');
      } catch { /* client already gone */ }
    }, 400);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address() as any;
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING, limits: { taskMs: 100 } }, async (g: any) => {
    const res = await g.fetch(`http://127.0.0.1:${address.port}/x`, { method: 'POST', body: '{"stream":true}' });
    // Deliberately do not consume the body before the deadline.
    await sleep(200);
    let ledger = g.readLedger();
    assert.equal(ledger.count, 1);
    assert.equal(hits, 1);
    assert.equal(ledger.actualOutputTokens, 0);
    assert.equal(ledger.unknownOutputResponses, 1, 'unknown usage is recorded at timeout even though the body was never consumed');
    await rejectsWithCode(res.text(), 'trial-timeout');
    ledger = g.readLedger();
    assert.equal(ledger.unknownOutputResponses, 1, 'reading after the timeout does not record a second unknown');
  });
});

test('timeout: a body that arrives after the headers is aborted too', async (t) => {
  const up = await fakeUpstream(t, { bodyDelayMs: 400 });
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING, limits: { taskMs: 100 } }, async (g: any) => {
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body: '{}' }), 'trial-timeout');
    const ledger = g.readLedger();
    assert.equal(ledger.count, 1);
    assert.equal(up.hits(), 1);
    assert.equal(ledger.unknownOutputResponses, 1, 'the aborted body reported no usable usage');
  });
});

test('timeout: a slow SSE stream after the headers is aborted mid-body', async (t) => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[]}\n\n');
    setTimeout(() => {
      try {
        res.end('data: {"choices":[],"usage":{"completion_tokens":9}}\n\ndata: [DONE]\n\n');
      } catch { /* client already gone */ }
    }, 400);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address() as any;
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING, limits: { taskMs: 100 } }, async (g: any) => {
    const res = await g.fetch(`http://127.0.0.1:${address.port}/x`, { method: 'POST', body: '{"stream":true}' });
    await rejectsWithCode(res.text(), 'trial-timeout');
    const ledger = g.readLedger();
    assert.equal(ledger.count, 1);
    assert.equal(hits, 1);
    assert.equal(ledger.actualOutputTokens, 0, 'usage after the deadline was never counted');
    assert.equal(ledger.unknownOutputResponses, 1);
  });
});

test('cost limit: a pre-charge that would exceed USD 1.00 cumulative is denied before sending', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  const pricing = { inputUsdPerMillionTokens: 12, outputUsdPerMillionTokens: 0.01 };
  const body = jsonBodyOfSize(TRIAL_BUDGET_LIMITS.maxInputBytesPerRequest);
  await withGuard({ ledgerPath, pricing }, async (g: any) => {
    await (await g.fetch(up.url, { method: 'POST', body })).text();
    await (await g.fetch(up.url, { method: 'POST', body })).text();
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body }), 'cost-limit');
    assert.equal(up.hits(), 2, 'the over-budget request never reached the upstream');
    const ledger = g.readLedger();
    assert.equal(ledger.count, 2);
    assert.ok(ledger.chargedMicroUsd <= TRIAL_BUDGET_LIMITS.maxCostMicroUsd);
  });
});

test('retry: a failed attempt still counts, retries are not free', async () => {
  const ledgerPath = tmpLedgerPath();
  let calls = 0;
  const underlying = async () => {
    calls += 1;
    if (calls === 1) throw new Error('boom');
    return new Response(JSON.stringify({ ok: true, usage: { output_tokens: 1 } }), { status: 200 });
  };
  await withGuard({ ledgerPath, pricing: PRICING, fetch: underlying }, async (g: any) => {
    await assert.rejects(g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{}' }), /boom/);
    const res = await g.fetch('http://127.0.0.1/x', { method: 'POST', body: '{}' });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(calls, 2);
    assert.equal(g.readLedger().count, 2, 'failure plus retry consume 2 of the 6 requests');
  });
});

test('input bound: an oversized body is denied before sending', async (t) => {
  const up = await fakeUpstream(t);
  const ledgerPath = tmpLedgerPath();
  await withGuard({ ledgerPath, pricing: PRICING }, async (g: any) => {
    const body = jsonBodyOfSize(TRIAL_BUDGET_LIMITS.maxInputBytesPerRequest + 1);
    await rejectsWithCode(g.fetch(up.url, { method: 'POST', body }), 'input-over-bound');
    assert.equal(up.hits(), 0);
    assert.equal(g.readLedger().count, 0);
  });
});

function runPreloadedChild(t: any, extraEnv: Record<string, string>, expectStdout: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tbg-child-'));
  const ledgerPath = join(dir, 'budget.json');
  const childPath = join(dir, 'child.mjs');
  writeFileSync(childPath, [
    "import { createServer } from 'node:http';",
    "const server = createServer((_req, res) => {",
    "  res.setHeader('content-type', 'application/json');",
    "  res.end(JSON.stringify({ usage: { output_tokens: 3 } }));",
    "});",
    "await new Promise((r) => server.listen(0, '127.0.0.1', r));",
    "try {",
    "  const res = await fetch(`http://127.0.0.1:${server.address().port}/x`, { method: 'POST', body: '{}' });",
    "  console.log('status:' + res.status);",
    "} catch (e) {",
    "  console.log('code:' + (e.code ?? e.name));",
    "} finally {",
    "  server.close();",
    "}",
    '',
  ].join('\n'));
  const result = spawnSync(process.execPath, ['--import', GUARD_PATH, childPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: process.env.PATH ?? '',
      MYOS_TRIAL_GUARD: '1',
      MYOS_TRIAL_BUDGET_FILE: ledgerPath,
      MYOS_TRIAL_PRICING_JSON: '',
      ...extraEnv,
    },
  });
  t.diagnostic(result.stdout);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(expectStdout), `expected ${expectStdout} in ${result.stdout}`);
  return ledgerPath;
}

test('preload: --import with MYOS_TRIAL_GUARD=1 installs the guard on the trial process', async (t) => {
  const ledgerPath = runPreloadedChild(
    t,
    { MYOS_TRIAL_PRICING_JSON: JSON.stringify(PRICING) },
    'status:200',
  );
  assert.equal(readTrialBudgetLedger(ledgerPath).count, 1);
});

test('preload: without pricing the preloaded guard denies the request', async (t) => {
  const ledgerPath = runPreloadedChild(t, {}, 'code:unverified-pricing');
  assert.equal(readTrialBudgetLedger(ledgerPath).count, 0);
});
