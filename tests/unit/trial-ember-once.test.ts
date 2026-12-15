/**
 * Offline ember-once entry (scripts/trial-ember-once.mjs): every test
 * runs against a fake fetch. No credentials, no real network, no
 * real-model call. Covers the single-request cap, wrong-route / wrong
 * model / media rejection, on-disk ledger persistence across restart,
 * the full-context reserve, the timeout pre-charge, that the real
 * default myos payload (local function tools, tool_calls/tool
 * history) passes, that explicit preload without a ledger fails at
 * startup, and that the underlying budget guard still defaults to
 * loopback-only.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// @ts-expect-error .mjs has no type declarations
import { EMBER_CONTEXT_TOKENS, EMBER_MIN_CHARGE_MICRO_USD, EMBER_MODEL, EMBER_ONCE_URL, EMBER_PROVIDER_ONLY, EmberOnceError, installEmberOnceGuard, runEmberOnceGreeting } from '../../scripts/trial-ember-once.mjs';
// @ts-expect-error .mjs has no type declarations
import { installTrialBudgetGuard, readTrialBudgetLedger } from '../../scripts/trial-budget-guard.mjs';

const EMBER_PATH = fileURLToPath(new URL('../../scripts/trial-ember-once.mjs', import.meta.url));

function tmpLedgerPath() {
  return join(mkdtempSync(join(tmpdir(), 'ember-')), 'ledger.json');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fake upstream fetch: records bodies, answers with usage, never networks. */
function fakeFetch(opts: { hang?: boolean; delayMs?: number; status?: number; bodyText?: string; sse?: boolean } = {}) {
  let calls = 0;
  const bodies: string[] = [];
  const fn = async (_input: any, init: any) => {
    calls += 1;
    bodies.push(String(init?.body ?? ''));
    if (opts.hang) {
      await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    }
    if (opts.delayMs) await sleep(opts.delayMs);
    if (opts.sse) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"你"}}]}\n\n'
        + 'data: {"choices":[{"delta":{"content":"好"}}],"usage":{"prompt_tokens":10,"completion_tokens":7}}\n\n'
        + 'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (opts.status !== undefined && opts.status >= 400) {
      return new Response(opts.bodyText ?? 'SECRET-BODY-LEAK-CHECK', {
        status: opts.status,
        headers: { 'content-type': 'application/json', 'x-secret': 'SECRET-HEADER-LEAK-CHECK' },
      });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '你好，EMBER-TEST' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return Object.assign(fn, { calls: () => calls, bodies: () => [...bodies] });
}

async function withEmber(options: any, fn: (inst: any) => Promise<void>) {
  const inst = installEmberOnceGuard(options);
  try {
    await fn(inst);
  } finally {
    inst.restore();
  }
}

async function rejectsWithCode(promise: Promise<unknown>, code: string, ErrClass: any = EmberOnceError) {
  await assert.rejects(promise, (e: any) => {
    assert.ok(e instanceof ErrClass, `expected ${ErrClass.name}, got ${String(e)}`);
    assert.equal(e.code, code);
    return true;
  });
}

function greetingBody(extra: any = {}) {
  return JSON.stringify({
    model: EMBER_MODEL,
    messages: [{ role: 'user', content: '你好' }],
    ...extra,
  });
}

test('first greeting: forced provider/price/caps, local function tools kept and plugins removed, ledger on disk reserves full context', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch();
  await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
    const res = await inst.fetch(EMBER_ONCE_URL, {
      method: 'POST',
      body: greetingBody({
        tools: [{ type: 'function', function: { name: 'bash' } }],
        plugins: [{ id: 'x' }],
        provider: { only: ['evil'], allow_fallbacks: true },
        max_price: { prompt: '9', completion: '9', request: '9' },
        stream: true,
      }),
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(fake.calls(), 1);
    const sent = JSON.parse(fake.bodies()[0]!);
    assert.equal(sent.model, EMBER_MODEL);
    assert.deepEqual(EMBER_PROVIDER_ONLY, ['google-vertex/global', 'meta']);
    assert.deepEqual(sent.provider, { only: ['google-vertex/global', 'meta'], allow_fallbacks: false, max_price: { prompt: '0.1', completion: '0.5', request: '0' } });
    assert.equal(sent.max_price, undefined, 'OpenRouter ignores a top-level max_price; the cap lives in provider.max_price');
    assert.equal(sent.max_tokens, 1000);
    assert.equal(sent.stream, true, 'transport streaming is left to the caller; text policy is enforced above');
    assert.deepEqual(sent.tools, [{ type: 'function', function: { name: 'bash' } }], 'MYOS local function tools are kept');
    assert.equal(sent.plugins, undefined, 'no paid plugin can be requested');
    assert.equal(EMBER_CONTEXT_TOKENS, 1048576);
    const ledger = readTrialBudgetLedger(ledgerPath);
    assert.equal(ledger.count, 1);
    assert.equal(EMBER_MIN_CHARGE_MICRO_USD, 140000, 'pre-charge floor is USD 0.14, covering full context plus prompt cache');
    assert.ok(
      ledger.chargedMicroUsd >= EMBER_MIN_CHARGE_MICRO_USD,
      `full-context/cache reserve must be >= USD 0.14, got ${ledger.chargedMicroUsd} micro-USD`,
    );
    assert.equal(ledger.reservedOutputTokens, 1000);
    assert.equal(ledger.actualOutputTokens, 5);
  });
  assert.ok(existsSync(ledgerPath), 'ledger is persisted on disk');
});

test('real default myos payload passes: system/user, local function tools, reasoning, stream, capped output', async () => {
  // Shape captured offline from a default myos harness turn (pi-ai
  // openai-completions): 8 local function tools, reasoning effort low,
  // stream with usage, max_completion_tokens 16000. No real call here:
  // the body below is fed through the guard to a fake fetch only.
  const tools = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'skill'].map((name) => ({
    type: 'function',
    function: { name, description: `${name} tool`, parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  }));
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch();
  await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
    const res = await inst.fetch(EMBER_ONCE_URL, {
      method: 'POST',
      body: JSON.stringify({
        model: EMBER_MODEL,
        messages: [
          { role: 'system', content: 'you are helpful' },
          { role: 'user', content: '你好' },
        ],
        stream: true,
        stream_options: { include_usage: true },
        store: false,
        max_completion_tokens: 16000,
        tools,
        tool_choice: { type: 'function', function: { name: 'ls' } },
        reasoning: { effort: 'low' },
      }),
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(fake.calls(), 1);
    const sent = JSON.parse(fake.bodies()[0]!);
    assert.deepEqual(sent.tools, tools, 'local function tool definitions are preserved verbatim');
    assert.deepEqual(sent.tool_choice, { type: 'function', function: { name: 'ls' } }, 'tool selection is preserved');
    assert.deepEqual(sent.reasoning, { effort: 'low' });
    assert.equal(sent.stream, true);
    assert.deepEqual(sent.stream_options, { include_usage: true });
    assert.equal(sent.max_completion_tokens, 1000, 'the 16000 cap is forced down to the 1000 output cap');
    assert.deepEqual(sent.provider, { only: ['google-vertex/global', 'meta'], allow_fallbacks: false, max_price: { prompt: '0.1', completion: '0.5', request: '0' } });
    assert.equal(sent.max_price, undefined);
    assert.equal(readTrialBudgetLedger(ledgerPath).count, 1);
  });
});

test('resumed myos history passes: assistant tool_calls and tool results are text history', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch();
  await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
    const res = await inst.fetch(EMBER_ONCE_URL, {
      method: 'POST',
      body: JSON.stringify({
        model: EMBER_MODEL,
        messages: [
          { role: 'system', content: 'you are helpful' },
          { role: 'user', content: '列一下目录' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ls', arguments: '{"path":"."}' } }] },
          { role: 'tool', content: 'd 64 blobs/', tool_call_id: 'call_1' },
        ],
        tools: [{ type: 'function', function: { name: 'ls', description: 'list', parameters: { type: 'object', properties: {} } } }],
        tool_choice: 'auto',
      }),
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(fake.calls(), 1);
    const sent = JSON.parse(fake.bodies()[0]!);
    assert.equal(sent.tool_choice, 'auto');
    assert.equal(sent.messages[2].tool_calls[0].function.name, 'ls');
    assert.equal(sent.messages[3].role, 'tool');
  });
});

test('non-function tools, bad tool selection and malformed tool history are rejected before any charge', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch();
  await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ tools: [{ type: 'custom', custom: { name: 'x' } }] }) }),
      'ember-wrong-body',
    );
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ tools: [{ type: 'function', function: { name: '' } }] }) }),
      'ember-wrong-body',
    );
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ tool_choice: 'bogus' }) }),
      'ember-wrong-body',
    );
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ tool_choice: { type: 'custom', custom: { name: 'x' } } }) }),
      'ember-wrong-body',
    );
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'custom', custom: { name: 'x' } }] }] }) }),
      'ember-wrong-body',
    );
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ messages: [{ role: 'tool', content: 'out' }] }) }),
      'ember-wrong-body',
    );
    assert.equal(fake.calls(), 0, 'rejected requests never reached the upstream');
    assert.equal(readTrialBudgetLedger(ledgerPath).count, 0, 'rejected requests are not pre-charged');
  });
});

test('standalone greeting helper sends one request through a fake fetch and returns text', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch();
  const text = await runEmberOnceGreeting({ ledgerPath, fetch: fake });
  assert.equal(text, '你好，EMBER-TEST');
  assert.equal(fake.calls(), 1);
  assert.equal(readTrialBudgetLedger(ledgerPath).count, 1);
});

test('second request (retry included) is denied and never reaches the fake upstream', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch();
  await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
    await (await inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() })).text();
    await assert.rejects(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() }),
      (e: any) => e?.code === 'request-limit',
    );
    assert.equal(fake.calls(), 1, 'the denied second request never reached the upstream');
    assert.equal(inst.readLedger().count, 1);
  });
});

for (const status of [502, 403]) {
  test(`first HTTP ${status} is retained desensitized; the retry denial names both status and request-limit`, async () => {
    const ledgerPath = tmpLedgerPath();
    const fake = fakeFetch({ status });
    await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
      const res = await inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() });
      assert.equal(res.status, status);
      // The caller/SDK still gets the untouched body; the wrapper must not consume it to learn the status.
      assert.equal(await res.text(), 'SECRET-BODY-LEAK-CHECK');
      assert.equal(inst.firstHttpStatus(), status);
      await assert.rejects(
        inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() }),
        (e: any) => {
          assert.equal(e.code, 'request-limit');
          assert.equal(e.firstHttpStatus, status);
          assert.match(e.message, new RegExp(`first upstream HTTP ${status}`));
          assert.match(e.message, /request-limit/);
          assert.doesNotMatch(e.message, /SECRET-BODY-LEAK-CHECK/);
          assert.doesNotMatch(e.message, /SECRET-HEADER-LEAK-CHECK/);
          return true;
        },
      );
      assert.equal(fake.calls(), 1, 'the denied retry never reached the upstream: no extra retry');
      assert.equal(inst.readLedger().count, 1);
      assert.doesNotMatch(readFileSync(ledgerPath, 'utf8'), /SECRET-(BODY|HEADER)-LEAK-CHECK/, 'raw body/headers are never written to the ledger');
    });
  });
}

test('real region 403: body passes untouched to the SDK, status retained, raw metadata never stored', async () => {
  const ledgerPath = tmpLedgerPath();
  const realBody = JSON.stringify({ error: { code: 403, message: 'Provider returned error', metadata: { raw: 'This model is not available in your region.', provider_name: 'Meta' } } });
  const fake = fakeFetch({ status: 403, bodyText: realBody });
  await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
    const res = await inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() });
    assert.equal(res.status, 403);
    // Untouched, so the SDK/product can still read metadata.raw for the
    // explicit region signal; this wrapper neither reads nor stores it.
    assert.equal(await res.text(), realBody);
    assert.equal(inst.firstHttpStatus(), 403);
    await assert.rejects(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() }),
      (e: any) => {
        assert.equal(e.code, 'request-limit');
        assert.match(e.message, /first upstream HTTP 403/);
        assert.doesNotMatch(e.message, /not available in your region/);
        assert.doesNotMatch(e.message, /provider_name/);
        return true;
      },
    );
    assert.equal(fake.calls(), 1);
    assert.doesNotMatch(readFileSync(ledgerPath, 'utf8'), /not available in your region|provider_name/);
  });
});

test('streaming SSE passes through byte-for-byte, usage is recorded, and no error status is retained', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch({ sse: true });
  await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
    const res = await inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ stream: true }) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /data: \[DONE\]/);
    assert.match(text, /completion_tokens.:7/);
    assert.equal(inst.firstHttpStatus(), null);
    const ledger = inst.readLedger();
    assert.equal(ledger.count, 1);
    assert.equal(ledger.actualOutputTokens, 7, 'SSE usage chunk is observed through the stream');
  });
});

test('standalone greeting helper on HTTP 502 surfaces only the status, never the raw body', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch({ status: 502 });
  await assert.rejects(
    runEmberOnceGreeting({ ledgerPath, fetch: fake }),
    (e: any) => {
      assert.equal(e.code, 'ember-upstream-http');
      assert.equal(e.firstHttpStatus, 502);
      assert.match(e.message, /first upstream HTTP 502/);
      assert.doesNotMatch(e.message, /SECRET-BODY-LEAK-CHECK/);
      return true;
    },
  );
  assert.equal(fake.calls(), 1);
});

test('wrong route, wrong model and media are rejected before any charge', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch();
  await withEmber({ enabled: true, ledgerPath, fetch: fake }, async (inst: any) => {
    await rejectsWithCode(
      inst.fetch('https://openrouter.ai/api/v1/models', { method: 'POST', body: greetingBody() }),
      'ember-wrong-route',
    );
    await rejectsWithCode(
      inst.fetch('http://openrouter.ai/api/v1/chat/completions', { method: 'POST', body: greetingBody() }),
      'ember-wrong-route',
    );
    await rejectsWithCode(
      inst.fetch('https://example.com/api/v1/chat/completions', { method: 'POST', body: greetingBody() }),
      'ember-wrong-route',
    );
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ model: 'other/model' }) }),
      'ember-wrong-model',
    );
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'x' }] }] }) }),
      'ember-non-text',
    );
    await rejectsWithCode(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody({ messages: [{ role: 'user', content: '你好', image_url: 'x' }] }) }),
      'ember-media-forbidden',
    );
    assert.equal(fake.calls(), 0, 'rejected requests never reached the upstream');
    assert.equal(readTrialBudgetLedger(ledgerPath).count, 0, 'rejected requests are not pre-charged');
  });
});

test('restart on the same ledger still denies: the single request survives a new instance', async () => {
  const ledgerPath = tmpLedgerPath();
  const first = fakeFetch();
  await withEmber({ enabled: true, ledgerPath, fetch: first }, async (inst: any) => {
    await (await inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() })).text();
  });
  assert.equal(readTrialBudgetLedger(ledgerPath).count, 1);
  const second = fakeFetch();
  await withEmber({ enabled: true, ledgerPath, fetch: second }, async (inst: any) => {
    await assert.rejects(
      inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() }),
      (e: any) => e?.code === 'request-limit',
    );
    assert.equal(second.calls(), 0);
    assert.equal(inst.readLedger().count, 1);
  });
});

test('timeout: a hanging fake upstream aborts and the full-context pre-charge is kept', async () => {
  const ledgerPath = tmpLedgerPath();
  const fake = fakeFetch({ hang: true });
  await withEmber(
    { enabled: true, ledgerPath, fetch: fake, limits: { taskMs: 100 } },
    async (inst: any) => {
      await assert.rejects(
        inst.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() }),
        (e: any) => e?.code === 'trial-timeout',
      );
      const ledger = inst.readLedger();
      assert.equal(ledger.count, 1, 'the timed-out attempt still spends the single request');
      assert.ok(ledger.chargedMicroUsd >= EMBER_MIN_CHARGE_MICRO_USD);
      assert.equal(fake.calls(), 1);
    },
  );
});

test('explicit enable and an independent ledger are both required', async () => {
  const ledgerPath = tmpLedgerPath();
  assert.throws(
    () => installEmberOnceGuard({ ledgerPath }),
    (e: any) => e instanceof EmberOnceError && e.code === 'ember-not-enabled',
  );
  const saved = process.env.MYOS_EMBER_ONCE_LEDGER;
  delete process.env.MYOS_EMBER_ONCE_LEDGER;
  try {
    assert.throws(
      () => installEmberOnceGuard({ enabled: true }),
      (e: any) => e instanceof EmberOnceError && e.code === 'ember-ledger-required',
    );
  } finally {
    if (saved !== undefined) process.env.MYOS_EMBER_ONCE_LEDGER = saved;
  }
});

test('default budget guard still denies openrouter (loopback only)', async () => {
  const ledgerPath = tmpLedgerPath();
  const guard = installTrialBudgetGuard({
    ledgerPath,
    pricing: { inputUsdPerMillionTokens: 0.1, outputUsdPerMillionTokens: 0.5 },
    fetch: fakeFetch(),
  });
  try {
    await assert.rejects(
      guard.fetch(EMBER_ONCE_URL, { method: 'POST', body: greetingBody() }),
      (e: any) => e?.code === 'non-local-upstream',
    );
    assert.equal(guard.readLedger().count, 0);
  } finally {
    guard.restore();
  }
});

function runPreloadChildRaw(extraEnv: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'ember-child-'));
  const childPath = join(dir, 'child.mjs');
  writeFileSync(childPath, [
    `await import(${JSON.stringify(pathToFileURL(EMBER_PATH).href)});`,
    "console.log(globalThis.fetch?.__emberOnceGuard ? 'installed' : 'plain');",
    '',
  ].join('\n'));
  return spawnSync(process.execPath, ['--import', EMBER_PATH, childPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: process.env.PATH ?? '',
      MYOS_EMBER_ONCE: '',
      MYOS_EMBER_ONCE_LEDGER: '',
      ...extraEnv,
    },
  });
}

function runPreloadChild(extraEnv: Record<string, string>): string {
  const result = runPreloadChildRaw(extraEnv);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('preload: plain import installs nothing; explicit env installs the ember fetch', async () => {
  assert.ok(runPreloadChild({}).includes('plain'));
  const ledgerPath = tmpLedgerPath();
  assert.ok(runPreloadChild({ MYOS_EMBER_ONCE: '1', MYOS_EMBER_ONCE_LEDGER: ledgerPath }).includes('installed'));
  assert.ok(existsSync(ledgerPath), 'preload creates the independent ledger on disk');
  assert.equal(readTrialBudgetLedger(ledgerPath).count, 0);
});

test('preload: explicit enable without a ledger fails at startup', async () => {
  const result = runPreloadChildRaw({ MYOS_EMBER_ONCE: '1', MYOS_EMBER_ONCE_LEDGER: '' });
  assert.notEqual(result.status, 0, 'explicit enable without a ledger must fail at startup, not run unguarded');
  assert.match(result.stderr, /ledger/i, result.stderr);
});
