import { Gamepad2, LockKeyhole, Palette, Sparkles } from 'lucide-react';
import { t } from '../lib/app-language';
import { SubscriptionPage } from './SubscriptionPage';
import './store-page.css';

export function StorePage() {
  return (
    <section className="store-page" aria-labelledby="store-title">
      <header className="store-heading">
        <h1 id="store-title">{t('Магазин')}</h1>
        <div className="store-section-switch" role="group" aria-label={t('Разделы магазина')}>
          <button type="button" disabled title={t('Скоро')} aria-label={t('Игры — скоро')}>
            <Gamepad2 size={17} aria-hidden="true" />
            {t('Игры')}
            <LockKeyhole size={13} aria-hidden="true" />
          </button>
          <button type="button" disabled title={t('Скоро')} aria-label={t('Интерфейс — скоро')}>
            <Palette size={17} aria-hidden="true" />
            {t('Интерфейс')}
            <LockKeyhole size={13} aria-hidden="true" />
          </button>
          <button type="button" aria-pressed="true">
            <Sparkles size={17} aria-hidden="true" />
            {t('Подписка')}
          </button>
        </div>
      </header>
      <SubscriptionPage />
    </section>
  );
}

// Subscription information is available to every signed-in account. The game
// and appearance catalogs keep their existing closed status.
export const StoreLocked = StorePage;
