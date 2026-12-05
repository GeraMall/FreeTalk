import assert from 'node:assert/strict';

// The disposable proxy uses three source addresses to avoid a single ephemeral
// port pool. Production trusts 127.0.0.1 only; these fixture peers need the same
// forwarded-client interpretation so each synthetic account keeps its own limits.
export const fixtureProxyAddresses = ['127.0.0.5', '127.0.0.6', '127.0.0.7'];
export function capacityApiSource(source, environment = process.env) {
  assert.equal(environment.GITHUB_ACTIONS, 'true', 'Capacity bundle is CI-only');
  assert.equal(environment.TRLKA_CAPACITY_LAB, 'isolated-ci', 'Capacity bundle is lab-only');
  const anchor = "trustProxy: ['127.0.0.1', '::1']";
  assert.equal(source.split(anchor).length, 2, 'Expected exactly one production proxy policy');
  return source.replace(
    anchor,
    `trustProxy: ['127.0.0.1', '::1', ${fixtureProxyAddresses.map((ip) => `'${ip}'`).join(', ')}]`,
  );
}
