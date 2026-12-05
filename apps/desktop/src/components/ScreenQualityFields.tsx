import { ChoicePicker } from './BirthDatePicker';
import { useEffect, useId, useState } from 'react';
import { ArrowUpRight, Sparkles, X } from 'lucide-react';
import { t } from '../lib/app-language';
import { requestSubscriptionStore } from '../lib/subscription-navigation';
import type { ScreenQuality } from '../lib/video-quality';
import './screen-quality.css';
import { useSubscription } from '../lib/subscription';
import { currentPlanLimits, limitScreenQuality } from '../lib/subscription-state';

const resolutionHeights: Record<string, number> = { '720p': 720, '1080p': 1080, '1440p': 1440 };

export function ScreenQualityFields({
  value,
  onChange,
  compact = false,
  onViewPlus = requestSubscriptionStore,
}: {
  value: ScreenQuality;
  onChange(patch: Partial<ScreenQuality>): void;
  compact?: boolean;
  onViewPlus?(): void;
}) {
  useSubscription();
  const limits = currentPlanLimits();
  const available = limitScreenQuality(value);
  const [upsellOpen, setUpsellOpen] = useState(false);
  const upsellTitle = useId();
  useEffect(() => setUpsellOpen(false), [limits]);
  const resolutionLocked = (resolution: string) =>
    Boolean(limits && limits.maxScreenHeight < (resolutionHeights[resolution] ?? Infinity));
  const fpsLocked = (fps: string) => Boolean(limits && Number(fps) > limits.maxScreenFps);
  return (
    <div className={`video-quality-grid screen-quality-fields${compact ? ' is-compact' : ''}`}>
      <div className="field-label">
        <span>{t('Тип содержимого')}</span>
        <ChoicePicker
          className="screen-quality-select"
          label={t('Тип содержимого')}
          value={value.screenContentMode}
          options={[
            { value: 'text', label: t('Текст · максимальная чёткость') },
            { value: 'balanced', label: t('Универсальный · чётко и плавно') },
            { value: 'video', label: t('Видео · плавное движение') },
          ]}
          onChange={(screenContentMode) =>
            onChange({ screenContentMode: screenContentMode as ScreenQuality['screenContentMode'] })
          }
        />
        {!compact && (
          <small>
            {t('«Текст» бережёт детали, универсальный режим балансирует их с движением.')}
          </small>
        )}
      </div>
      <div className="field-label">
        <span>{t('Максимальное разрешение')}</span>
        <ChoicePicker
          className="screen-quality-select"
          label={t('Максимальное разрешение')}
          value={available.screenResolution}
          options={[
            { value: '720p', label: 'HD · 1280×720' },
            { value: '1080p', label: 'Full HD · 1920×1080' },
            { value: '1440p', label: '2K · 2560×1440' },
          ].map((option) => ({
            ...option,
            label: `${option.label}${resolutionLocked(option.value) ? ' · Plus' : ''}`,
          }))}
          onChange={(screenResolution) => {
            if (resolutionLocked(screenResolution)) {
              setUpsellOpen(true);
              return;
            }
            setUpsellOpen(false);
            onChange({ screenResolution: screenResolution as ScreenQuality['screenResolution'] });
          }}
        />
        {!compact && (
          <small>{t('Задаёт верхнюю границу детализации передаваемого изображения.')}</small>
        )}
      </div>
      <div className="field-label">
        <span>{t('Частота кадров')}</span>
        <ChoicePicker
          className="screen-quality-select"
          label={t('Частота кадров')}
          value={String(available.screenFrameRate)}
          options={[
            { value: '15', label: t('15 FPS · экономно') },
            { value: '30', label: t('30 FPS · рекомендуется') },
            { value: '60', label: t('60 FPS · плавно') },
          ].map((option) => ({
            ...option,
            label: `${option.label}${fpsLocked(option.value) ? ' · Plus' : ''}`,
          }))}
          onChange={(screenFrameRate) => {
            if (fpsLocked(screenFrameRate)) {
              setUpsellOpen(true);
              return;
            }
            setUpsellOpen(false);
            onChange({
              screenFrameRate: Number(screenFrameRate) as ScreenQuality['screenFrameRate'],
            });
          }}
        />
        {!compact && (
          <small>{t('Определяет плавность движения при достаточной скорости сети.')}</small>
        )}
      </div>
      {limits?.maxScreenHeight === 720 && (
        <div className="screen-plan-context">
          <small className="screen-plan-note">
            {t('Базовый тариф: до 720p и 30 FPS. В Trlka Plus — до 2K и 60 FPS.')}
          </small>
          <div
            className={`screen-quality-upsell${upsellOpen ? ' is-open' : ''}`}
            aria-hidden={!upsellOpen}
            inert={!upsellOpen}
          >
            <div className="screen-quality-upsell-clip">
              <section className="screen-quality-upsell-panel" aria-labelledby={upsellTitle}>
                <div className="screen-quality-upsell-copy">
                  <Sparkles aria-hidden="true" />
                  <div>
                    <strong id={upsellTitle}>{t('Больше качества с Trlka Plus')}</strong>
                    <p aria-live="polite">
                      {t(
                        'В базовом тарифе доступно 720p и 30 FPS. Trlka Plus открывает до 2K и 60 FPS.',
                      )}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="screen-quality-upsell-close"
                    tabIndex={upsellOpen ? 0 : -1}
                    aria-label={t('Скрыть предложение Trlka Plus')}
                    onClick={() => setUpsellOpen(false)}
                  >
                    <X size={16} />
                  </button>
                </div>
                <button
                  type="button"
                  className="screen-quality-upsell-action"
                  tabIndex={upsellOpen ? 0 : -1}
                  onClick={onViewPlus}
                >
                  {t('Посмотреть Trlka Plus')}
                  <ArrowUpRight size={16} aria-hidden="true" />
                </button>
              </section>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
