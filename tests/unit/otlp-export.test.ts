// OTLP export regression: every ask() exit path must schedule the export, and
// close() must flush all of them. The aborted-before-submit path used to emit
// run.finished but return without exporting, so Ctrl-C / early timeout turns
// never reached the backend. No network: fetch is stubbed, HOME is temporary.
import { test } from 'node:test';
import assert from 'node:assert';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { runInHarness } from '../../src/harness/run.ts';
import { openSession } from '../../src/harness/session.ts';

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = JSON.parse(JSON.stringify(faux.getModel())) as { provider: string; id: string };
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

async function withOtel<T>(fn: (calls: any[]) => Promise<T>): Promise<T> {
  const prev = { ...process.env };
  // Exports are opt-in here: clear the global test kill switch (package.json
  // sets MYOS_OTEL_ENABLED=0) so the OTEL_* env below can be picked up.
  delete process.env.MYOS_OTEL_ENABLED;
  const realFetch = globalThis.fetch;
  const calls: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response('{}', { status: 200 });
  }) as any;
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'https://otel.test/v1/traces';
  process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = 'x-test-key=test';
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    for (const [k, v] of Object.entries(prev)) process.env[k] = v;
  }
}

async function withFileOtel<T>(fn: (calls: any[]) => Promise<T>): Promise<T> {
  const prev = { ...process.env };
  delete process.env.MYOS_OTEL_ENABLED;
  delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS;
  const realFetch = globalThis.fetch;
  const calls: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')), headers: init?.headers });
    return new Response('{}', { status: 200 });
  }) as any;
  const myosHome = mkdtempSync(join(tmpdir(), 'myos-otel-filehome-'));
  writeFileSync(join(myosHome, 'otel.env'),
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://file-otel.test/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS="x-test-key=file-key"\n',
    { mode: 0o600 });
  chmodSync(join(myosHome, 'otel.env'), 0o600);
  process.env.MYOS_HOME = myosHome;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    for (const [k, v] of Object.entries(prev)) process.env[k] = v;
  }
}

function rootSpan(call: any) {
  return call.body.resourceSpans[0].scopeSpans[0].spans[0];
}

test('aborted before submit still exports the trace', async () => {
  const { models, model } = fauxModels();
  const home = mkdtempSync(join(tmpdir(), 'myos-otel-abort-'));
  await withOtel(async (calls) => {
    const ctl = new AbortController();
    ctl.abort();
    const r = await runInHarness({ home, cwd: home, input: 'x', model, models, signal: ctl.signal });
    assert.equal(r.status, 'aborted');
    assert.equal(calls.length, 1, 'the aborted run must still send one trace');
    const root = rootSpan(calls[0]);
    assert.match(root.name, new RegExp(r.run_id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(root.status.code, 2, 'aborted maps to span status error');
  });
});

test('normal export loads otel.env from MYOS_HOME (no OTEL env)', async () => {
  const { faux, models, model } = fauxModels();
  faux.setResponses([fauxAssistantMessage([fauxText('hi')])]);
  const home = mkdtempSync(join(tmpdir(), 'myos-otel-file-'));
  await withFileOtel(async (calls) => {
    const r = await runInHarness({ home, cwd: home, input: 'x', model, models });
    assert.equal(r.status, 'ok');
    assert.equal(calls.length, 1, 'the file-configured export must fire on a normal turn');
    assert.equal(calls[0].url, 'https://file-otel.test/v1/traces');
    assert.equal(calls[0].headers['x-test-key'], 'file-key');
    assert.equal(rootSpan(calls[0]).status.code, 1);
  });
});

test('a normal turn exports exactly one trace', async () => {
  const { faux, models, model } = fauxModels();
  faux.setResponses([fauxAssistantMessage([fauxText('hi')])]);
  const home = mkdtempSync(join(tmpdir(), 'myos-otel-ok-'));
  await withOtel(async (calls) => {
    const r = await runInHarness({ home, cwd: home, input: 'x', model, models });
    assert.equal(r.status, 'ok');
    assert.equal(calls.length, 1);
    assert.equal(rootSpan(calls[0]).status.code, 1);
  });
});

test('close() flushes every pending export, not only the last turn', async () => {
  const { faux, models, model } = fauxModels();
  faux.setResponses([fauxAssistantMessage([fauxText('one')]), fauxAssistantMessage([fauxText('two')])]);
  const home = mkdtempSync(join(tmpdir(), 'myos-otel-flush-'));
  // The first fetch hangs until released: if close() only awaits the newest
  // export, it returns while the first turn is still in flight.
  let releaseFirst: ((r: Response) => void) | undefined;
  await withOtel(async (calls) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      if (calls.length === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
      return new Response('{}', { status: 200 });
    }) as any;
    const s = await openSession({ home, cwd: home, model, models });
    try {
      await s.ask('first');
      await s.ask('second');
      assert.equal(calls.length, 2, 'each turn schedules its own export');
      const closed = s.close();
      const outcome = await Promise.race([
        closed.then(() => 'closed' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100)),
      ]);
      assert.equal(outcome, 'timeout', 'close must keep waiting for the first turn export');
      releaseFirst!(new Response('{}', { status: 200 }));
      await closed;
    } finally {
      globalThis.fetch = realFetch;
      releaseFirst?.(new Response('{}', { status: 200 }));
    }
  });
});
