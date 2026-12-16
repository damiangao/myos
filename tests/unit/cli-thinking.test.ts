import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

test('/thinking 显示当前模型的档位，拒绝无效值，并保留会话设置', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-thinking-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const out = execFileSync(process.execPath, [cli, '--plain', '--no-memory'], {
    cwd,
    env: { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused', MYOS_NEXUS_KEY: 'unused' },
    input: [
      '/thinking', '/thinking medium', '/thinking invalid', '/thinking',
      '/thinking HIGH', '/thinking', '/thinking off', '/thinking',
      '/reload', '/thinking', '',
    ].join('\n'),
    encoding: 'utf8',
    timeout: 10_000,
  });

  assert.match(out, /可用档位：off \/ low \/ medium \/ high/);
  assert.match(out, /不支持的思考档位：invalid/);
  assert.match(out, /思考档位已设为 high/);
  assert.doesNotMatch(out, /可用档位：.*minimal/);
  assert.deepEqual([...out.matchAll(/当前思考档位：(\w+)/g)].map((m) => m[1]), ['max', 'medium', 'high', 'off', 'off']);
});

test('新会话用 profile 里的默认档位（weak=meta/muse-ember:floor → max）', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-thinking-default-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const out = execFileSync(process.execPath, [cli, '--plain', '--no-memory'], {
    cwd,
    env: { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused', MYOS_NEXUS_KEY: 'unused' },
    input: ['/thinking', ''].join('\n'),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.match(out, /当前思考档位：max/);
  assert.match(out, /可用档位：off \/ low \/ medium \/ high \/ max/);
});

test('退出时打印可用的 resume 命令，用它能接着上次的会话', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-resume-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused', MYOS_NEXUS_KEY: 'unused' };

  const first = execFileSync(process.execPath, [cli, '--plain', '--no-memory'], {
    cwd, env, encoding: 'utf8', timeout: 10_000,
    input: ['/thinking high', '/exit', ''].join('\n'),
  });
  const match = /myos --resume (\S+)/.exec(first);
  assert.ok(match, `退出时没打印 resume 命令：${first.slice(-300)}`);
  const id = match[1]!;
  assert.match(id, /^[0-9a-f]{8}$/, `会话 id 应该是一串短哈希，实际是 ${id}`);

  const second = execFileSync(process.execPath, [cli, '--plain', '--no-memory', '--resume', id], {
    cwd, env, encoding: 'utf8', timeout: 10_000,
    input: ['/thinking', ''].join('\n'),
  });
  assert.match(second, /当前思考档位：high/, '恢复会话后档位丢了');
});

test('turnTimeoutMs：合法值透传，非法值回退默认（/settings 与 ask 同源）', async () => {
  const { turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS } = await import('../../src/cli.ts');
  assert.equal(turnTimeoutMs({}), DEFAULT_TURN_TIMEOUT_MS);
  assert.equal(turnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '8000' }), 8000);
  assert.equal(turnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: 'abc' }), DEFAULT_TURN_TIMEOUT_MS);
  assert.equal(turnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '0' }), DEFAULT_TURN_TIMEOUT_MS);
  assert.equal(turnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '-5' }), DEFAULT_TURN_TIMEOUT_MS);
  assert.equal(turnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '  ' }), DEFAULT_TURN_TIMEOUT_MS);
  assert.equal(DEFAULT_TURN_TIMEOUT_MS, 600_000, 'ordinary CLI and session default is 10 minutes');
});

test('explicitTurnTimeoutMs rejects sub-millisecond and over Node timer limit values as illegal', async () => {
  const { explicitTurnTimeoutMs, turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS, MAX_TURN_TIMEOUT_MS } = await import('../../src/cli.ts');
  assert.equal(MAX_TURN_TIMEOUT_MS, 2_147_483_647, 'Node setTimeout limit is 2^31-1 ms');
  assert.equal(explicitTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '0.5' }), undefined, '0.5 floors to 0 and must not become an instant timeout');
  assert.equal(explicitTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '0.9' }), undefined);
  assert.equal(explicitTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '1.9' }), 1, 'a value flooring to at least 1ms stays legal');
  assert.equal(explicitTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '2147483647' }), 2_147_483_647);
  assert.equal(explicitTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '2147483648' }), undefined, 'above the Node timer limit it would overflow to 1ms');
  assert.equal(explicitTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '999999999999' }), undefined);
  assert.equal(turnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '0.5' }), DEFAULT_TURN_TIMEOUT_MS, 'illegal values fall back to the default');
  assert.equal(turnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '2147483648' }), DEFAULT_TURN_TIMEOUT_MS);
});

test('goalTurnTimeoutMs：Goal 无合法显式值时按剩余总时长，合法显式上限仍遵守', async () => {
  const { goalTurnTimeoutMs, explicitTurnTimeoutMs } = await import('../../src/cli.ts');
  assert.equal(explicitTurnTimeoutMs({}), undefined);
  assert.equal(explicitTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: 'abc' }), undefined);
  assert.equal(explicitTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '8000' }), 8000);
  assert.equal(goalTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '0.5' }, 45 * 60 * 1000), 45 * 60 * 1000, 'a sub-millisecond explicit value is not a cap');
  assert.equal(goalTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '2147483648' }, 45 * 60 * 1000), 45 * 60 * 1000, 'an over-limit explicit value is not a cap');
  assert.equal(goalTurnTimeoutMs({}, 60 * 60 * 1000), 60 * 60 * 1000, 'a 60-minute goal is not cut at the ordinary default');
  assert.equal(goalTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: 'abc' }, 45 * 60 * 1000), 45 * 60 * 1000, 'an illegal explicit value is not an explicit cap');
  assert.equal(goalTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '8000' }, 60 * 60 * 1000), 8000, 'a legal explicit cap still applies');
  assert.equal(goalTurnTimeoutMs({ MYOS_TURN_TIMEOUT_MS: '99999999' }, 30 * 60 * 1000), 30 * 60 * 1000, 'the goal deadline still bounds an explicit cap');
  assert.equal(goalTurnTimeoutMs({}, 0), 1, 'the timeout stays finite and effective at the deadline');
});

test('启动先应用用户覆盖，未知中转模型不凭空提供思考档位', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-override-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const profile = join(cwd, 'profile.yaml');
  const relay = { protocol: 'openai', baseUrl: 'http://127.0.0.1:1', thinking: 'low' };
  const weak = { ...relay, provider: 'missing', model: 'missing-model' };
  const strong = { ...relay, provider: 'available', model: 'unknown-id-729' };
  writeFileSync(profile, JSON.stringify({ profile: 1, id: 'test', tiers: { weak, strong, local: null }, judge: strong }));
  writeFileSync(join(cwd, 'tiers.yaml'), 'weak: { model: strong, thinking: low }');
  const out = execFileSync(process.execPath, [cli, '--plain', '--no-memory', '--profile', profile], {
    cwd, env: { HOME: cwd, MYOS_HOME: cwd, AVAILABLE_API_KEY: 'unused' },
    input: ['/settings', '/thinking', '/thinking minimal', '/model weak', '/exit', ''].join('\n'),
    encoding: 'utf8', timeout: 10000,
  });
  assert.match(out, /available\/unknown-id-729/);
  assert.match(out, /可用档位：low\s*$/m);
  assert.match(out, /不支持的思考档位：minimal/);
  assert.match(out, /模型已切到 weak/);
});

test('chat --new uses the override and a bare alias preserves declared levels', async t => {
  const { startFakeUpstream } = await import('../e2e/fake-upstream.ts');
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const up = await startFakeUpstream([{ text: 'OVERRIDE-729' }, { text: 'SHARED-729' }, { text: 'IMPLICIT-729' }]);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-chat-tier-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const relay = { provider: 'lab', protocol: 'openai', baseUrl: 'http://127.0.0.1:' + up.port + '/v1', thinking: 'low' };
  const weak = { ...relay, model: 'a' };
  const strong = { ...relay, model: 'b', thinkingLevels: ['low', 'high'] };
  const alias = { ...relay, model: 'b' };
  const profile = join(cwd, 'p.yaml');
  const config = { profile: 1, id: 'test', tiers: { weak, strong, local: null }, judge: strong, models: { alias } };
  writeFileSync(profile, JSON.stringify(config));
  writeFileSync(join(cwd, 'tiers.yaml'), 'weak: { model: strong, thinking: high }');
  const args = [cli, 'chat', 'hello', '--new', '--no-memory', '--profile', profile];
  const opts = { cwd, env: { HOME: cwd, MYOS_HOME: cwd, LAB_API_KEY: 'unused' }, timeout: 10000 };
  const result = await promisify(execFile)(process.execPath, args, opts);
  assert.match(result.stdout, /OVERRIDE-729/);
  assert.equal(up.requests.length, 1);
  assert.equal(up.requests[0]!.model, 'b');
  assert.equal(up.requests[0]!.reasoningEffort, 'high');
  writeFileSync(profile, JSON.stringify({ ...config, models: { alias: { ...alias, thinkingLevels: ['low'] } } }));
  await assert.rejects(promisify(execFile)(process.execPath, args, opts), /thinkingLevels 配置冲突/);
  assert.equal(up.requests.length, 1);
  const shared = { ...weak, thinking: 'high' };
  writeFileSync(profile, JSON.stringify({ ...config, tiers: { weak, strong: shared, local: null }, judge: weak, models: {} }));
  writeFileSync(join(cwd, 'tiers.yaml'), '{}');
  await promisify(execFile)(process.execPath, [...args, '--tier', 'strong'], opts);
  assert.equal(up.requests[1]!.reasoningEffort, 'high');
  const implicit = { ...weak, thinking: undefined };
  writeFileSync(profile, JSON.stringify({ ...config, tiers: { weak: shared, strong: implicit, local: null }, judge: shared, models: {} }));
  await promisify(execFile)(process.execPath, [...args, '--tier', 'strong'], opts);
  assert.equal(up.requests.length, 3);
  assert.equal(up.requests[2]!.reasoningEffort, undefined, 'implicit off must not send high');
});

test('same unknown model: implicit off against [high] is rejected before any request', async (t) => {
  const { startFakeUpstream } = await import('../e2e/fake-upstream.ts');
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const up = await startFakeUpstream([{ text: 'SHOULD-NOT-RUN-729' }]);
  t.after(() => up.close());
  const cwd = mkdtempSync(join(tmpdir(), 'myos-implicit-off-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const relayBase = { provider: 'lab', protocol: 'openai', baseUrl: 'http://127.0.0.1:' + up.port + '/v1' };
  const weak = { ...relayBase, model: 'shared', thinking: 'high', thinkingLevels: ['high'] };
  // thinking omitted: the tier's effective level is implicit off, which a [high]-only model would clamp up to high
  const strong = { ...relayBase, model: 'shared' };
  const judge = { ...relayBase, model: 'judge-model', thinking: 'low' };
  const profile = join(cwd, 'p.yaml');
  writeFileSync(profile, JSON.stringify({ profile: 1, id: 'test', tiers: { weak, strong, local: null }, judge }));
  const opts = { cwd, env: { HOME: cwd, MYOS_HOME: cwd, LAB_API_KEY: 'unused' }, timeout: 10000 };
  await assert.rejects(promisify(execFile)(process.execPath, [cli, 'chat', 'hello', '--new', '--no-memory', '--profile', profile], opts), /thinkingLevels 配置冲突/);
  assert.equal(up.requests.length, 0, 'conflict must be rejected before any request');
});

test('/settings 显示实际生效模型与档位（切档后重开也一样），超时与校验一致', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-settings-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, MYOS_HOME: join(cwd, 'home'), MYOS_TURN_TIMEOUT_MS: 'not-a-number', DEEPSEEK_API_KEY: 'unused', MYOS_NEXUS_KEY: 'unused' };
  const out = execFileSync(process.execPath, [cli, '--plain', '--no-memory'], {
    cwd, env, encoding: 'utf8', timeout: 10_000,
    input: ['/model strong', '/thinking medium', '/settings', '/reload', '/settings', ''].join('\n'),
  });
  // effective model is strong's, not the startup weak profile tier
  assert.match(out, /模型\s+nexus-codex\/gpt-6\.3-astra/);
  assert.match(out, /思考档位\s+medium/);
  // invalid timeout env shows the validated default, exactly once per /settings
  assert.equal((out.match(/单轮超时\s+600000 ms/g) ?? []).length, 2, out);
  assert.ok(out.includes('Goal 无显式 MYOS_TURN_TIMEOUT_MS 时按剩余总时长'), 'settings states the goal timeout rule');
  assert.ok(!out.includes('not-a-number'));
  // context window comes from the active model (272000), not the weak tier (1048576)
  assert.match(out, /上下文上限\s+272000/);
});

test('plain reopen is fresh: title shows profile defaults, not the previous session tier', (t) => {
  // Superseded expectation: plain reopen used to inherit the current session.
  // Interactive launches now default to a fresh session; -c/--resume preserve.
  const cwd = mkdtempSync(join(tmpdir(), 'myos-title-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused', MYOS_NEXUS_KEY: 'unused' };
  execFileSync(process.execPath, [cli, '--plain', '--no-memory'], {
    cwd, env, encoding: 'utf8', timeout: 10_000,
    input: ['/model strong', '/thinking medium', ''].join('\n'),
  });
  const out = execFileSync(process.execPath, [cli, '--plain', '--no-memory'], {
    cwd, env, encoding: 'utf8', timeout: 10_000,
    input: ['/settings', ''].join('\n'),
  });
  const title = out.split('\n')[0] ?? '';
  assert.match(title, /muse-ember/, `fresh title must show the profile default model, got: ${title}`);
  assert.match(title, /max/, `fresh title must show the profile default thinking, got: ${title}`);
  assert.ok(!/gpt-6\.3-astra/.test(title), `fresh title must not inherit the previous tier, got: ${title}`);
});

test('interactive default opens consecutive distinct sessions; -c continues; --resume is stable', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-session-flags-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused', MYOS_NEXUS_KEY: 'unused' };
  const run = (args: string[], input: string) => execFileSync(process.execPath, [cli, '--plain', '--no-memory', ...args], {
    cwd, env, encoding: 'utf8', timeout: 10_000, input,
  });
  const first = run([], ['/session', '/model strong', '/thinking medium', ''].join('\n'));
  const firstId = /^会话 ([0-9a-f]{8})/m.exec(first)?.[1];
  assert.ok(firstId, first);
  const second = run([], ['/session', ''].join('\n'));
  const secondId = /^会话 ([0-9a-f]{8})/m.exec(second)?.[1];
  assert.ok(secondId, second);
  assert.notEqual(secondId, firstId, 'default reopen must create a new session');
  assert.match(second, /weak\(meta\/muse-ember:floor\)/, 'fresh session uses the profile tier');
  const cont = run(['-c'], ['/session', '/thinking', ''].join('\n'));
  assert.equal(/^会话 ([0-9a-f]{8})/m.exec(cont)?.[1], secondId, '-c continues the latest session');
  const resumed = run(['--resume', firstId!], ['/session', '/thinking', ''].join('\n'));
  assert.equal(/^会话 ([0-9a-f]{8})/m.exec(resumed)?.[1], firstId, '--resume reopens the same session');
  assert.match(resumed, /当前思考档位：medium/, 'resumed session keeps its thinking level');
  const contLong = run(['--continue'], ['/session', ''].join('\n'));
  assert.equal(/^会话 ([0-9a-f]{8})/m.exec(contLong)?.[1], firstId, '--continue matches -c after resume');
});

test('session flags reject missing values and conflicts without opening', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-flag-err-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused' };
  const run = (args: string[]) => spawnSync(process.execPath, [cli, '--plain', '--no-memory', ...args], {
    cwd, env, encoding: 'utf8', timeout: 10_000, input: '',
  });
  assert.equal(run(['--resume']).status, 2, 'bare --resume is a usage error');
  assert.equal(run(['--new', '--resume', 'abcd1234']).status, 2, '--new with --resume conflicts');
  assert.equal(run(['-c', '--new']).status, 2, '-c with --new conflicts');
  assert.equal(run(['-c', '--resume', 'abcd1234']).status, 2, '-c with --resume conflicts');
  assert.match(String(run(['--resume']).stderr), /--resume/, 'missing id is named');
});

test('parseSessionStart classifies new, continue and resume combinations', async () => {
  const { parseSessionStart } = await import('../../src/cli.ts');
  assert.deepEqual(parseSessionStart([]), { mode: 'new' });
  assert.deepEqual(parseSessionStart(['--new']), { mode: 'new' });
  assert.deepEqual(parseSessionStart(['-c']), { mode: 'continue' });
  assert.deepEqual(parseSessionStart(['--continue']), { mode: 'continue' });
  assert.deepEqual(parseSessionStart(['--resume', 'abcd1234']), { mode: 'resume', id: 'abcd1234' });
  assert.ok('error' in parseSessionStart(['--resume']));
  assert.ok('error' in parseSessionStart(['--resume', '--plain']));
  assert.ok('error' in parseSessionStart(['--new', '-c']));
});

test('/new 成功后才更新当前会话 id；失败的 /resume 不改当前 id', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-new-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused', MYOS_NEXUS_KEY: 'unused' };
  const out = execFileSync(process.execPath, [cli, '--plain', '--no-memory'], {
    cwd, env, encoding: 'utf8', timeout: 10_000,
    input: ['/session', '/resume deadbeef', '/session', '/new', '/session', ''].join('\n'),
  });
  // anchored session lines only: the new-session confirmation also contains the id
  const ids = [...out.matchAll(/^会话 ([0-9a-f]{8})/gm)].map((m) => m[1]);
  assert.equal(ids.length, 3, out);
  assert.equal(ids[1], ids[0], 'failed resume must keep the current session');
  assert.notEqual(ids[2], ids[0], 'successful /new must switch to a new id');
  // the on-disk current file (single project) matches the new id
  const projects = readdirSync(join(cwd, 'home', 'projects'));
  assert.equal(projects.length, 1);
  assert.equal(readFileSync(join(cwd, 'home', 'projects', projects[0]!, 'harness', 'current'), 'utf8').trim(), ids[2]);
});

test('--tier local 配了模型时 /new 不崩', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-local-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // local tier configured (same registered model as weak) — the shipped
  // profile leaves it null, but a configured local must not crash /new.
  const profile = readFileSync(fileURLToPath(new URL('../../profiles/default.yaml', import.meta.url)), 'utf8')
    .replace('  local: null                          # 暂无本地端点；装了 Ollama 再填',
      '  local:\n    provider: openrouter\n    model: meta/muse-ember:floor\n    protocol: openai\n    baseUrl: https://openrouter.ai/api/v1\n    contextWindow: 1048576\n    thinking: low');
  writeFileSync(join(cwd, 'profile.yaml'), profile);
  const env = { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused', MYOS_NEXUS_KEY: 'unused' };
  const out = execFileSync(process.execPath, [cli, '--plain', '--no-memory', '--tier', 'local', '--profile', join(cwd, 'profile.yaml')], {
    cwd, env, encoding: 'utf8', timeout: 15_000,
    input: ['/new', '/session', ''].join('\n'),
  });
  assert.match(out, /已开新会话 [0-9a-f]{8}/, out);
  assert.match(out, /openrouter\/meta\/muse-ember:floor/);
});

test('会话 id 不接受不存在的值', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myos-resume2-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [cli, '--plain', '--no-memory', '--resume', 'deadbeef'], {
    cwd, env: { ...process.env, MYOS_HOME: join(cwd, 'home'), DEEPSEEK_API_KEY: 'unused' }, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(r.status, 3);
  assert.match((r.stderr ?? '') + (r.stdout ?? ''), /没有会话 deadbeef/);
});
