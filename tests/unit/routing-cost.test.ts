// Card 6 cost tests (offline): estimated vs provider-reported cost are
// computed once and kept distinct; unknown price is unknown, never zero.
import { test } from 'node:test';
import assert from 'node:assert';
import { estimateCostFromDecision, type RoutingDecisionMeta } from '../../src/harness/routing.ts';

const meta = (over: Partial<RoutingDecisionMeta> = {}): RoutingDecisionMeta => ({
  route: 'r', offer: 'o', provider: 'p', account: 'a', model: 'm', thinking: 'max',
  price: { input: 0.3, output: 1.2, cacheRead: 0.03 }, priceFactor: 0.5, policyRev: 'rev', reasons: [],
  ...over,
});

test('estimated cost applies the factor exactly once', () => {
  const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 };
  assert.equal(estimateCostFromDecision(usage, meta()), 0.75); // (0.3 + 1.2) * 0.5
  assert.equal(estimateCostFromDecision(usage, meta({ priceFactor: 1 })), 1.5);
});

test('cache read pricing is honored separately', () => {
  const usage = { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 0 };
  assert.equal(estimateCostFromDecision(usage, meta()), 0.015);
});

test('missing price is unknown (undefined), never zero', () => {
  assert.equal(estimateCostFromDecision({ input: 100, output: 100 }, meta({ price: undefined })), undefined);
  assert.equal(estimateCostFromDecision(undefined, meta()), undefined);
  assert.equal(estimateCostFromDecision(null, meta()), undefined);
});

test('zero usage with a known price estimates zero (known, not unknown)', () => {
  assert.equal(estimateCostFromDecision({ input: 0, output: 0 }, meta()), 0);
});
