import { Gamepad2, LockKeyhole, Palette, Sparkles } from 'lucide-react';
import { t } from '../lib/app-language';
import { SubscriptionPage } from './SubscriptionPage';
import { useSubscription } from '../lib/subscription';
import { subscriptionIsPlus } from '../lib/subscription-state';
import './store-page.css';

export function StorePage() {
  const { value } = useSubscription();
  const active = subscriptionIsPlus(value);
  const tabs = active
    ? ['games', 'appearance', 'subscription']
    : ['subscription', 'games', 'appearance'];
  return (
    <section className="store-page" aria-labelledby="store-title">
      <div className="store-ambient" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <header className="store-heading">
        <h1 id="store-title">{t('Магазин')}</h1>
        <div className="store-section-switch" role="group" aria-label={t('Разделы магазина')}>
          {tabs.map((tab) =>
            tab === 'subscription' ? (
              <button key={tab} type="button" aria-pressed="true">
                <Sparkles size={17} aria-hidden="true" />
                {t('Подписка')}
              </button>
            ) : (
              <button
                key={tab}
                type="button"
                disabled
                title={t('Скоро')}
                aria-label={t(tab === 'games' ? 'Игры — скоро' : 'Интерфейс — скоро')}
              >
                {tab === 'games' ? (
                  <Gamepad2 size={17} aria-hidden="true" />
                ) : (
                  <Palette size={17} aria-hidden="true" />
                )}
                {t(tab === 'games' ? 'Игры' : 'Интерфейс')}
                <LockKeyhole size={13} aria-hidden="true" />
              </button>
            ),
          )}
        </div>
      </header>
      <SubscriptionPage />
    </section>
  );
}

// Subscription information is available to every signed-in account. The game
// and appearance catalogs keep their existing closed status.
export const StoreLocked = StorePage;
