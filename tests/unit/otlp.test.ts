// Unit assertion: OTLP payload shape and default redaction (no content)
import { test } from 'node:test';
import assert from 'node:assert';
import { buildTracePayload, configFromEnv } from '../../src/telemetry/otlp.ts';
import type { Event } from '../../src/store/events.ts';

const cfg = { endpoint: 'https://x/v1/traces', headers: {}, serviceName: 'myos' };

function ev(seq: number, type: any, payload: any, node_id?: string): Event {
  return { seq, ts: new Date(Date.UTC(2026, 11, 9, 6, 0, seq)).toISOString(), type, run_id: 'r-1', node_id, payload };
}

const events: Event[] = [
  ev(1, 'run.started', { model: 'deepseek/deepseek-flash', memory: { on: true, entries: 3 } }),
  ev(2, 'judgment.recorded', { kind: 'task_input', text: 'x' }),
  ev(3, 'tool.called', { name: 'grep', args: '{"pattern":"8080"}' }),
  ev(4, 'node.succeeded', { output: '这是模型输出正文', usage: { input: 100, output: 20 } }, 'turn-1'),
  ev(5, 'judgment.recorded', { kind: 'verdict', text: '少了分页', target: { run_id: 'r-1' } }),
  ev(6, 'run.finished', { status: 'ok' }),
];

test('根 span + 工具 span + 节点 span', () => {
  const p = buildTracePayload(events, cfg);
  const spans = p.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 3);
  assert.match(spans[0].name, /^run r-1/);
  assert.equal(spans[0].status.code, 1);
  const names = spans.map((s: any) => s.name);
  assert.ok(names.includes('tool grep'));
  assert.ok(names.includes('node turn-1'));
  assert.equal(spans[0].traceId.length, 32);
  assert.equal(spans[0].spanId.length, 16);
});

test('judgment 作为根 span 的事件', () => {
  const spans = buildTracePayload(events, cfg).resourceSpans[0].scopeSpans[0].spans;
  const e = spans[0].events.find((x: any) => x.name === 'judgment');
  assert.ok(e);
  assert.ok(e.attributes.some((a: any) => a.key === 'judgment.run_id'));
});

test('默认不发正文，只发长度（隐私）', () => {
  const spans = buildTracePayload(events, cfg).resourceSpans[0].scopeSpans[0].spans;
  const blob = JSON.stringify(spans);
  assert.ok(!blob.includes('这是模型输出正文'), '默认不应发送输出正文');
  assert.ok(!blob.includes('少了分页'), '默认不应发送判断原文');
  assert.ok(blob.includes('node.output.chars'));
});

test('显式开启后才发正文', () => {
  const blob = JSON.stringify(buildTracePayload(events, { ...cfg, sendContent: true }));
  assert.ok(blob.includes('这是模型输出正文'));
});

test('失败状态映射到 span status', () => {
  const failed = events.map((e) => e.type === 'run.finished' ? { ...e, payload: { status: 'aborted' } } : e);
  const root = buildTracePayload(failed, cfg).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(root.status.code, 2);
});

test('配置从环境变量解析，缺端点则禁用', () => {
  assert.equal(configFromEnv({} as any), undefined);
  const c = configFromEnv({
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://a/v1/traces',
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'k1=v1,k2=v2',
    OTEL_SERVICE_NAME: 'myos',
  } as any)!;
  assert.equal(c.headers.k1, 'v1');
  assert.equal(c.headers.k2, 'v2');
  assert.equal(c.sendContent, false);
});

// A 400 must carry the backend's reason, or "never connected" stays undiagnosable
test('导出失败时把响应体带进错误里', async () => {
  const { exportTraces } = await import('../../src/telemetry/otlp.ts');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"code":3,"message":"MissingAuthField"}', { status: 400 })) as any;
  try {
    const r = await exportTraces([], { endpoint: 'https://x/v1/traces', headers: { a: 'b' }, serviceName: 'myos' });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /400/);
    assert.match(r.error ?? '', /MissingAuthField/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('配置自检能指出空 header（就是 MissingAuthField 的原因）', async () => {
  const { configProblem } = await import('../../src/telemetry/otlp.ts');
  assert.match(configProblem({ endpoint: 'https://x/v1/traces', headers: { 'x-tls-otel-apikey': '' }, serviceName: 'myos' }) ?? '', /x-tls-otel-apikey/);
  assert.equal(configProblem({ endpoint: 'https://x/v1/traces', headers: { 'x-tls-otel-apikey': 'k' }, serviceName: 'myos' }), undefined);
  assert.match(configProblem({ endpoint: 'https://x/v1/spans', headers: {}, serviceName: 'myos' }) ?? '', /v1\/traces/);
});
