import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../src/authorization.js', () => ({ getRegisteredPlusBadges: mocks.read }));
import { refreshActivePlusBadges } from '../src/plus-badge-refresh.js';
describe('active-call Plus badge refresh', () => {
  beforeEach(() => vi.resetAllMocks());
  it('batches active account IDs and applies authoritative booleans', async () => {
    const ids = Array.from({ length: 1501 }, (_, i) => String(i));
    mocks.read.mockImplementation(
      async (batch: string[]) => new Map(batch.map((id) => [id, false])),
    );
    const manager = { registeredAccountIds: () => ids, refreshPlusBadges: vi.fn() };
    await refreshActivePlusBadges(manager);
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(mocks.read.mock.calls.map((call) => call[0].length)).toEqual([1000, 501]);
    expect(manager.refreshPlusBadges).toHaveBeenCalledTimes(2);
  });
  it('keeps the current badge during an API outage and accepts a later revoke refresh', async () => {
    const manager = { registeredAccountIds: () => ['user'], refreshPlusBadges: vi.fn() };
    mocks.read.mockResolvedValueOnce(null);
    await refreshActivePlusBadges(manager);
    expect(manager.refreshPlusBadges).not.toHaveBeenCalled();
    mocks.read.mockResolvedValueOnce(new Map([['user', false]]));
    await refreshActivePlusBadges(manager);
    expect(manager.refreshPlusBadges).toHaveBeenCalledWith(new Map([['user', false]]));
  });
});
