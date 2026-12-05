/** Public entitlement projection. The expression is a code-owned SQL identifier, never user input. */
export function activePlusBadgeSQL(userIdExpression: string) {
  if (!/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/i.test(userIdExpression))
    throw new Error('Invalid badge SQL identifier');
  return `EXISTS (SELECT 1 FROM user_subscriptions badge_subscription JOIN users badge_account ON badge_account.id=badge_subscription.user_id AND badge_account.deleted_at IS NULL WHERE badge_subscription.user_id=${userIdExpression} AND badge_subscription.revoked_at IS NULL AND (badge_subscription.lifetime OR badge_subscription.expires_at>now()))`;
}
