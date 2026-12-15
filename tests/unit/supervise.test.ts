// Unit assertion: supervisor rollback and scene capture (runs in a temp git repo, never the worktree)
import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error .mjs has no type declarations
import { rollback, head, isGit, saveScene, isDirty, quarantine, isExpectedExit, EXPECTED_EXIT_CODES, parseExpectedExitMarker, classifyExit } from '../../bin/supervise.mjs';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function repo() {
  const d = mkdtempSync(join(tmpdir(), 'sup-'));
  git(d, 'init', '-q');
  git(d, 'config', 'user.email', 't@t');
  git(d, 'config', 'user.name', 't');
  mkdirSync(join(d, 'src'), { recursive: true });
  writeFileSync(join(d, 'src', 'a.js'), 'export const v = 1;\n');
  git(d, 'add', '-A');
  git(d, 'commit', '-qm', 'v1');
  return d;
}

test('回滚只恢复我们自己的路径', () => {
  const d = repo();
  const v1 = head(d)!;
  writeFileSync(join(d, 'src', 'a.js'), 'broken(\n');
  writeFileSync(join(d, 'user-note.md'), '我的笔记\n');
  git(d, 'add', '-A');
  git(d, 'commit', '-qm', 'v2');

  rollback(d, v1);
  assert.match(readFileSync(join(d, 'src', 'a.js'), 'utf8'), /v = 1/);   // code rolled back
  assert.match(readFileSync(join(d, 'user-note.md'), 'utf8'), /我的笔记/); // user file untouched
});

test('现场保存成 patch，不丢改动', () => {
  const d = repo();
  writeFileSync(join(d, 'src', 'a.js'), 'export const v = 2;\n');
  const p = saveScene(d)!;
  assert.ok(p);
  const dir = join(p, '..');
  const files = readdirSync(dir);
  assert.ok(files.some((f) => f.endsWith('.patch')));
});

test('isGit 能识别仓库', () => {
  assert.equal(isGit(repo()), true);
  assert.equal(isGit(mkdtempSync(join(tmpdir(), 'nogit-'))), false);
});

// --- review #6: a crash with uncommitted self-edits must quarantine the worktree (the common case) ---
test('未提交的改动能被隔离：新建文件也算，且可逆', () => {
  const d = repo();
  writeFileSync(join(d, 'src', 'a.js'), 'export const v = 2; // a broken edit\n');
  writeFileSync(join(d, 'src', 'new.js'), 'export const n = 1;\n');   // untracked file
  assert.equal(isDirty(d), true);

  const q = quarantine(d);
  assert.equal(q.ok, true);
  assert.equal(isDirty(d), false, '隔离后工作区应为干净');
  assert.equal(readFileSync(join(d, 'src', 'a.js'), 'utf8').includes('v = 1'), true);
  assert.equal(existsSync(join(d, 'src', 'new.js')), false, '未跟踪文件也应被 stash 走');

  // reversible: recoverable from the stash
  assert.match(git(d, 'stash', 'list'), /myos-broken-/);
  git(d, 'stash', 'pop');
  assert.equal(readFileSync(join(d, 'src', 'a.js'), 'utf8').includes('v = 2'), true);
});

test('干净工作区不会被误判为脏', () => {
  const d = repo();
  assert.equal(isDirty(d), false);
});

test('expected exits are propagated without crash handling', () => {
  // Codes 1-5 are expected only together with the child's marker: a real
  // Node crash also exits 1, so a bare 1 must be a crash, not expected.
  for (const code of [1, 2, 3, 4, 5]) {
    assert.equal(isExpectedExit(code, code), true, `marked code ${code} must be expected`);
    assert.equal(isExpectedExit(code), false, `unmarked code ${code} must be a crash`);
  }
  assert.equal(isExpectedExit(0), true, 'code 0 is a controlled exit');
  assert.equal(isExpectedExit(999, 999), false);
  assert.equal(EXPECTED_EXIT_CODES.has(3), true, 'exit 3 (environment) must not trigger rollback');
  assert.equal(EXPECTED_EXIT_CODES.has(2), true, 'exit 2 (usage) must not trigger rollback');
});

test('classifyExit separates signals and marker exits', () => {
  assert.equal(parseExpectedExitMarker('[MYOS_EXPECTED_EXIT code=1]'), 1);
  assert.equal(parseExpectedExitMarker('some other line'), undefined);
  assert.equal(classifyExit({ code: 1, signal: null, expectedExitCode: 1 }), 'expected');
  assert.equal(classifyExit({ code: 1, signal: null, expectedExitCode: undefined }), 'crash');
  assert.equal(classifyExit({ code: null, signal: 'SIGINT', expectedExitCode: undefined }), 'expected');
  assert.equal(classifyExit({ code: null, signal: 'SIGTERM', expectedExitCode: undefined }), 'crash');
  assert.equal(classifyExit({ code: null, signal: 'SIGKILL', expectedExitCode: undefined }), 'crash');
});

// Real subprocess regressions, fully isolated: HOME and --root both point
// at temp dirs, so the supervisor's stash/rollback can never touch the
// real worktree or the real ~/.myos.
const SUPERVISE = new URL('../../bin/supervise.mjs', import.meta.url).pathname;

function supRepo(childBody: string) {
  const d = mkdtempSync(join(tmpdir(), 'sup-child-'));
  git(d, 'init', '-q');
  git(d, 'config', 'user.email', 't@t');
  git(d, 'config', 'user.name', 't');
  mkdirSync(join(d, 'src'), { recursive: true });
  mkdirSync(join(d, 'node_modules'), { recursive: true });
  mkdirSync(join(d, 'tests', 'unit'), { recursive: true });
  writeFileSync(join(d, 'src', 'cli.ts'), childBody);
  writeFileSync(join(d, 'tests', 'unit', 'fake.test.ts'), "import { test } from 'node:test';\ntest('ok', () => {});\n");
  git(d, 'add', '-A');
  git(d, 'commit', '-qm', 'v1');
  return d;
}

function runSup(root: string, home: string) {
  return spawnSync(process.execPath, [SUPERVISE, '--root', root], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 30_000,
  });
}

function freshHome() {
  return mkdtempSync(join(tmpdir(), 'sup-home-'));
}

function brokenPatches(home: string) {
  const dir = join(home, '.myos', 'broken');
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.patch')) : [];
}

test('real subprocess: marked business exit 1 is expected, never quarantined', () => {
  // The marker travels on the independent fd 3 pipe, never on stderr.
  const root = supRepo("import { writeFileSync } from 'node:fs';\nwriteFileSync(3, '[MYOS_EXPECTED_EXIT code=1]\\n');\nprocess.exit(1);\n");
  const home = freshHome();
  writeFileSync(join(root, 'src', 'broken.js'), 'dirty\n');
  assert.equal(isDirty(root), true);
  const r = runSup(root, home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /预期退出/);
  assert.ok(!r.stderr.includes('MYOS_EXPECTED_EXIT'), 'marker must not leak onto the inherited stderr');
  assert.equal(existsSync(join(root, 'src', 'broken.js')), true, 'expected exit must not stash');
  assert.equal(git(root, 'stash', 'list'), '');
  assert.deepEqual(brokenPatches(home), []);
});

test('real subprocess: a marker printed on stderr cannot fake an expected exit', () => {
  // Stderr is inherited and never parsed: business output that happens to
  // look like a marker must not downgrade a crash into an expected exit.
  const root = supRepo("import { writeFileSync } from 'node:fs';\nwriteFileSync(2, '[MYOS_EXPECTED_EXIT code=1]\\n');\nprocess.exit(1);\n");
  const home = freshHome();
  writeFileSync(join(root, 'src', 'broken.js'), 'dirty\n');
  const r = runSup(root, home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /异常退出/);
  assert.ok(brokenPatches(home).length >= 1, 'unmarked exit must save the scene');
  assert.match(git(root, 'stash', 'list'), /myos-broken-/);
});

test('real subprocess: newline-free stderr prompt is visible before input', async () => {
  // The recovery prompt has no trailing newline; with stderr piped and
  // line-buffered it would stay invisible until the stream ends. With
  // stderr inherited it must arrive while the child still waits for input.
  const root = supRepo([
    "import { createInterface } from 'node:readline';",
    "process.stderr.write('PROMPT-NO-NL: ');",
    "const rl = createInterface({ input: process.stdin, output: process.stderr });",
    "rl.question('', (line) => { process.stderr.write('GOT:' + line + '\\n'); process.exit(0); });",
    '',
  ].join('\n'));
  const home = freshHome();
  const child = spawn(process.execPath, [SUPERVISE, '--root', root], {
    cwd: root, env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  const exited = new Promise<number | null>((res) => child.on('exit', (code) => res(code)));
  const deadline = Date.now() + 20_000;
  while (!stderr.includes('PROMPT-NO-NL: ') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(stderr.includes('PROMPT-NO-NL: '), `prompt must be visible before input, got: ${JSON.stringify(stderr)}`);
  assert.ok(!stderr.includes('GOT:'), 'child must still be waiting for input');
  child.stdin.write('continue\n');
  const code = await exited;
  assert.equal(code, 0, `supervisor must exit 0 after the answer, stderr: ${stderr}`);
  assert.ok(stderr.includes('GOT:continue'), 'the answer must reach the waiting child');
  assert.deepEqual(brokenPatches(home), []);
});

test('real subprocess: uncaught Node exception is a crash and quarantines', () => {
  const root = supRepo("throw new Error('boom-crash');\n");
  const home = freshHome();
  writeFileSync(join(root, 'src', 'broken.js'), 'dirty\n');
  const r = runSup(root, home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /异常退出/);
  assert.ok(brokenPatches(home).length >= 1, 'crash must save the scene');
  assert.match(git(root, 'stash', 'list'), /myos-broken-/);
  assert.equal(isDirty(root), false, 'crash must quarantine the dirty worktree');
});

test('real subprocess: SIGTERM is a crash but SIGINT stays an interrupt', () => {
  const termRoot = supRepo("process.kill(process.pid, 'SIGTERM');\n");
  const termHome = freshHome();
  const term = runSup(termRoot, termHome);
  assert.equal(term.status, 1);
  assert.match(term.stderr, /异常退出.*SIGTERM|signal SIGTERM/);
  assert.ok(brokenPatches(termHome).length >= 1, 'signal crash must save the scene');

  const intRoot = supRepo("process.kill(process.pid, 'SIGINT');\n");
  const intHome = freshHome();
  const intr = runSup(intRoot, intHome);
  assert.equal(intr.status, 130);
  assert.deepEqual(brokenPatches(intHome), []);
  const state = JSON.parse(readFileSync(join(intHome, '.myos', 'state.json'), 'utf8'));
  assert.equal(state.lastGood, head(intRoot));
});

test('real subprocess: clean 0 marks lastGood without a marker', () => {
  const root = supRepo('process.exit(0);\n');
  const home = freshHome();
  const r = runSup(root, home);
  assert.equal(r.status, 0);
  assert.deepEqual(brokenPatches(home), []);
  const state = JSON.parse(readFileSync(join(home, '.myos', 'state.json'), 'utf8'));
  assert.equal(state.lastGood, head(root));
});
