// Card 2 provider rule pack tests (offline): DeepSeek UTC peak windows,
// weekend/holiday/expiry behavior, OpenRouter free quota parsing, overrides.
import { test } from 'node:test';
import assert from 'node:assert';
import {
  DEEPSEEK_RULE_PACK, deepseekPeakAt, deepseekPriceFactorAt, applyDeepseekDefaults,
  deepseekOffpeakSchedule,
} from '../../src/route-core/providers/deepseek.ts';
import {
  OPENROUTER_RULE_PACK, openrouterFreeDefaults, parseOpenrouterKeyObservation,
  openrouterDailyFallback, applyOpenrouterDefaults,
} from '../../src/route-core/providers/openrouter.ts';
import YAML from 'yaml';
import { parsePolicy } from '../../src/route-core/policy.ts';
import { resolveRoute } from '../../src/route-core/resolve.ts';

const cal = { timezone: 'Asia/Shanghai', validUntil: '2026-12-31', holidays: ['2026-10-01'] };

test('deepseek peak windows: UTC boundaries 00:59/01:00/04:00/06:00/10:00', () => {
  const at = (t: string) => deepseekPeakAt(new Date(`2026-12-21T${t}Z`), cal).peak; // Monday
  assert.equal(at('00:59'), false);
  assert.equal(at('01:00'), true);
  assert.equal(at('03:59'), true);
  assert.equal(at('04:00'), false);
  assert.equal(at('05:59'), false);
  assert.equal(at('06:00'), true);
  assert.equal(at('09:59'), true);
  assert.equal(at('10:00'), false);
});

test('deepseek weekend is off-peak all day, price factor 0.5', () => {
  const sat = new Date('2026-12-19T02:00:00Z'); // Saturday
  assert.equal(deepseekPeakAt(sat, cal).peak, false);
  assert.equal(deepseekPriceFactorAt(sat, cal), 0.5);
  assert.equal(deepseekPriceFactorAt(new Date('2026-12-21T02:00:00Z'), cal), 1, 'peak uses list price');
});

test('deepseek holiday (in calendar timezone) is off-peak; expired/missing calendar warns and is non-holiday', () => {
  // 2026-10-01 in Shanghai is still 2026-09-30 in UTC; the holiday date must be
  // evaluated in the calendar zone, so a UTC instant on Sep 30 evening is a holiday.
  const holiday = deepseekPeakAt(new Date('2026-09-30T18:00:00Z'), cal);
  assert.equal(holiday.peak, false, 'Shanghai 2026-10-02 02:00 is not the holiday; check the boundary case below');
  const holiday2 = deepseekPeakAt(new Date('2026-09-30T16:30:00Z'), cal); // Shanghai 2026-10-01 00:30
  assert.equal(holiday2.peak, false);
  assert.equal(holiday2.holiday, true);
  const expired = deepseekPeakAt(new Date('2027-10-01T02:00:00Z'), { ...cal, holidays: ['2027-10-01'] });
  assert.equal(expired.holiday, false, 'expired calendar never counts as holiday');
  assert.ok(expired.warnings.some((w) => /expired/.test(w)));
  const missing = deepseekPeakAt(new Date('2026-12-21T02:00:00Z'), undefined);
  assert.equal(missing.peak, true, 'missing calendar: weekday peak still applies');
  assert.ok(missing.warnings.some((w) => /missing/.test(w)));
});

test('deepseek pack is versioned, dated and overridable; defaults fill a policy fragment', () => {
  assert.equal(DEEPSEEK_RULE_PACK.id, 'deepseek');
  assert.ok(DEEPSEEK_RULE_PACK.version >= 1);
  assert.equal(DEEPSEEK_RULE_PACK.offpeakFactor, 0.5);
  const frag = applyDeepseekDefaults({ version: 1, accounts: { d: { provider: 'deepseek' } }, offers: {}, routes: {} } as any);
  assert.equal(frag.schedules['deepseek-offpeak'].timezone, 'UTC');
  assert.deepEqual(frag.schedules['deepseek-offpeak'].peak.windows, ['01:00-04:00', '06:00-10:00']);
  // User override wins: an explicit schedule is not replaced.
  const overridden = applyDeepseekDefaults({ schedules: { 'deepseek-offpeak': { timezone: 'UTC', peak: { weekdays: ['Mon'], windows: ['00:00-01:00'] } } } } as any);
  assert.deepEqual(overridden.schedules['deepseek-offpeak'].peak.windows, ['00:00-01:00']);
  assert.deepEqual(deepseekOffpeakSchedule().peak.windows, ['01:00-04:00', '06:00-10:00']);
});

test('openrouter free defaults: 20 RPM, daily fallback 50, explicit override to 1000', () => {
  assert.deepEqual(openrouterFreeDefaults(), { rpm: 20, daily: 50 });
  assert.equal(openrouterDailyFallback({}), 50);
  assert.equal(openrouterDailyFallback({ daily: 1000 }), 1000);
  assert.equal(openrouterDailyFallback({ daily: 50 }), 50);
});

test('openrouter nested free_model_daily_requests parsing; malformed never implies unlimited or 1000', () => {
  assert.deepEqual(
    parseOpenrouterKeyObservation({ data: { free_model_daily_requests: { limit: 50, remaining: 37 } } }),
    { dailyLimit: 50, dailyRemaining: 37 },
  );
  assert.deepEqual(
    parseOpenrouterKeyObservation({ free_model_daily_requests: { limit: 1000, remaining: 900 } }),
    { dailyLimit: 1000, dailyRemaining: 900 },
  );
  const num = parseOpenrouterKeyObservation({ free_model_daily_requests: 42 });
  assert.equal(num.dailyRemaining, 42);
  for (const bad of [null, undefined, {}, { free_model_daily_requests: null }, { free_model_daily_requests: { limit: 'x' } }, { data: {} }, 'junk', 7]) {
    const obs = parseOpenrouterKeyObservation(bad);
    assert.equal(obs.dailyLimit, undefined, `malformed ${JSON.stringify(bad)} must not invent a limit`);
    assert.equal(obs.dailyRemaining, undefined);
  }
  assert.equal(OPENROUTER_RULE_PACK.id, 'openrouter');
  assert.ok(OPENROUTER_RULE_PACK.version >= 1);
});

test('openrouter defaults fill limit but never override explicit policy values', () => {
  const frag = applyOpenrouterDefaults({ limits: {} } as any, 'openrouter-main');
  assert.equal(frag.limits['openrouter-free'].rpm, 20);
  assert.equal(frag.limits['openrouter-free'].daily, 50);
  const explicit = applyOpenrouterDefaults({ limits: { 'openrouter-free': { account: 'openrouter-main', scope: 'account', type: 'request-quota', daily: 1000 } } } as any, 'openrouter-main');
  assert.equal(explicit.limits['openrouter-free'].daily, 1000);
});

test('provider packs compose with the resolver: no network, deterministic decisions', () => {
  const raw = applyOpenrouterDefaults(applyDeepseekDefaults({
    version: 1,
    accounts: { o: { provider: 'openrouter' }, d: { provider: 'deepseek' } },
    calendars: { 'cn-2026': cal },
    offers: {
      free: { provider: 'openrouter', account: 'o', model: 'm/free', limit: 'openrouter-free' },
      ds: { provider: 'deepseek', account: 'd', model: 'deepseek-flash', price: { input: 0.3, output: 1.2 }, discounts: [{ when: { schedule: 'deepseek-offpeak' }, factor: 0.5 }] },
      paid: { provider: 'openrouter', account: 'o', model: 'm/paid' },
    },
    routes: { w: { candidates: [{ use: 'free' }, { use: 'ds', when: { schedule: 'deepseek-offpeak' } }, { use: 'paid' }] } },
  } as any), 'o');
  const policy = parsePolicy(YAML.stringify(raw));
  const r = resolveRoute(policy, 'w', { now: new Date('2026-12-21T20:00:00Z'), quota: { limits: { 'openrouter-free': { dailyRemaining: 0 } } } });
  assert.equal(r.status, 'selected');
  if (r.status === 'selected') { assert.equal(r.offer, 'ds'); assert.equal(r.priceFactor, 0.5); }
});
