import { Check, CheckCheck, FileUp, MonitorPlay, RefreshCw, Video, X } from 'lucide-react';
import { TRLKA_PLUS_PRICE_RUB } from '@freetalk/protocol';
import { refreshSubscription, useSubscription } from '../lib/subscription';
import { subscriptionIsPlus } from '../lib/subscription-state';
import { t, appLanguage } from '../lib/app-language';
import emblem from '../../src-tauri/icons/app-icon-source.png';
import './subscription-page.css';

export function PlusBadge({ compact = false }: { compact?: boolean }) {
  const { value } = useSubscription();
  if (!subscriptionIsPlus(value)) return null;
  return (
    <span className={`plus-badge${compact ? ' is-compact' : ''}`} title={t('Подписка активна')}>
      <img src={emblem} alt="" aria-hidden="true" />
      {compact ? 'Plus' : 'Trlka Plus'}
      {!compact && <CheckCheck size={15} aria-hidden="true" />}
    </span>
  );
}

const comparison = [
  ['Демонстрация экрана', '720p · 30 FPS', '2K · 60 FPS'],
  ['Файлы в ЛС и группах', '20 МБ', '1 ГБ'],
  ['Качество голоса и камеры', 'Полное', 'Полное'],
  ['Личные и групповые чаты', 'Включены', 'Включены'],
  ['Значок подписки', '—', 'Trlka Plus'],
] as const;

export function SubscriptionPage() {
  const state = useSubscription();
  const active = subscriptionIsPlus(state.value);
  const expiresAt = active ? state.value?.subscription.expiresAt : undefined;
  const expiry = expiresAt
    ? new Intl.DateTimeFormat(appLanguage(), {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      }).format(new Date(expiresAt))
    : '';
  return (
    <div className="subscription-page">
      {active && (
        <div className="plus-active-banner" role="status">
          <PlusBadge />
          <span>{t('Подписка активна до {date}', { date: expiry })}</span>
        </div>
      )}
      <section className="plus-hero" aria-labelledby="plus-title">
        <div className="plus-hero-copy">
          <span className="plus-kicker">Trlka Plus</span>
          <h2 id="plus-title">{t('Больше деталей. Больше возможностей.')}</h2>
          <p>
            {t(
              'Показывайте больше в эфире и делитесь большими файлами. Всё важное для общения уже есть бесплатно.',
            )}
          </p>
          <div className="plus-price">
            <strong>{TRLKA_PLUS_PRICE_RUB} ₽</strong>
            <span>{t('/ месяц')}</span>
          </div>
          {active ? (
            <span className="plus-current-plan">
              <Check size={18} />
              {t('Ваш тариф')}
            </span>
          ) : (
            <button
              className="primary plus-purchase"
              disabled
              title={t('Приём платежей ещё не подключён')}
            >
              {t('Оформление скоро откроется')}
            </button>
          )}
          {!active && (
            <small className="plus-payment-note">
              {t('Пока оплата недоступна. Деньги не списываются.')}
            </small>
          )}
        </div>
        <div className="plus-visual" aria-hidden="true">
          <div className="plus-logo-light" />
          <span className="plus-logo-float">
            <img src={emblem} alt="" draggable={false} />
            <svg className="plus-logo-smile" viewBox="0 0 256 256" fill="none">
              <ellipse cx="131" cy="128" rx="9" ry="15" fill="#090e1b" />
              <ellipse cx="165.5" cy="117.5" rx="7.5" ry="14" fill="#090e1b" />
              <path
                d="M125 130Q130 119 137 127M160.5 119Q165 110 170 116"
                stroke="#f3f6fd"
                strokeWidth="4.5"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span className="plus-visual-caption">
            Trlka <b>Plus</b>
          </span>
        </div>
      </section>
      <section className="plus-features" aria-label={t('Преимущества Trlka Plus')}>
        <article>
          <MonitorPlay />
          <h3>{t('Демонстрация до 2K')}</h3>
          <p>{t('До 2560×1440 и 60 FPS для игр, встреч и совместного просмотра.')}</p>
        </article>
        <article>
          <FileUp />
          <h3>{t('Файлы до 1 ГБ')}</h3>
          <p>{t('Видео, документы и архивы в личных и групповых чатах.')}</p>
        </article>
        <article>
          <Video />
          <h3>{t('Общение без компромиссов')}</h3>
          <p>{t('Голос и камера сохраняют полное качество на обоих тарифах.')}</p>
        </article>
      </section>
      <section className="plus-comparison" aria-labelledby="plus-compare-title">
        <h2 id="plus-compare-title">{t('Сравните тарифы')}</h2>
        <div className="plus-table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('Возможности')}</th>
                <th scope="col">{t('Базовый')}</th>
                <th scope="col">
                  <span className="plus-table-title">
                    <img src={emblem} alt="" aria-hidden="true" />
                    Trlka Plus
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {comparison.map(([feature, basic, plus]) => (
                <tr key={feature}>
                  <th scope="row">{t(feature)}</th>
                  <td>
                    <span className="plan-table-value">
                      {basic === '—' ? (
                        <X className="plan-cross" size={15} aria-hidden="true" />
                      ) : (
                        <Check className="plan-check" size={15} aria-hidden="true" />
                      )}
                      <span>{basic === '—' ? t('Не включено') : t(basic)}</span>
                    </span>
                  </td>
                  <td>
                    <span className="plan-table-value">
                      <Check className="plan-check" size={15} aria-hidden="true" />
                      <span>{t(plus)}</span>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="plus-quality-note">
          {t(
            'Фактическое качество зависит от устройства и сети. Лимит файлов относится к ЛС и группам; временный чат комнаты сохраняет свой лимит 10 МБ.',
          )}
        </p>
      </section>
      <footer className="plus-status-footer">
        <span>
          {state.status === 'ready'
            ? t(active ? 'У вас Trlka Plus' : 'У вас базовый тариф')
            : state.status === 'loading'
              ? t('Проверяем подписку…')
              : t('Статус подписки пока недоступен. Действующие возможности аккаунта сохранены.')}
        </span>
        <button
          className="secondary compact"
          onClick={() => void refreshSubscription()}
          disabled={state.status === 'loading'}
        >
          <RefreshCw size={15} />
          {t('Обновить статус')}
        </button>
      </footer>
    </div>
  );
}
