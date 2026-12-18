// One-shot OTLP probe tool (scripts/otel-check-once.mjs): fake values
// only, fully isolated. The real topic/apikey never appear here; the
// child is always a local stub that records its own environment to a
// temporary file, and every rejection must name fields without ever
// echoing a value. No real network, no real credentials.
import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error .mjs has no type declarations
import { OFFICIAL_ENDPOINT, buildChildEnv, extractOtelConfigFromDoc, resolveCheckTarget } from '../../scripts/otel-check-once.mjs';

const FAKE_TOPIC = '00000000-0000-4000-8000-0000000000aa';
const FAKE_APIKEY = 'fake-apikey-test-only-0001';
const FAKE_HEADERS = `x-tls-otel-tracetopic=${FAKE_TOPIC},x-tls-otel-apikey=${FAKE_APIKEY},x-tls-otel-region=cn-shanghai`;
const TOOL_PATH = fileURLToPath(new URL('../../scripts/otel-check-once.mjs', import.meta.url));
const REPO_ROOT = join(dirname(TOOL_PATH), '..');

function fakeDoc(opts: { endpoint?: string; headers?: string } = {}): string {
  const endpoint = opts.endpoint ?? OFFICIAL_ENDPOINT;
  const headers = opts.headers ?? FAKE_HEADERS;
  return [
    '# Python',
    'import os',
    `os.environ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] = "${endpoint}"`,
    `os.environ['OTEL_EXPORTER_OTLP_TRACES_HEADERS'] = '${headers}'`,
    '',
    '# TypeScript',
    `process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "${endpoint}";`,
    `process.env["OTEL_EXPORTER_OTLP_TRACES_HEADERS"] = "${headers}";`,
    '',
    '# shell',
    `export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${endpoint}"`,
    `export OTEL_EXPORTER_OTLP_TRACES_HEADERS="${headers}"`,
  ].join('\n');
}

function tempDir(t: any): string {
  const dir = mkdtempSync(join(tmpdir(), 'myos-otel-once-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeStub(dir: string): string {
  const record = join(dir, 'record.json');
  const stub = join(dir, 'stub.mjs');
  writeFileSync(stub, [
    '#!/usr/bin/env node',
    "import { writeFileSync } from 'node:fs';",
    'writeFileSync(process.env.STUB_RECORD_PATH, JSON.stringify({',
    '  argv: process.argv.slice(2),',
    '  endpoint: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,',
    '  headers: process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS,',
    '  content: process.env.MYOS_OTEL_CONTENT,',
    '  enabled: process.env.MYOS_OTEL_ENABLED,',
    '  noProxy: process.env.NO_PROXY,',
    '  tlsReject: process.env.NODE_TLS_REJECT_UNAUTHORIZED ?? null,',
    '}));',
    "process.stdout.write('stub-ok\\n');",
  ].join('\n'), { mode: 0o755 });
  chmodSync(stub, 0o755);
  return stub;
}

function runTool(input: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [TOOL_PATH], {
    input, encoding: 'utf8', timeout: 15000,
    env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv,
  });
}

test('extracts and validates the duplicated Python/TS/shell config', () => {
  const cfg = extractOtelConfigFromDoc(fakeDoc());
  assert.equal(cfg.endpoint, OFFICIAL_ENDPOINT);
  assert.equal(cfg.headerMap['x-tls-otel-tracetopic'], FAKE_TOPIC);
  assert.equal(cfg.headerMap['x-tls-otel-apikey'], FAKE_APIKEY);
  assert.equal(cfg.headerMap['x-tls-otel-region'], 'cn-shanghai');
});

test('object-literal form is extracted too', () => {
  const doc = [
    'const cfg = {',
    `  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "${OFFICIAL_ENDPOINT}",`,
    `  OTEL_EXPORTER_OTLP_TRACES_HEADERS: "${FAKE_HEADERS}",`,
    '};',
  ].join('\n');
  assert.equal(extractOtelConfigFromDoc(doc).endpoint, OFFICIAL_ENDPOINT);
});

test('conflicting copies are rejected without echoing any value', () => {
  const otherKey = 'fake-apikey-other-9999';
  // A real conflict: the TypeScript headers line carries another key.
  const conflict = [
    `export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${OFFICIAL_ENDPOINT}"`,
    `export OTEL_EXPORTER_OTLP_TRACES_HEADERS="${FAKE_HEADERS}"`,
    `process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = "x-tls-otel-tracetopic=${FAKE_TOPIC},x-tls-otel-apikey=${otherKey},x-tls-otel-region=cn-shanghai";`,
  ].join('\n');
  assert.throws(() => extractOtelConfigFromDoc(conflict), (err: Error) => {
    assert.ok(!err.message.includes(FAKE_APIKEY), 'must not echo the apikey');
    assert.ok(!err.message.includes(otherKey), 'must not echo the other apikey');
    assert.ok(!err.message.includes(FAKE_TOPIC), 'must not echo the topic');
    return true;
  });
});

test('non-Shanghai or non-official endpoints are rejected without echoing the value', () => {
  for (const endpoint of [
    'http://tls-cn-shanghai.volces.com:4318/v1/traces',
    'https://tls-cn-shanghai.volces.com:4318/v1/traces/',
    'https://tls-evil.example:4318/v1/traces',
    'https://tls-cn-shanghai.volces.com:9999/v1/traces',
  ]) {
    assert.throws(() => extractOtelConfigFromDoc(fakeDoc({ endpoint })), (err: Error) => {
      assert.ok(!err.message.includes(endpoint), 'must not echo the endpoint');
      return true;
    });
  }
});

test('wrong region, placeholder, and missing headers are rejected', () => {
  const wrongRegion = FAKE_HEADERS.replace('cn-shanghai', 'eu-frankfurt');
  assert.throws(() => extractOtelConfigFromDoc(fakeDoc({ headers: wrongRegion })), /cn-shanghai/);
  const placeholder = FAKE_HEADERS.replace(FAKE_APIKEY, '...');
  assert.throws(() => extractOtelConfigFromDoc(fakeDoc({ headers: placeholder })), /invalid/);
  const noApikey = `x-tls-otel-tracetopic=${FAKE_TOPIC},x-tls-otel-region=cn-shanghai`;
  assert.throws(() => extractOtelConfigFromDoc(fakeDoc({ headers: noApikey })), /missing x-tls-otel-apikey/);
  assert.throws(() => extractOtelConfigFromDoc(`export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${OFFICIAL_ENDPOINT}"\n`), /missing/);
});

test('designated topic: exact match required only when one is designated', () => {
  assert.equal(
    extractOtelConfigFromDoc(fakeDoc(), { expectedTopic: FAKE_TOPIC }).headerMap['x-tls-otel-tracetopic'],
    FAKE_TOPIC,
  );
  assert.throws(
    () => extractOtelConfigFromDoc(fakeDoc(), { expectedTopic: '00000000-0000-4000-8000-0000000000bb' }),
    (err: Error) => {
      assert.ok(!err.message.includes(FAKE_TOPIC), 'must not echo the topic');
      return true;
    },
  );
});

test('parsing never executes shell text in the document', (t) => {
  const dir = tempDir(t);
  const marker = join(dir, 'pwned');
  const doc = fakeDoc() + [
    '',
    `export FOO=$(touch ${marker})`,
    `process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "${OFFICIAL_ENDPOINT}"; /* $(touch ${marker}) */`,
  ].join('\n');
  assert.equal(extractOtelConfigFromDoc(doc).endpoint, OFFICIAL_ENDPOINT);
  assert.equal(existsSync(marker), false, 'parsing must never run shell commands');
});

test('child env: content off, TLS verification restored, direct NO_PROXY', () => {
  const cfg = extractOtelConfigFromDoc(fakeDoc());
  const env = buildChildEnv({ NODE_TLS_REJECT_UNAUTHORIZED: '0', NO_PROXY: 'localhost' } as NodeJS.ProcessEnv, cfg);
  assert.equal(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OFFICIAL_ENDPOINT);
  assert.equal(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS, FAKE_HEADERS);
  assert.equal(env.MYOS_OTEL_CONTENT, '0');
  assert.equal(env.MYOS_OTEL_ENABLED, '1');
  assert.equal(env.NODE_TLS_REJECT_UNAUTHORIZED, undefined, 'cert verification must not be disabled');
  assert.ok(String(env.NO_PROXY).includes('localhost'));
  assert.ok(String(env.NO_PROXY).includes('tls-cn-shanghai.volces.com'));
});

test('default target is this worktree entry; override is explicit', () => {
  const def = resolveCheckTarget({} as NodeJS.ProcessEnv, REPO_ROOT);
  assert.equal(def.command, process.execPath);
  assert.equal(def.args[0], join(REPO_ROOT, 'src', 'cli.ts'));
  assert.deepEqual(def.args.slice(1), ['otel', 'check']);
  assert.ok(existsSync(def.args[0]));
  assert.deepEqual(resolveCheckTarget({ MYOS_OTEL_CHECK_BIN: 'myos' } as NodeJS.ProcessEnv, REPO_ROOT), {
    command: 'myos', args: ['otel', 'check'],
  });
});

test('e2e: stdin doc reaches the child as environment only, argv stays clean', (t) => {
  const dir = tempDir(t);
  const stub = writeStub(dir);
  const record = join(dir, 'record.json');
  const r = runTool(fakeDoc(), {
    MYOS_OTEL_CHECK_BIN: stub,
    MYOS_OTEL_EXPECTED_TOPIC: FAKE_TOPIC,
    STUB_RECORD_PATH: record,
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
  });
  assert.equal(r.status, 0, `tool must succeed, stderr: ${r.stderr}`);
  assert.ok(r.stdout.includes('stub-ok'));
  const output = (r.stdout ?? '') + (r.stderr ?? '');
  assert.ok(!output.includes(FAKE_APIKEY), 'tool output must never contain the apikey');
  assert.ok(!output.includes(FAKE_TOPIC), 'tool output must never contain the topic');
  const seen = JSON.parse(readFileSync(record, 'utf8'));
  assert.deepEqual(seen.argv, ['otel', 'check'], 'no secret may appear in argv');
  assert.equal(seen.endpoint, OFFICIAL_ENDPOINT);
  assert.equal(seen.headers, FAKE_HEADERS);
  assert.equal(seen.content, '0');
  assert.equal(seen.enabled, '1');
  assert.equal(seen.tlsReject, null, 'TLS verification must stay on in the child');
  assert.ok(String(seen.noProxy).includes('tls-cn-shanghai.volces.com'));
});

test('e2e: conflicting doc is rejected and the child never runs', (t) => {
  const dir = tempDir(t);
  const stub = writeStub(dir);
  const record = join(dir, 'record.json');
  const secret = 'fake-apikey-conflict-7777';
  const doc = [
    `export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${OFFICIAL_ENDPOINT}"`,
    `export OTEL_EXPORTER_OTLP_TRACES_HEADERS="${FAKE_HEADERS}"`,
    `process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = "x-tls-otel-tracetopic=${FAKE_TOPIC},x-tls-otel-apikey=${secret},x-tls-otel-region=cn-shanghai";`,
  ].join('\n');
  const r = runTool(doc, { MYOS_OTEL_CHECK_BIN: stub, STUB_RECORD_PATH: record });
  assert.notEqual(r.status, 0, 'conflicting copies must be rejected');
  assert.equal(existsSync(record), false, 'child must not run on a rejected config');
  const output = (r.stdout ?? '') + (r.stderr ?? '');
  assert.ok(!output.includes(secret) && !output.includes(FAKE_APIKEY), 'rejection must not echo secrets');
});
