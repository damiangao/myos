// mocks: none - real model (skipped unless MYOS_INTEGRATION=1)
// proves: `myos run` executes agent nodes (review #7); one-shot runs write their own store and leave chat sessions alone
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const enabled = process.env.MYOS_INTEGRATION === '1';

test('recipe 里的 agent.session 节点能跑通，并落在独立会话库', { skip: !enabled && '需要 MYOS_INTEGRATION=1' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rcp-'));
  const home = mkdtempSync(join(tmpdir(), 'rcp-home-'));
  writeFileSync(join(dir, 'r.yaml'), `recipe: 1
id: smoke
harness:
  tier: weak
state:
  answer: { type: text }
nodes:
  - id: ask
    uses: agent.session@1
    with:
      prompt: "只回复两个字：收到"
    outputs: [answer]
asserts:
  rubric: smoke@1
out:
  answer: "\${answer}"
`);
  const out = execFileSync(process.execPath, [join(import.meta.dirname, '../../src/cli.ts'), 'run', 'r.yaml', '--home', home], {
    cwd: dir, encoding: 'utf8', timeout: 180_000,
  });
  assert.match(out, / ok\s*$/);

  const events = readdirSync(join(home, 'events'))
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => readFileSync(join(home, 'events', f), 'utf8'))
    .join('\n');
  assert.match(events, /node\.succeeded/);
  assert.match(events, /收到/);
  const dbs = readdirSync(join(home, 'harness')).filter((f) => /^session-run-.*\.sqlite$/.test(f));
  assert.equal(dbs.length, 1, '一次性运行应写自己的会话库');
});

test('两次一次性运行互不可见（与 pi -p 一致）', { skip: !enabled && '需要 MYOS_INTEGRATION=1' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'iso-'));
  const home = mkdtempSync(join(tmpdir(), 'iso-home-'));
  const cli = join(import.meta.dirname, '../../src/cli.ts');
  const run = (m: string) => execFileSync(process.execPath, [cli, 'chat', m, '--home', home, '--no-memory'], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
  run('记住这个数字：4729。只回复：好');
  const second = run('我上一条消息里的数字是多少？不知道就只回答：不知道');
  assert.doesNotMatch(second, /4729/, '上一次运行的内容泄漏进了这一次');
});
