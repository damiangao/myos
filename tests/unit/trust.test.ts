// Unit assertion: project trust defaults to deny, inherits from ancestors, honors explicit overrides
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveTrust, saveTrust, findProtected } from '../../src/harness/trust.ts';

function project() {
  const root = mkdtempSync(join(tmpdir(), 'trust-'));
  const home = mkdtempSync(join(tmpdir(), 'trust-home-'));
  mkdirSync(join(root, 'skills', 'alpha'), { recursive: true });
  writeFileSync(join(root, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: x\n---\nbody');
  return { root, home };
}

test('有项目 skills 但未授权 → 默认拒绝', () => {
  const { root, home } = project();
  const d = resolveTrust(root, { home });
  assert.equal(d.hasProtected, true);
  assert.equal(d.granted, false);
  assert.equal(d.source, 'default');
});

test('--approve 覆盖', () => {
  const { root, home } = project();
  assert.equal(resolveTrust(root, { home, approve: true }).granted, true);
});

test('保存后，子目录继承最近的祖先决定', () => {
  const { root, home } = project();
  saveTrust(root, true, home);
  const sub = join(root, 'a', 'b');
  mkdirSync(sub, { recursive: true });
  const d = resolveTrust(sub, { home });
  assert.equal(d.granted, true);
  assert.equal(d.source, 'saved');
});

test('没有项目 skills → 无需信任，不算受保护', () => {
  const empty = mkdtempSync(join(tmpdir(), 'trust-empty-'));
  const d = resolveTrust(empty, { home: mkdtempSync(join(tmpdir(), 'th-')) });
  assert.equal(d.hasProtected, false);
});

test('findProtected 能定位 skills 目录', () => {
  const { root } = project();
  assert.equal(findProtected(root).dirs.length, 1);
});

// --- review #3: user-level skills are not project resources ---
test('homedir 本身及其上的目录不算项目受保护资源', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  const prev = process.env.HOME;
  process.env.HOME = home;
  try {
    mkdirSync(join(home, '.claude/skills/s'), { recursive: true });
    writeFileSync(join(home, '.claude/skills/s/SKILL.md'), '# s');
    const proj = join(home, 'work/p');
    mkdirSync(proj, { recursive: true });
    const fp = findProtected(proj);
    assert.deepEqual(fp.dirs, [], '~/.claude/skills 被误判成项目资源');
    assert.equal(resolveTrust(proj, { home }).hasProtected, false);
  } finally {
    if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
  }
});

test('项目内 .myos/extensions：默认拒绝，/trust 存到项目根后生效', () => {
  const root = mkdtempSync(join(tmpdir(), 'proj-'));
  const sub = join(root, 'a/b');
  mkdirSync(sub, { recursive: true });
  mkdirSync(join(root, '.myos/extensions'), { recursive: true });
  writeFileSync(join(root, '.myos/extensions/x.mjs'), 'export const extension={name:"x",tools:[]}');
  const th = mkdtempSync(join(tmpdir(), 'th-'));
  const fp = findProtected(sub);
  assert.equal(fp.saveDir, root, '保存点必须是能查到它的祖先，而不是 .myos 子目录');
  assert.equal(resolveTrust(sub, { home: th }).granted, false);
  saveTrust(fp.saveDir!, true, th);
  const after = resolveTrust(sub, { home: th });
  assert.equal(after.granted, true);
  assert.equal(after.source, 'saved');
});
