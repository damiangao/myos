// Upstream/report errors are whitelisted + redacted before they reach
// events or the terminal; a 403 region rejection keeps a manual hint.
import { test } from 'node:test';
import assert from 'node:assert';
import { redactSecrets, sanitizeFailureDetail, sanitizeReportError, sanitizeReportKind } from '../../src/harness/session.ts';
import { hasExplicitRegionSignal, normalizeRegionFailureMessage } from '../../src/harness/region.ts';

test('字符串错误保留 403/region 文案并追加手动换档提示', () => {
  const out = sanitizeFailureDetail('403 region unavailable');
  assert.ok(out?.includes('403'));
  assert.ok(out?.includes('region'));
  assert.ok(out?.includes('/model strong'));
  assert.ok(out?.includes('不会自动切换'));
});

test('403 permission errors do not imply regional restrictions', () => {
  const msg = sanitizeFailureDetail({ status: 403, message: 'Permission denied' });
  assert.match(msg!, /403/);
  assert.doesNotMatch(msg!, /地区受限|换档/);
  assert.match(sanitizeFailureDetail('This model is not available in your region.')!, /地区受限/);
});

test('对象错误只留白名单字段，密钥与头部被丢弃', () => {
  const out = sanitizeFailureDetail({
    status: 403,
    code: 'region_unavailable',
    message: 'region unavailable',
    apiKey: 'super-secret-key',
    headers: { authorization: 'Bearer abcdefghij' },
    request: { body: 'x' },
  });
  assert.ok(out?.includes('403') || out?.includes('region_unavailable'));
  assert.ok(!out?.includes('super-secret-key'));
  assert.ok(!out?.includes('abcdefghij'));
  assert.ok(!out?.includes('authorization'));
  assert.ok(out?.includes('/model strong'));
});

test('字符串里的密钥被脱敏，不原样进事件或终端', () => {
  const out = sanitizeFailureDetail('failed api_key=leakme12345 https://user:p4ss@example.com/v1 Bearer tokentokentoken');
  assert.ok(out);
  assert.ok(!out!.includes('leakme12345'));
  assert.ok(!out!.includes('p4ss'));
  assert.ok(!out!.includes('tokentokentoken'));
  assert.ok(out!.includes('[REDACTED]'));
});

test('redactSecrets 覆盖常见密钥形态', () => {
  assert.ok(!redactSecrets('sk-abcdefghijklmnop').includes('abcdefghijklmnop'));
  assert.ok(!redactSecrets('Authorization: abcdefghij').includes('abcdefghij'));
  assert.ok(redactSecrets('plain region text').includes('region'));
});

test('onReport 的 kind 白名单化、error 脱敏截断', () => {
  assert.equal(sanitizeReportKind('listener_error'), 'listener_error');
  assert.equal(sanitizeReportKind('bad kind!'), 'unknown');
  assert.equal(sanitizeReportKind(undefined), 'unknown');
  const err = sanitizeReportError(new Error('boom api_key=leakme12345'));
  assert.ok(!err.includes('leakme12345'));
  assert.ok(err.length <= 300);
});

test('真实形状：地区原因只在 metadata.raw 时仍提示换档，且不回显任何原始 metadata', () => {
  const raw = 'This model is not available in your region.';
  const fromObject = sanitizeFailureDetail({
    error: { code: 403, message: 'Provider returned error', metadata: { raw, provider_name: 'Meta' } },
  });
  const fromSdkString = sanitizeFailureDetail(
    `403: {"code":403,"message":"Provider returned error","metadata":{"raw":"${raw}","provider_name":"Meta"}}`,
  );
  for (const out of [fromObject, fromSdkString]) {
    assert.ok(out?.includes('403'), out);
    assert.match(out!, /地区受限/);
    assert.ok(out?.includes('/model strong'), out);
    assert.ok(!out?.includes(raw), 'metadata.raw must not be echoed');
    assert.ok(!out?.includes('Meta'), 'provider_name must not be echoed');
    assert.ok(!out?.includes('metadata'), 'metadata key must not be echoed');
  }
  // A non-region metadata.raw is not a region signal and is not echoed.
  const plain = sanitizeFailureDetail({
    error: { code: 403, message: 'Provider returned error', metadata: { raw: 'Something else entirely', provider_name: 'Meta' } },
  });
  assert.doesNotMatch(plain!, /地区受限|换档/);
  assert.ok(!plain?.includes('Something else entirely'));
  assert.ok(!plain?.includes('Meta'));
});

test('显式地区信号才归一化为不可重试的通用失败，不碰普通 403', () => {
  const sdk = '403: {"code":403,"message":"Provider returned error","metadata":{"raw":"This model is not available in your region.","provider_name":"Meta"}}';
  assert.equal(normalizeRegionFailureMessage(sdk), '403 region unavailable');
  assert.equal(normalizeRegionFailureMessage('403 Provider returned error'), undefined);
  assert.equal(normalizeRegionFailureMessage('403: {"message":"Permission denied"}'), undefined);
  assert.equal(hasExplicitRegionSignal('Permission denied'), false);
  assert.equal(hasExplicitRegionSignal('not available in your region'), true);
});

test('地区措辞只在非原因字段时不归一化，仅 message/metadata.raw 算原因', () => {
  // Region wording confined to non-cause fields: a whole-string scan
  // would mis-report a region rejection; field-scoped causes must not.
  const inProviderName = '403: {"code":403,"message":"Provider returned error","metadata":{"raw":"Permission denied","provider_name":"Region unavailable gateway"}}';
  const inMetadataNote = '403: {"code":403,"message":"Permission denied","metadata":{"note":"This model is not available in your region."}}';
  const typed = { error: { type: 'region_blocked', message: 'Forbidden' } };
  const wrapped = '403 ' + JSON.stringify(typed);
  assert.equal(normalizeRegionFailureMessage(wrapped), undefined);
  for (const detail of [typed, wrapped]) {
    assert.doesNotMatch(sanitizeFailureDetail(detail)!, /地区受限|换档/);
  }
  assert.equal(normalizeRegionFailureMessage(inProviderName), undefined);
  assert.equal(normalizeRegionFailureMessage(inMetadataNote), undefined);
  // Plain text is the reason itself, so it still normalizes; a malformed
  // body has no trustworthy cause field, so it does not.
  assert.equal(normalizeRegionFailureMessage('403 This model is not available in your region.'), '403 region unavailable');
  assert.equal(normalizeRegionFailureMessage('403: {"code":403,"message": broken}'), undefined);
});

test('SDK 附加原始 JSON 坏格式时只显示通用状态，不泄漏原文', () => {
  const truncated = '403: {"code":403,"message":"Provider returned error","metadata":{"raw":"This model is not available in your region.';
  const broken = '403: {"code":403,"message": broken, "apiKey":"leakme12345"}';
  for (const out of [sanitizeFailureDetail(truncated), sanitizeFailureDetail(broken)]) {
    assert.ok(out?.includes('403'), out);
    assert.ok(!out?.includes('{') && !out?.includes('}'), out);
    assert.ok(!out?.includes('raw') && !out?.includes('metadata'), out);
    assert.ok(!out?.includes('not available in your region'), out);
    assert.ok(!out?.includes('leakme12345'), out);
    assert.doesNotMatch(out!, /地区受限|换档/);
  }
});

test('空详情回退到安全 reason，非法 reason 不进输出', () => {
  assert.equal(sanitizeFailureDetail(undefined, 'failed'), 'failed');
  assert.equal(sanitizeFailureDetail(undefined, 'bad\nreason with spaces and symbols!!'), undefined);
  assert.equal(sanitizeFailureDetail(null), undefined);
});
