/**
 * Budget guard truly connected to the fullscreen CLI (offline only):
 * the tmux session launches with `--import scripts/trial-budget-guard.mjs`
 * (see MyosSession budgetGuard), so every fetch in the process shares
 * one session-local ledger. The upstream is the loopback fake; real
 * egress stays off (the child env carries no proxies/secrets, the
 * guard denies non-local hosts).
 *
 * Retry layer, stated accurately: the pi-ai OpenAI SDK client is built
 * with maxRetries: 0 (openai-completions.js) and MYOS sets no provider
 * maxRetries (harness settings carry only compaction, so pi-durable's
 * stream options leave it undefined and pi-ai's provider-retry wrapper
 * defaults to 0 too) — neither retries. The second request after the
 * 500 is pi-durable's generation retry instead: its default retry
 * policy (enabled, maxRetries 3, baseDelayMs 2000) re-issues the whole
 * request after a 2s backoff when the error text matches a retryable
 * pattern (500 / server error). The inter-request gap asserted below
 * (~2s, vs <=~0.5s for a provider-level retry) is the evidence.
 * Asserts: ledger count == upstream request count at every step, the
 * guard-forced outbound output cap on every recorded request, both
 * pre-charges kept after the 500 (failure not refunded), and that the
 * over-limit request surfaces an explicit request-limit failure.
 * Run: node --test tests/e2e/budget-guard.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { MyosSession, scriptedUpstream } from './driver.ts';

const TARGET = process.env.MYOS_E2E_TARGET ?? process.cwd();
const READY = (p: string) => p.includes('会话已就绪');
const PRICING = { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 2 };
function readLedger(s: MyosSession): any {
  return JSON.parse(readFileSync(s.budgetLedgerPath(), 'utf8'));
}

/** The outbound output cap the guard forced onto one recorded request. */
function outboundCap(req: { body: Record<string, unknown> }): number {
  const cap = req.body.max_tokens ?? req.body.max_completion_tokens;
  assert.equal(typeof cap, 'number', `guard must force an output cap, got ${JSON.stringify(req.body).slice(0, 200)}`);
  const n = cap as number;
  assert.ok(Number.isInteger(n) && n > 0 && n <= 167, `outbound cap must be in 1..167, got ${n}`);
  return n;
}

test('budget guard: durable retry and delegate share one ledger; over-limit fails as request-limit', async () => {
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const up = await scriptedUpstream([
    { status: 500, statusBody: JSON.stringify({ error: { message: 'server error', type: 'server_error' } }) },
    { text: '重试后回答-RETRY729', usage },
    { toolCall: { name: 'delegate', arguments: JSON.stringify({ task: 'Inspect README' }) } },
    { text: 'CHILD-729', usage },
    { text: 'PARENT-729', usage },
    { text: '第六次回答-SIX729', usage },
  ]);
  const s = new MyosSession({ target: TARGET, upstream: up, budgetGuard: { pricing: PRICING } });
  try {
    s.start();
    await s.waitFor(READY, 20000, 'MYOS ready screen');
    assert.equal(up.requests.length, 0, 'startup makes no upstream request');

    // 1) First request 500s; pi-durable's generation retry re-issues it
    //    after its 2s backoff. Both attempts counted, failure not refunded.
    s.submit('你好');
    await s.waitFor((p) => p.includes('重试后回答-RETRY729'), 25000, 'answer after durable retry');
    assert.equal(up.requests.length, 2, 'one failed attempt + one retry reached the upstream');
    const retryGapMs = up.requests[1]!.at - up.requests[0]!.at;
    assert.ok(retryGapMs >= 1500, `second request waited the durable 2s backoff (gap ${retryGapMs}ms); a provider/SDK retry would be <=~0.5s`);
    let ledger = readLedger(s);
    assert.equal(ledger.count, 2, 'the failed attempt and its retry share the ledger');
    assert.equal(ledger.reservedOutputTokens, 334, 'both 167-token pre-charges are kept: the failed attempt was not refunded');
    assert.ok(ledger.chargedMicroUsd > 0, 'both attempts were pre-charged');
    assert.equal(ledger.unknownOutputResponses, 1, 'the 500 response recorded unknown usage');
    assert.equal(ledger.actualOutputTokens, 5, 'the retried success recorded its reported usage');
    assert.deepEqual(up.requests.map(outboundCap), [167, 167], 'guard forced the cap on both retry fetches');

    // 2) Delegate child: parent + child + parent-follow-up all counted.
    s.submit('delegate');
    await s.waitFor((p) => p.includes('PARENT-729'), 25000, 'delegate result returned');
    assert.equal(up.requests.length, 5, 'parent, child and parent follow-up reached the upstream');
    assert.match(JSON.stringify(up.requests[3]!.messages), /Inspect README/, 'request 4 is the delegate child');
    ledger = readLedger(s);
    assert.equal(ledger.count, 5, 'delegate sub-request shares the same ledger');
    assert.deepEqual(up.requests.map(outboundCap), [167, 167, 167, 167, 166]);

    // 3) Sixth request fills the cap exactly.
    s.submit('你好');
    await s.waitFor((p) => p.includes('第六次回答-SIX729'), 25000, 'sixth answer');
    assert.equal(up.requests.length, 6);
    ledger = readLedger(s);
    assert.equal(ledger.count, 6);
    assert.equal(ledger.reservedOutputTokens, 1000, 'six fair slices sum to the 1000 cap');
    const chargedBefore = ledger.chargedMicroUsd;

    // 4) Over-limit: the guard denies the 7th request with request-limit.
    //    The denial surfaces only after durable exhausts its retries
    //    (2s+4s+8s backoff), so wait for the explicit failure text
    //    instead of sleeping and merely observing no upstream request.
    s.submit('你好');
    await s.waitFor(
      (p) => p.replace(/\s+/g, ' ').includes('trial budget guard: request 7 exceeds the 6 request cap (request-limit)'),
      45000,
      'explicit request-limit failure for the 7th request',
    );
    assert.equal(up.requests.length, 6, 'the over-limit request never reached the upstream');
    ledger = readLedger(s);
    assert.equal(ledger.count, 6, 'the denied request was not pre-charged');
    assert.equal(ledger.chargedMicroUsd, chargedBefore, 'no charge for the denied request');
  } finally {
    await s.stop();
  }
});
