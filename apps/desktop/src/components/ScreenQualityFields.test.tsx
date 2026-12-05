// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FILE_UPLOAD_CHUNK_BYTES,
  PLAN_LIMITS,
  TRLKA_PLUS_PRICE_RUB,
  type AccountSubscription,
} from '@freetalk/protocol';
import { subscriptionState } from '../lib/subscription-state';
import { subscribeSubscriptionStoreRequest } from '../lib/subscription-navigation';
import { appLanguages, changeAppLanguage, t } from '../lib/app-language';
import subscriptionTranslations from '../lib/subscription-translations.json';
import { ScreenQualityFields } from './ScreenQualityFields';

function policy(plan: 'basic' | 'plus', lifetime = false): AccountSubscription {
  return {
    subscription: {
      plan,
      displayName: plan === 'plus' ? 'Trlka Plus' : 'Basic',
      source: plan === 'plus' ? 'admin' : 'none',
      status: 'active',
      lifetime,
      expiresAt:
        plan === 'plus' && !lifetime ? new Date(Date.now() + 86400000).toISOString() : null,
    },
    limits: { ...PLAN_LIMITS[plan] },
    offer: {
      name: 'Trlka Plus',
      priceRub: TRLKA_PLUS_PRICE_RUB,
      period: 'month',
      checkoutAvailable: false,
    },
    uploads: { chunkBytes: FILE_UPLOAD_CHUNK_BYTES, resumableAvailable: true },
  };
}
const quality = {
  screenResolution: '720p',
  screenFrameRate: 30,
  screenContentMode: 'text',
} as const;
afterEach(() => {
  cleanup();
  localStorage.clear();
  subscriptionState.set({ status: 'unavailable' });
});

describe('quality choices and Plus offer', () => {
  it.each([
    ['Максимальное разрешение', 'Full HD · 1920×1080 · Plus'],
    ['Максимальное разрешение', '2K · 2560×1440 · Plus'],
    ['Частота кадров', '60 FPS · плавно · Plus'],
  ])('keeps Basic quality when selecting %s: %s and opens the inline offer', (field, option) => {
    subscriptionState.set({ status: 'ready', value: policy('basic') });
    const changed = vi.fn();
    const page = render(<ScreenQualityFields value={quality} onChange={changed} />);
    fireEvent.click(page.getByRole('combobox', { name: field }));
    fireEvent.click(page.getByRole('option', { name: option }));
    expect(changed).not.toHaveBeenCalled();
    expect(page.getByRole('combobox', { name: 'Максимальное разрешение' }).textContent).toContain(
      '1280×720',
    );
    expect(page.getByRole('combobox', { name: 'Частота кадров' }).textContent).toContain('30 FPS');
    expect(page.getByRole('button', { name: 'Посмотреть Trlka Plus' })).toBeTruthy();
    fireEvent.click(page.getByRole('button', { name: 'Скрыть предложение Trlka Plus' }));
    expect(page.queryByRole('button', { name: 'Посмотреть Trlka Plus' })).toBeNull();
  });

  it.each([false, true])(
    'allows current Plus and lifetime Plus to select full quality (lifetime %s)',
    (lifetime) => {
      subscriptionState.set({ status: 'ready', value: policy('plus', lifetime) });
      const changed = vi.fn();
      const page = render(<ScreenQualityFields value={quality} onChange={changed} />);
      fireEvent.click(page.getByRole('combobox', { name: 'Максимальное разрешение' }));
      fireEvent.click(page.getByRole('option', { name: '2K · 2560×1440' }));
      fireEvent.click(page.getByRole('combobox', { name: 'Частота кадров' }));
      fireEvent.click(page.getByRole('option', { name: '60 FPS · плавно' }));
      expect(changed.mock.calls).toEqual([
        [{ screenResolution: '1440p' }],
        [{ screenFrameRate: 60 }],
      ]);
      expect(page.queryByRole('button', { name: 'Посмотреть Trlka Plus' })).toBeNull();
    },
  );

  it('keeps older-server compatibility without gating choices', () => {
    subscriptionState.set({ status: 'unavailable' });
    const changed = vi.fn();
    const page = render(<ScreenQualityFields value={quality} onChange={changed} />);
    fireEvent.click(page.getByRole('combobox', { name: 'Максимальное разрешение' }));
    fireEvent.click(page.getByRole('option', { name: '2K · 2560×1440' }));
    expect(changed).toHaveBeenCalledWith({ screenResolution: '1440p' });
    expect(page.queryByRole('button', { name: 'Посмотреть Trlka Plus' })).toBeNull();
  });

  it.each(Object.keys(appLanguages) as (keyof typeof appLanguages)[])(
    'shows the complete offer and accessible controls in %s',
    async (language) => {
      await changeAppLanguage(language);
      subscriptionState.set({ status: 'ready', value: policy('basic') });
      const page = render(<ScreenQualityFields value={quality} onChange={vi.fn()} />);
      fireEvent.click(page.getByRole('combobox', { name: t('Максимальное разрешение') }));
      fireEvent.click(page.getByRole('option', { name: '2K · 2560×1440 · Plus' }));
      for (const source of [
        'Больше качества с Trlka Plus',
        'В базовом тарифе доступно 720p и 30 FPS. Trlka Plus открывает до 2K и 60 FPS.',
        'Посмотреть Trlka Plus',
        'Скрыть предложение Trlka Plus',
        'Разрешение и FPS применятся при следующем запуске демонстрации. В базовом тарифе — до 720p/30 FPS.',
      ] as const) {
        const expected = language === 'ru' ? source : subscriptionTranslations[source][language];
        expect(t(source)).toBe(expected);
        expect(expected).toBeTruthy();
        if (language !== 'ru') expect(expected).not.toBe(source);
      }
      expect(page.getByRole('button', { name: t('Посмотреть Trlka Plus') })).toBeTruthy();
      expect(page.getByRole('button', { name: t('Скрыть предложение Trlka Plus') })).toBeTruthy();
    },
  );

  it('requests only local store navigation and clears the offer when the plan upgrades', () => {
    subscriptionState.set({ status: 'ready', value: policy('basic') });
    const navigate = vi.fn(),
      dispose = subscribeSubscriptionStoreRequest(navigate);
    const page = render(<ScreenQualityFields value={quality} onChange={vi.fn()} />);
    fireEvent.click(page.getByRole('combobox', { name: 'Максимальное разрешение' }));
    fireEvent.click(page.getByRole('option', { name: '2K · 2560×1440 · Plus' }));
    fireEvent.click(page.getByRole('button', { name: 'Посмотреть Trlka Plus' }));
    expect(navigate).toHaveBeenCalledOnce();
    dispose();
    act(() => subscriptionState.set({ status: 'ready', value: policy('plus', true) }));
    expect(page.queryByRole('button', { name: 'Посмотреть Trlka Plus' })).toBeNull();
  });
});
