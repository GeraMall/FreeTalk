import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capacityApiSource } from './fixture-trust.mjs';

const original = "trustProxy: ['127.0.0.1', '::1'], rateLimit: { max: 120 }";
const lab = { GITHUB_ACTIONS: 'true', TRLKA_CAPACITY_LAB: 'isolated-ci' };
test('fixture build fails closed outside the explicit isolated CI', () => {
  assert.throws(() => capacityApiSource(original, {}));
  assert.throws(() => capacityApiSource(original, { GITHUB_ACTIONS: 'true' }));
  assert.throws(() => capacityApiSource(original, { TRLKA_CAPACITY_LAB: 'isolated-ci' }));
});
test('source drift fails closed instead of silently changing the measured policy', () => {
  assert.throws(() => capacityApiSource('trustProxy: true', lab));
  assert.throws(() => capacityApiSource(original + original, lab));
});
test('only the three fixture proxy peers are added; rate limits stay byte-identical', () => {
  const bundled = capacityApiSource(original, lab);
  assert.equal(bundled, "trustProxy: ['127.0.0.1', '::1', '127.0.0.5', '127.0.0.6', '127.0.0.7'], rateLimit: { max: 120 }");
});
