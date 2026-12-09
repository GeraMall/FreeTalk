import { t } from '../lib/app-language';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { flushSync } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { clearAccountView } from '../lib/account-view-cache';
import { clearChatImageCache } from '../lib/chat-image-cache';
import { listen } from '@tauri-apps/api/event';
import { PictureInPicture2 } from 'lucide-react';
import { accountClient, type AccountUser } from '../lib/api-client';
import { AccountSidebar, type AccountPage } from './AccountSidebar';
import { HomeView, type HomeSidebarState } from './HomeView';
import {
  ACCOUNT_SIDEBAR_MAX_WIDTH,
  ACCOUNT_SIDEBAR_MIN_WIDTH,
  useAccountSidebarWidth,
} from '../lib/account-sidebar-width';

export function CallPopoutPlaceholder() {
  const [active, setActive] = useState(false);
  const [user, setUser] = useState<AccountUser>();
  const [page, setPage] = useState<AccountPage>('home');
  const [activeChatId, setActiveChatId] = useState<string>();
  const [sidebarState, setSidebarState] = useState<HomeSidebarState>();
  const [notice, setNotice] = useState('');
  const sessionEnded = useRef(false);
  const viewEpoch = useRef<number | undefined>(undefined);
  const viewGeneration = useRef(0);
  const currentUser = useRef(user);
  currentUser.current = user;
  useEffect(
    () =>
      accountClient.subscribeSessionInvalidation((previousUserId) => {
        sessionEnded.current = true;
        viewGeneration.current++;
        setActive(false);
        if (previousUserId) {
          clearAccountView(previousUserId);
          void clearChatImageCache(previousUserId).catch(() => undefined);
        }
        setUser(undefined);
        setPage('home');
        setActiveChatId(undefined);
        setSidebarState(undefined);
        setNotice('');
      }),
    [],
  );
  const {
    width: sidebarWidth,
    startResize,
    resize,
    finishResize,
    resizeWithKeyboard,
    resetWidth,
  } = useAccountSidebarWidth();

  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    void Promise.all([
      listen<{ authEpoch?: number }>('call-placeholder-shown', (event) => {
        const epoch = event.payload?.authEpoch;
        if (!Number.isSafeInteger(epoch) || Number(epoch) < 0) return;
        const generation = ++viewGeneration.current;
        const oldId = currentUser.current?.id;
        flushSync(() => {
          setActive(false);
          setUser(undefined);
          setPage('home');
          setActiveChatId(undefined);
          setSidebarState(undefined);
          setNotice('');
        });
        if (oldId) {
          clearAccountView(oldId);
          void clearChatImageCache(oldId).catch(() => undefined);
        }
        // A trusted new-call event establishes a NEW account view, never a token swap in old UI.
        void accountClient
          .resetNativeView(epoch!)
          .then(() => {
            if (disposed || generation !== viewGeneration.current) return;
            viewEpoch.current = epoch;
            sessionEnded.current = false;
            setActive(true);
          })
          .catch(() => undefined);
      }),
      listen('call-placeholder-hidden', () => {
        viewGeneration.current++;
        setActive(false);
      }),
    ]).then((listeners) => {
      if (disposed) listeners.forEach((unlisten) => unlisten());
      else unlisteners.push(...listeners);
    });
    return () => {
      disposed = true;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, []);

  useEffect(() => {
    if (!active || user || sessionEnded.current) return;
    let disposed = false;
    const generation = viewGeneration.current;
    void accountClient
      .restore()
      .then((restored) => {
        if (!disposed && generation === viewGeneration.current && restored) setUser(restored);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [active, user]);

  const restoreCall = () => void invoke('call_popout_restore');

  if (active && user) {
    return (
      <main
        className="account-shell account-shell-with-chat-sidebar room-account-shell call-placeholder-navigation-shell"
        style={{ '--account-sidebar-width': `${sidebarWidth}px` } as CSSProperties}
      >
        <AccountSidebar
          user={user}
          activePage={page}
          roomActive
          readingChatId={page === 'chats' ? activeChatId : undefined}
          chats={sidebarState?.chats ?? []}
          friends={sidebarState?.friends ?? []}
          chatsLoading={sidebarState?.chatsLoading ?? true}
          onNavigate={(destination) => {
            if (destination === 'room') restoreCall();
            else setPage(destination);
          }}
          onOpenChat={(chatId) => sidebarState?.openChat(chatId)}
          onCreateGroup={(title, memberIds) =>
            sidebarState?.createGroup(title, memberIds) ?? Promise.resolve(false)
          }
          onSettings={() => setNotice('Настройки звонка доступны в отдельном окне')}
          onLogout={() => setNotice('Сначала завершите текущий звонок')}
        />
        <div
          className="account-sidebar-resizer"
          role="separator"
          aria-label={t('Изменить ширину боковой панели')}
          aria-orientation="vertical"
          aria-valuemin={ACCOUNT_SIDEBAR_MIN_WIDTH}
          aria-valuemax={ACCOUNT_SIDEBAR_MAX_WIDTH}
          aria-valuenow={Math.round(sidebarWidth)}
          tabIndex={0}
          onDoubleClick={resetWidth}
          onPointerDown={startResize}
          onPointerMove={resize}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onKeyDown={resizeWithKeyboard}
        />
        <section className="account-room-workspace call-placeholder-navigation-workspace">
          <div className="call-placeholder-toolbar">
            <span>
              <PictureInPicture2 aria-hidden="true" />
              {t('Звонок открыт в отдельном окне')}
            </span>
            <button onClick={restoreCall}>{t('Вернуть звонок')}</button>
          </div>
          {notice && (
            <button className="call-placeholder-notice" onClick={() => setNotice('')}>
              {notice}
            </button>
          )}
          <HomeView
            key={`placeholder:${viewEpoch.current}:${user.id}`}
            embedded
            page={page}
            user={user}
            busy={false}
            error=""
            onPageChange={setPage}
            onActiveChatChange={setActiveChatId}
            onSidebarStateChange={setSidebarState}
            onCreateRoom={() => setNotice('Вы уже находитесь в звонке')}
            onJoinRoom={() => setNotice('Сначала завершите текущий звонок')}
            onSettings={() => setNotice('Настройки звонка доступны в отдельном окне')}
            onLogout={() => setNotice('Сначала завершите текущий звонок')}
          />
        </section>
      </main>
    );
  }

  return (
    <main className="call-popout-placeholder">
      <div>
        <PictureInPicture2 size={30} aria-hidden="true" />
        <strong>{t('Вы вывели плеер в отдельное окно')}</strong>
        <small>{t('Звонок продолжается без переподключения.')}</small>
        <button onClick={restoreCall}>{t('Вернуть в приложение')}</button>
      </div>
    </main>
  );
}
