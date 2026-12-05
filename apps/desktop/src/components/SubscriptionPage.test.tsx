// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { PLAN_LIMITS, type AccountSubscription } from '@freetalk/protocol';
import { StorePage } from './StorePage';
import { subscriptionState } from '../lib/subscription-state';

afterEach(() => {
  cleanup();
  subscriptionState.set({ status: 'unavailable' });
  localStorage.clear();
});
describe('Trlka Plus storefront', () => {
  it('opens subscription with both unfinished catalogs locked and no pretend checkout', () => {
    render(<StorePage />);
    expect(
      (screen.getByRole('button', { name: 'Игры — скоро' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Интерфейс — скоро' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByRole('button', { name: 'Подписка' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(
      screen.getByRole('group', { name: 'Разделы магазина' }).querySelector('button')?.textContent,
    ).toBe('Подписка');
    expect(screen.getByRole('table').textContent).toContain('Качество голоса и камеры');
    expect(screen.getByText('199 ₽')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Оформление скоро откроется' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.queryByTitle('Подписка активна')).toBeNull();
  });
  it('shows an active badge only for a valid server-backed Plus expiry', () => {
    const value: AccountSubscription = {
      subscription: {
        plan: 'plus',
        displayName: 'Trlka Plus',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        status: 'active',
        source: 'admin',
      },
      limits: { ...PLAN_LIMITS.plus },
      offer: { name: 'Trlka Plus', priceRub: 199, period: 'month', checkoutAvailable: false },
      uploads: { chunkBytes: 8_388_608, resumableAvailable: true },
    };
    subscriptionState.set({ status: 'ready', value });
    render(<StorePage />);
    expect(screen.getByTitle('Подписка активна')).toBeTruthy();
    expect(screen.getByText('Ваш тариф')).toBeTruthy();
    expect(screen.queryByText('Оформление скоро откроется')).toBeNull();
    expect(
      [...screen.getByRole('group', { name: 'Разделы магазина' }).querySelectorAll('button')].at(-1)
        ?.textContent,
    ).toBe('Подписка');
  });
});
