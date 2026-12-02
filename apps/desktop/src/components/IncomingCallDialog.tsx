import { t } from '../lib/app-language';
import { Phone, PhoneOff } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useEffect, useRef } from 'react';
import { CachedMediaImage } from './CachedMedia';

export interface IncomingCallInvitation {
  invitationId: string;
  roomId: string;
  inviter: { id: string; displayName: string; avatarUrl: string | null };
  expiresAt: string;
}

export function IncomingCallDialog({
  invitation,
  secondsLeft,
  busy,
  onAccept,
  onDecline,
}: {
  invitation: IncomingCallInvitation;
  secondsLeft: number;
  busy: boolean;
  onAccept(): void;
  onDecline(): void;
}) {
  const layer = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = layer.current;
    if (!dialog) return;
    try {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    } catch {
      dialog.setAttribute('open', '');
    }
    dialog.focus({ preventScroll: true });
    return () => {
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    };
  }, [invitation.invitationId]);
  return createPortal(
    <dialog
      ref={layer}
      className="incoming-call-layer"
      tabIndex={-1}
      aria-modal="true"
      aria-labelledby="incoming-call-name"
      onCancel={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <section className="incoming-call-dialog">
        <span className="incoming-call-avatar">
          {invitation.inviter.avatarUrl ? (
            <CachedMediaImage src={invitation.inviter.avatarUrl} alt="" />
          ) : (
            invitation.inviter.displayName.trim().charAt(0).toLocaleUpperCase('ru-RU') || '?'
          )}
          <i />
        </span>
        <strong id="incoming-call-name">{invitation.inviter.displayName}</strong>
        <span>{t('Входящий звонок…')}</span>
        <small>
          {t('Ответьте в течение')} {secondsLeft} {t('сек.')}
        </small>
        <div className="incoming-call-actions">
          <button
            type="button"
            className="decline"
            disabled={busy}
            aria-label={t('Отклонить звонок')}
            onClick={onDecline}
          >
            <PhoneOff />
            <span>{t('Отклонить')}</span>
          </button>
          <button
            type="button"
            className="accept"
            disabled={busy}
            aria-label={t('Принять звонок')}
            onClick={onAccept}
          >
            <Phone />
            <span>{t('Принять')}</span>
          </button>
        </div>
      </section>
    </dialog>,
    document.body,
  );
}
