// Pi free-candidate consent tests (offline): scope by cwd and route,
// explicit env consent, revocation, and fail-closed behavior on bad files.
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasFreeConsent, grantFreeConsent, revokeFreeConsent, readConsentFile, readConsentFileStatus, CONSENT_ENV } from '../../src/pi-route/consent.ts';

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'pi-route-consent-'));
}

test('no consent by default', () => {
  assert.equal(hasFreeConsent(dir(), '/proj', 'narrate'), false);
});

test('grant covers only its cwd and route scope', () => {
  const d = dir();
  grantFreeConsent(d, '/proj', 'narrate', new Date('2026-12-10T12:00:00Z'));
  assert.equal(hasFreeConsent(d, '/proj', 'narrate'), true);
  assert.equal(hasFreeConsent(d, '/proj', 'code'), false);
  assert.equal(hasFreeConsent(d, '/other', 'narrate'), false);
});

test('revoke blocks again and is auditable through the file', () => {
  const d = dir();
  grantFreeConsent(d, '/proj', 'narrate', new Date('2026-12-10T12:00:00Z'));
  revokeFreeConsent(d, '/proj', 'narrate', new Date('2026-12-10T13:00:00Z'));
  assert.equal(hasFreeConsent(d, '/proj', 'narrate'), false);
  assert.deepEqual(readConsentFile(d), {
    version: 1,
    grants: [],
    revocations: [{ scope: '/proj', route: 'narrate', revokedAt: '2026-12-10T13:00:00.000Z' }],
  });
});

test('explicit env consent grants without a file', () => {
  const d = dir();
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), true);
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '0' }), false);
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', {}), false);
});

test('corrupt consent file fails closed', () => {
  const d = dir();
  writeFileSync(join(d, 'consent.json'), 'not json', 'utf8');
  assert.equal(hasFreeConsent(d, '/proj', 'narrate'), false);
  assert.equal(readConsentFile(d), undefined);
});

test('corrupt consent file also denies env consent', () => {
  const d = dir();
  writeFileSync(join(d, 'consent.json'), 'not json', 'utf8');
  // A corrupt file is not "missing": it must win over a loose env grant,
  // otherwise a prior revocation hidden by corruption would be re-enabled.
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), false);
});

test('missing consent file still honors env consent', () => {
  const d = dir();
  // No file at all is the only case env consent may grant without a file.
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), true);
});

test('corrupt file after revoke keeps free blocked under env consent', () => {
  const d = dir();
  grantFreeConsent(d, '/proj', 'narrate');
  revokeFreeConsent(d, '/proj', 'narrate');
  writeFileSync(join(d, 'consent.json'), '{broken', 'utf8');
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), false);
});

test('deny-free revocation wins even when env consent is 1', () => {
  const d = dir();
  revokeFreeConsent(d, '/proj', 'narrate');
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), false);
  // Other scopes stay allowed through env.
  assert.equal(hasFreeConsent(d, '/other', 'narrate', { [CONSENT_ENV]: '1' }), true);
  assert.equal(hasFreeConsent(d, '/proj', 'code', { [CONSENT_ENV]: '1' }), true);
});

test('a later explicit grant clears a previous revocation', () => {
  const d = dir();
  revokeFreeConsent(d, '/proj', 'narrate');
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), false);
  grantFreeConsent(d, '/proj', 'narrate', new Date('2026-12-10T12:00:00Z'));
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', {}), true);
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), true);
});

test('grant and revoke refuse to overwrite a corrupt consent file', () => {
  const d = dir();
  writeFileSync(join(d, 'consent.json'), '{corrupt', 'utf8');
  assert.throws(() => grantFreeConsent(d, '/proj', 'narrate'), /corrupt/i);
  assert.throws(() => revokeFreeConsent(d, '/proj', 'narrate'), /corrupt/i);
  // The corrupt bytes are left untouched so a human can inspect/repair them.
  assert.equal(readConsentFileStatus(d).status, 'invalid');
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), false);
});

test('cross-route grant on a corrupt file cannot resurrect a revoked route', () => {
  const d = dir();
  revokeFreeConsent(d, '/proj', 'narrate');
  writeFileSync(join(d, 'consent.json'), '{corrupt after revoke', 'utf8');
  // Granting a different route must not rebuild the file and drop the
  // narrate revocation hidden by the corruption.
  assert.throws(() => grantFreeConsent(d, '/proj', 'code'), /corrupt/i);
  assert.throws(() => revokeFreeConsent(d, '/proj', 'code'), /corrupt/i);
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), false);
  assert.equal(hasFreeConsent(d, '/proj', 'code', { [CONSENT_ENV]: '1' }), false);
});

test('revoke after env-only use blocks a later retry dispatch', () => {
  const d = dir();
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), true);
  revokeFreeConsent(d, '/proj', 'narrate');
  assert.equal(hasFreeConsent(d, '/proj', 'narrate', { [CONSENT_ENV]: '1' }), false);
});
