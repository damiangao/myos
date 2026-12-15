// Appearance-aware theme: light headings are readable amber, code is soft purple, dark stays readable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectAppearance, fallbackMarkdown, terminalThemes, toolBlockBackground } from '../../src/tui/theme.ts';

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

test('detectAppearance respects MYOS_THEME override', () => {
  assert.equal(detectAppearance({ MYOS_THEME: 'light' }), 'light');
  assert.equal(detectAppearance({ MYOS_THEME: 'dark' }), 'dark');
  assert.equal(detectAppearance({ MYOS_THEME: 'LIGHT' }), 'light');
});

test('detectAppearance follows the COLORFGBG background index', () => {
  assert.equal(detectAppearance({ COLORFGBG: '15;0' }), 'dark');
  assert.equal(detectAppearance({ COLORFGBG: '0;15' }), 'light');
  assert.equal(detectAppearance({ COLORFGBG: '8;7' }), 'light');
  assert.equal(detectAppearance({ COLORFGBG: '0;8' }), 'dark');
  assert.equal(detectAppearance({}), 'dark');
  assert.equal(detectAppearance({ COLORFGBG: '15;256' }), 'dark');
});

test('light fallback heading is amber and code is soft purple, never bare yellow or magenta', () => {
  const md = fallbackMarkdown('light');
  const heading = md.heading('title');
  const code = md.code('x');
  assert.ok(!heading.includes('\x1b[33m'), 'light heading must not be bright yellow 33');
  assert.ok(!code.includes('\x1b[35m'), 'light code must not be magenta 35');
  assert.ok(heading.startsWith('\x1b['), 'light heading is styled');
  assert.ok(code.startsWith('\x1b['), 'light code is styled');
  assert.equal(plain(code), 'x');
});

test('dark fallback stays readable', () => {
  const md = fallbackMarkdown('dark');
  assert.equal(plain(md.heading('title')), 'title');
  assert.equal(plain(md.code('x')), 'x');
});

test('tool block backgrounds differ per status and light/dark, and never reset the foreground', () => {
  // Success and failure tints must be distinguishable in both appearances.
  for (const appearance of ['light', 'dark'] as const) {
    const done = toolBlockBackground(appearance, 'done')('x');
    const failed = toolBlockBackground(appearance, 'failed')('x');
    const running = toolBlockBackground(appearance, 'running')('x');
    assert.ok(done.includes('48;2;'), 'the done block paints a background');
    assert.ok(failed.includes('48;2;'), 'the failed block paints a background');
    assert.ok(running.includes('48;2;'), 'the running block paints a background');
    assert.notEqual(done, failed, 'success and failure must not share a block color');
    assert.notEqual(done, running, 'success and running must not share a block color');
    assert.ok(!done.includes('\x1b[0m'), 'a bare reset would clear styling on the same line');
    assert.ok(done.endsWith('\x1b[49m'), 'the paint resets background only');
    assert.equal(done.replace(/\x1b\[[0-9;]*m/g, ''), 'x');
  }
  assert.notEqual(toolBlockBackground('light', 'done')('x'), toolBlockBackground('dark', 'done')('x'), 'light and dark blocks must differ');
  // One paint per appearance and status, so a tick never re-wraps lines.
  assert.equal(toolBlockBackground('dark', 'done'), toolBlockBackground('dark', 'done'));
});

test('light pi themes expose distinct amber heading and purple code colors', async () => {
  const themes = await terminalThemes({ MYOS_THEME: 'light' });
  assert.equal(themes.appearance, 'light');
  assert.equal(plain(themes.markdown.heading('h')), 'h');
  assert.equal(plain(themes.markdown.code('c')), 'c');
  assert.ok(themes.markdown.heading('h').includes('\x1b['));
  assert.ok(themes.markdown.code('c').includes('\x1b['));
  assert.notEqual(themes.markdown.heading('h'), themes.markdown.code('c'));
  const dark = await terminalThemes({ MYOS_THEME: 'dark' });
  assert.equal(dark.appearance, 'dark');
  assert.equal(plain(dark.markdown.heading('h')), 'h');
});
