/**
 * User tier defaults (~/.myos/tiers.yaml): roundtrip, missing/invalid files.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTierDefaults, writeTierDefaults } from '../../src/harness/tiers.ts';

test('missing file → no overrides', () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-tiers-'));
  assert.deepEqual(readTierDefaults(home), {});
});

test('invalid file → no overrides, no throw', () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-tiers-'));
  writeFileSync(join(home, 'tiers.yaml'), 'not: [valid');
  assert.deepEqual(readTierDefaults(home), {});
});

test('write then read roundtrips weak/strong', () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-tiers-'));
  writeTierDefaults(home, { weak: { model: 'muse', thinking: 'low' }, strong: { model: 'opus', thinking: 'high' } });
  assert.deepEqual(readTierDefaults(home), {
    weak: { model: 'muse', thinking: 'low' },
    strong: { model: 'opus', thinking: 'high' },
  });
});

test('entries without a model are dropped', () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-tiers-'));
  writeFileSync(join(home, 'tiers.yaml'), 'version: 1\nweak: { thinking: low }\nstrong: { model: opus }\n');
  const got = readTierDefaults(home);
  assert.equal(got.weak, undefined);
  assert.equal(got.strong?.model, 'opus');
});
