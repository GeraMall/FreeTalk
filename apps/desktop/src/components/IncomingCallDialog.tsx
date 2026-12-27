import { t } from '../lib/app-language';
import { Phone, PhoneOff } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { accountClient } from '../lib/api-client';
import type { ChatCallContext } from './ChatCallWaiting';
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
  const [context, setContext] = useState<ChatCallContext & { memberIds: string[] }>();
  const call = context?.roomId === invitation.roomId ? context : undefined;
  const group = call && (call.memberIds?.length > 2 || call.participants.length > 1);
  useEffect(() => {
    let active = true;
    let timer: number;
    const refresh = () =>
      void accountClient
        .request<{ call: ChatCallContext & { memberIds: string[] } }>(
          `/v1/calls/${invitation.roomId}/context`,
        )
        .then((result) => {
          if (active && result.call?.roomId === invitation.roomId) setContext(result.call);
        })
        .catch(() => undefined)
        .finally(() => {
          if (active) timer = window.setTimeout(refresh, 4000);
        });
    refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [invitation.roomId]);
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
        <strong id="incoming-call-name">
          {group ? call.title : invitation.inviter.displayName}
        </strong>
        <span>
          {group
            ? t('Групповой звонок · {count}', { count: call.participants.length })
            : t('Входящий звонок…')}
        </span>
        {group && <small>{call.participants.map((person) => person.displayName).join(', ')}</small>}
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
