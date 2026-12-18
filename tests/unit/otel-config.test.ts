// OTLP config loading: process env first, then the private otel.env file,
// default off, never interactive, never a secret store. Isolated: every
// file case uses a temporary MYOS_HOME/HOME, never the real ~/.myos.
import { test } from 'node:test';
import assert from 'node:assert';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadOtelConfig, otelConfigFilePath, otelConfigSource, otelEndpointHost, parseOtelEnvFile, withOtelNoProxy,
} from '../../src/telemetry/otel-config.ts';
import { configFromEnv, configProblem } from '../../src/telemetry/otlp.ts';

const ENV_CFG = {
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://env.test/v1/traces',
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-tls-otel-apikey=env-key',
} as NodeJS.ProcessEnv;

const FILE_BODY = [
  '# virtual test config',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://file.test/v1/traces',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS="x-tls-otel-apikey=file-key"',
  '',
].join('\n');

function tempHome(t: any): string {
  const home = mkdtempSync(join(tmpdir(), 'myos-otel-file-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeOtelEnv(home: string, body: string, mode = 0o600): string {
  const path = join(home, 'otel.env');
  writeFileSync(path, body, { mode });
  chmodSync(path, mode);
  return path;
}

test('默认关闭：没有环境时不导出', () => {
  assert.equal(loadOtelConfig({} as NodeJS.ProcessEnv), undefined);
  assert.equal(otelConfigSource({} as NodeJS.ProcessEnv), 'none');
});

test('环境配置生效，来源为 env', () => {
  const cfg = loadOtelConfig(ENV_CFG)!;
  assert.equal(cfg.endpoint, 'https://env.test/v1/traces');
  assert.equal(cfg.headers['x-tls-otel-apikey'], 'env-key');
  assert.equal(cfg.sendContent, false, '正文默认不发');
  assert.equal(otelConfigSource(ENV_CFG), 'env');
});

test('MYOS_OTEL_ENABLED=0 是总开关，压过环境配置', () => {
  assert.equal(loadOtelConfig({ ...ENV_CFG, MYOS_OTEL_ENABLED: '0' }), undefined);
  assert.equal(otelConfigSource({ ...ENV_CFG, MYOS_OTEL_ENABLED: '0' }), 'none');
});

test('正文/超时/服务名取当前环境', () => {
  const cfg = loadOtelConfig({
    ...ENV_CFG, MYOS_OTEL_CONTENT: '1', MYOS_OTEL_TIMEOUT_MS: '9000', OTEL_SERVICE_NAME: 'session-svc',
  } as NodeJS.ProcessEnv)!;
  assert.equal(cfg.sendContent, true);
  assert.equal(cfg.timeoutMs, 9000);
  assert.equal(cfg.serviceName, 'session-svc');
});

test('只设了端点或 headers 之一时按缺项诊断，不静默当未配置', () => {
  const endpointOnly = loadOtelConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://env.test/v1/traces' } as NodeJS.ProcessEnv)!;
  assert.ok(configProblem(endpointOnly), 'partial env must fail self-check');
  assert.equal(otelConfigSource({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://env.test/v1/traces' } as NodeJS.ProcessEnv), 'env');
  const headersOnly = loadOtelConfig({ OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-tls-otel-apikey=env-key' } as NodeJS.ProcessEnv)!;
  assert.ok(configProblem(headersOnly), 'partial env must fail self-check');
});

test('私有 otel.env 在无环境时生效，来源为 file，正文默认关闭', (t) => {
  const home = tempHome(t);
  writeOtelEnv(home, FILE_BODY);
  const env = { MYOS_HOME: home } as NodeJS.ProcessEnv;
  const cfg = loadOtelConfig(env)!;
  assert.equal(cfg.endpoint, 'https://file.test/v1/traces');
  assert.equal(cfg.headers['x-tls-otel-apikey'], 'file-key');
  assert.equal(cfg.sendContent, false, 'file loading must not auto-enable content');
  assert.equal(otelConfigSource(env), 'file');
  assert.equal(otelConfigFilePath(env), join(home, 'otel.env'));
});

test('HOME 回退到 ~/.myos/otel.env', (t) => {
  const home = tempHome(t);
  mkdirSync(join(home, '.myos'));
  writeOtelEnv(join(home, '.myos'), FILE_BODY);
  const env = { HOME: home } as NodeJS.ProcessEnv;
  assert.equal(otelConfigFilePath(env), join(home, '.myos', 'otel.env'));
  assert.equal(loadOtelConfig(env)!.endpoint, 'https://file.test/v1/traces');
});

test('完整进程 env 优先于文件', (t) => {
  const home = tempHome(t);
  writeOtelEnv(home, FILE_BODY);
  const env = { MYOS_HOME: home, ...ENV_CFG } as NodeJS.ProcessEnv;
  const cfg = loadOtelConfig(env)!;
  assert.equal(cfg.endpoint, 'https://env.test/v1/traces');
  assert.equal(otelConfigSource(env), 'env');
});

test('部分进程 env 不与文件混用', (t) => {
  const home = tempHome(t);
  writeOtelEnv(home, FILE_BODY);
  const env = { MYOS_HOME: home, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://env.test/v1/traces' } as NodeJS.ProcessEnv;
  const cfg = loadOtelConfig(env)!;
  assert.equal(cfg.endpoint, 'https://env.test/v1/traces');
  assert.deepEqual(cfg.headers, {}, 'file headers must not fill a partial env');
  assert.ok(configProblem(cfg));
  assert.equal(otelConfigSource(env), 'env');
});

test('关闭开关压过文件；文件里的开关/正文键不在白名单', (t) => {
  const home = tempHome(t);
  writeOtelEnv(home, FILE_BODY + 'MYOS_OTEL_ENABLED=0\nMYOS_OTEL_CONTENT=1\nOTEL_SERVICE_NAME=file-svc\n');
  const cfg = loadOtelConfig({ MYOS_HOME: home } as NodeJS.ProcessEnv)!;
  assert.equal(cfg.sendContent, false, 'file MYOS_OTEL_CONTENT is not whitelisted');
  assert.equal(cfg.serviceName, 'myos', 'file OTEL_SERVICE_NAME is not whitelisted');
  assert.equal(loadOtelConfig({ MYOS_HOME: home, MYOS_OTEL_ENABLED: '0' } as NodeJS.ProcessEnv), undefined);
  assert.equal(otelConfigSource({ MYOS_HOME: home, MYOS_OTEL_ENABLED: '0' } as NodeJS.ProcessEnv), 'none');
});

test('文件缺失或只有一项时：缺失为无配置，单项按缺项诊断且不回显密钥', (t) => {
  const home = tempHome(t);
  assert.equal(loadOtelConfig({ MYOS_HOME: home } as NodeJS.ProcessEnv), undefined);
  writeOtelEnv(home, 'OTEL_EXPORTER_OTLP_TRACES_HEADERS="x-tls-otel-apikey=file-secret"\n');
  const cfg = loadOtelConfig({ MYOS_HOME: home } as NodeJS.ProcessEnv)!;
  const problem = configProblem(cfg)!;
  assert.ok(problem);
  assert.ok(!problem.includes('file-secret'), 'config errors must not echo header values');
  assert.equal(otelConfigSource({ MYOS_HOME: home } as NodeJS.ProcessEnv), 'file');
});

test('拒绝符号链接、非普通文件和群/他可读文件', (t) => {
  const home = tempHome(t);
  const target = join(home, 'target.env');
  writeFileSync(target, FILE_BODY, { mode: 0o600 });
  symlinkSync(target, join(home, 'otel.env'));
  assert.equal(loadOtelConfig({ MYOS_HOME: home } as NodeJS.ProcessEnv), undefined, 'symlink must be rejected');

  const home2 = tempHome(t);
  mkdirSync(join(home2, 'otel.env'));
  assert.equal(loadOtelConfig({ MYOS_HOME: home2 } as NodeJS.ProcessEnv), undefined, 'directory must be rejected');

  const home3 = tempHome(t);
  writeOtelEnv(home3, FILE_BODY, 0o644);
  assert.equal(loadOtelConfig({ MYOS_HOME: home3 } as NodeJS.ProcessEnv), undefined, 'group/other-readable file must be rejected');
});

test('项目 cwd 下的 otel.env 永不被搜索', (t) => {
  const home = tempHome(t);
  const cwd = tempHome(t);
  writeOtelEnv(cwd, FILE_BODY);
  const prev = process.cwd();
  process.chdir(cwd);
  try {
    assert.equal(loadOtelConfig({ MYOS_HOME: home } as NodeJS.ProcessEnv), undefined);
  } finally {
    process.chdir(prev);
  }
});

test('解析只取白名单、支持 export/引号/注释，且绝不执行 shell', (t) => {
  const home = tempHome(t);
  const marker = join(home, 'pwned');
  const parsed = parseOtelEnvFile([
    '# comment',
    '',
    `export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://file.test/v1/traces # trailing`,
    "OTEL_EXPORTER_OTLP_TRACES_HEADERS='x-a=1,x-b=2'",
    'SOME_OTHER=ignored',
    `OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-a=$(touch ${marker})`,
  ].join('\n'));
  assert.equal(parsed.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'https://file.test/v1/traces');
  assert.equal(parsed.OTEL_EXPORTER_OTLP_TRACES_HEADERS, `x-a=$(touch ${marker})`, 'values are literal, last duplicate wins');
  assert.equal(parsed.SOME_OTHER, undefined);
  assert.equal(existsSync(marker), false, 'parsing must never execute shell');
});

test('OTLP 端点默认绕过代理（直连），可用 MYOS_OTEL_USE_PROXY=1 回退', () => {
  const cfg = { endpoint: 'https://tls-cn-shanghai.volces.com:4318/v1/traces', headers: { a: 'b' }, serviceName: 'myos' };
  assert.equal(otelEndpointHost(cfg), 'tls-cn-shanghai.volces.com');
  const bypassed = withOtelNoProxy('localhost,127.0.0.1', cfg)!;
  assert.match(bypassed, /tls-cn-shanghai\.volces\.com/);
  assert.match(bypassed, /localhost/);
  assert.equal(withOtelNoProxy('localhost', cfg, { MYOS_OTEL_USE_PROXY: '1' } as NodeJS.ProcessEnv), 'localhost');
  assert.equal(withOtelNoProxy(undefined, undefined, {} as NodeJS.ProcessEnv), undefined);
  assert.equal(otelEndpointHost({ endpoint: 'not-a-url', headers: {}, serviceName: 'myos' }), undefined);
});

test('环境解析仍与旧行为一致（回归锚）', () => {
  assert.equal(configFromEnv({} as any), undefined);
});
