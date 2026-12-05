import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/db.js', () => ({ db: {}, transaction: vi.fn() }));
vi.mock('../src/env.js', () => ({
  publicApiUrl: (path: string) => 'https://api.example.test' + path,
}));
import { activePlusBadgeSQL } from '../src/plus-badge.js';
import { publicUser, type UserRow } from '../src/auth-service.js';
describe('public Plus badge projection', () => {
  it('selects active subscriptions by account PK and excludes revoked or deleted accounts', () => {
    const sql = activePlusBadgeSQL('u.id');
    expect(sql).toContain('badge_subscription.user_id=u.id');
    expect(sql).toContain('revoked_at IS NULL');
    expect(sql).toContain('lifetime OR badge_subscription.expires_at>now()');
    expect(sql).toContain('badge_account.deleted_at IS NULL');
    expect(() => activePlusBadgeSQL('u.id; DROP TABLE users')).toThrow(
      'Invalid badge SQL identifier',
    );
  });
  it('exposes only a boolean badge and never the subscription lifetime, expiry or audit reason', () => {
    const user = {
      id: '10000000-0000-4000-8000-000000000001',
      email: 'self@example.test',
      username: 'self_user',
      display_name: 'Self',
      email_verified_at: new Date(),
      avatar_data: null,
      cover_data: null,
      bio: null,
      created_at: new Date(),
      updated_at: new Date(),
      has_plus: true,
      lifetime: true,
      expires_at: new Date(),
      reason: 'private admin reason',
    } as unknown as UserRow;
    const profile = publicUser(user);
    expect(profile.hasPlus).toBe(true);
    expect(profile).not.toHaveProperty('lifetime');
    expect(profile).not.toHaveProperty('expires_at');
    expect(profile).not.toHaveProperty('reason');
    expect(publicUser({ ...user, has_plus: false }).hasPlus).toBe(false);
  });
});
