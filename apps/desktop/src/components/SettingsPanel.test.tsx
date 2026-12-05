// @vitest-environment jsdom

import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountClient, ApiError, type AccountUser } from '../lib/api-client';
import * as autostart from '../lib/autostart';
import * as windowChrome from '../lib/window-chrome';
import { defaultSettings } from '../lib/settings';
import { SettingsPanel } from './SettingsPanel';
import { t } from '../lib/app-language';
import { NotificationSounds } from '../lib/notification-sounds';
import recordingStartSound from '../assets/recording-start.mp3';
import { FILE_UPLOAD_CHUNK_BYTES, PLAN_LIMITS, TRLKA_PLUS_PRICE_RUB } from '@freetalk/protocol';
import { subscriptionState } from '../lib/subscription-state';

afterEach(() => {
  cleanup();
  localStorage.removeItem('trlka.ui-language');
  vi.restoreAllMocks();
<<<<<<< HEAD
=======
  vi.unstubAllGlobals();
  subscriptionState.set({ status: 'unavailable' });
>>>>>>> d39afea (feat: explain locked screen quality and open Plus without leaving call)
});

const user: AccountUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'gera@example.com',
  username: 'german',
  displayName: 'Gera',
  emailVerified: true,
  avatarUrl: null,
  coverUrl: null,
  bio: '',
  registeredAt: '2026-08-26T00:00:00.000Z',
};

function renderProfile(
  sessionsResponse: unknown = {
    sessions: [
      {
        id: 'session-current',
        current: true,
        userAgent: 'FreeTalk/0.4 Windows NT 10.0',
        createdAt: '2026-08-26T00:00:00.000Z',
        lastActiveAt: '2026-09-03T10:00:00.000Z',
        expiresAt: '2026-10-03T10:00:00.000Z',
      },
      {
        id: 'session-mac',
        current: false,
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)',
        createdAt: '2026-08-30T00:00:00.000Z',
        lastActiveAt: '2026-09-02T10:00:00.000Z',
        expiresAt: '2026-10-02T10:00:00.000Z',
      },
      {
        id: 'session-windows-old',
        current: false,
        userAgent: 'FreeTalk/0.3 Windows NT 10.0',
        createdAt: '2026-08-20T00:00:00.000Z',
        lastActiveAt: '2026-08-29T10:00:00.000Z',
        expiresAt: '2026-09-29T10:00:00.000Z',
      },
    ],
  },
) {
  const onClose = vi.fn();
  const onSaveProfile = vi.fn().mockResolvedValue(undefined);
  const onSetting = vi.fn();
  const onVideoSetting = vi.fn();
  vi.spyOn(accountClient, 'request').mockResolvedValue(sessionsResponse);
  const view = render(
    <SettingsPanel
      initialTab="profile"
      settings={{
        ...defaultSettings(),
        displayName: 'Gera',
        avatarDataUrl: 'data:image/png;base64,dGVzdA==',
        participantCardStyle: 'classic',
      }}
      devices={{ inputs: [], outputs: [], cameras: [] }}
      inputLevel={0}
      appVersion="test"
      updateStatus={{ kind: 'idle' }}
      turnAvailable
      outputSupported
      accountUser={user}
      guestMode={false}
      onClose={onClose}
      onInput={vi.fn()}
      onOutput={vi.fn()}
      onCamera={vi.fn()}
      onSetting={onSetting}
      onVideoSetting={onVideoSetting}
      onKey={vi.fn()}
      onReset={vi.fn()}
      onCheckUpdate={vi.fn()}
      onInstallUpdate={vi.fn()}
      onSaveDiagnostics={vi.fn().mockResolvedValue('')}
      onSaveProfile={onSaveProfile}
      onAccountLogout={vi.fn()}
      onDeleteAccount={vi.fn().mockResolvedValue(undefined)}
      onChangePassword={vi.fn().mockResolvedValue(undefined)}
      onClearChatCache={vi.fn().mockResolvedValue(undefined)}
    />,
  );
  return { ...view, onClose, onSaveProfile, onSetting, onVideoSetting };
}

describe('SettingsPanel profile actions', () => {
<<<<<<< HEAD
  it('can restore the Mac screen preset without changing the camera or sound choices', () => {
    vi.spyOn(windowChrome, 'usesMacDesktop').mockReturnValue(true);
=======
  it.each(['basic', 'plus', 'legacy'] as const)(
    'matches the screen quality summary and help to %s plan limits',
    (plan) => {
      if (plan !== 'legacy')
        subscriptionState.set({
          status: 'ready',
          value: {
            subscription: {
              plan,
              displayName: plan === 'plus' ? 'Trlka Plus' : 'Basic',
              expiresAt: null,
              lifetime: plan === 'plus',
              source: plan === 'plus' ? 'admin' : 'none',
              status: 'active',
            },
            limits: { ...PLAN_LIMITS[plan] },
            offer: {
              name: 'Trlka Plus',
              priceRub: TRLKA_PLUS_PRICE_RUB,
              period: 'month',
              checkoutAvailable: false,
            },
            uploads: { chunkBytes: FILE_UPLOAD_CHUNK_BYTES, resumableAvailable: true },
          },
        });
      const view = renderProfile();
      fireEvent.click(view.getByRole('button', { name: 'Видео и звуки' }));
      expect(view.container.querySelector('.quality-summary')?.textContent).toBe(
        plan === 'basic' ? '720p · 30 FPS' : '1080p · 30 FPS',
      );
      expect(view.container.querySelector('.video-apply-note')?.textContent).toContain(
        plan === 'basic' ? 'В базовом тарифе — до 720p/30 FPS.' : 'максимум — 2K/60 FPS.',
      );
    },
  );
  it('uses grouped phone settings and keeps the QR scanner accessible when its shortcut is hidden', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockReturnValue({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    );
>>>>>>> d39afea (feat: explain locked screen quality and open Plus without leaving call)
    const view = renderProfile();
    fireEvent.click(view.getByRole('button', { name: 'Видео и звуки' }));
    fireEvent.click(view.getByRole('button', { name: 'Применить профиль' }));
    expect(view.onVideoSetting).toHaveBeenCalledWith({
      screenContentMode: 'text',
      screenResolution: '1080p',
      screenFrameRate: 30,
      screenAdaptiveQuality: true,
    });
  });

  it('does not offer a Mac-only preset on other platforms', () => {
    vi.spyOn(windowChrome, 'usesMacDesktop').mockReturnValue(false);
    const view = renderProfile();
    fireEvent.click(view.getByRole('button', { name: 'Видео и звуки' }));
    expect(view.queryByRole('button', { name: 'Применить профиль' })).toBeNull();
  });
  it('moves language from Chats to Interface directly below Profile', () => {
    const view = renderProfile();
    fireEvent.click(view.getByRole('button', { name: 'Интерфейс' }));
    expect(view.getByRole('heading', { name: 'Язык программы' })).toBeTruthy();
    const labels = [...view.container.querySelectorAll('.settings-sidebar nav button')].map(
      (button) => button.textContent,
    );
    expect(labels.indexOf('Интерфейс')).toBe(labels.indexOf('Профиль') + 1);
    fireEvent.click(view.getByRole('button', { name: 'Чаты' }));
    expect(view.queryByRole('heading', { name: 'Язык программы' })).toBeNull();
    const sidebar = view.container.querySelector('.settings-sidebar')!;
    expect(sidebar.querySelector('.reset-settings')?.nextElementSibling?.textContent).toContain(
      'Выйти из аккаунта',
    );
  });
  it('offers automatic updates and native autostart in About, both independently switchable', async () => {
    vi.spyOn(autostart, 'autostartSupported').mockReturnValue(true);
    vi.spyOn(autostart, 'getAutostartEnabled').mockResolvedValue(true);
    const nativeToggle = vi.spyOn(autostart, 'setAutostartEnabled').mockResolvedValue(undefined);
    const { getByRole, onSetting } = renderProfile();
    fireEvent.click(getByRole('button', { name: 'О приложении' }));
    const updates = getByRole('switch', { name: 'Автоматически обновлять Trlka' });
    expect(updates.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(updates);
    expect(onSetting).toHaveBeenCalledWith({ autoUpdate: false }, false);
    const startup = getByRole('switch', { name: 'Запускать Trlka при включении компьютера' });
    await waitFor(() => expect(startup.getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(startup);
    await waitFor(() => expect(nativeToggle).toHaveBeenCalledWith(false));
  });
  it('shows the profile summary before revealing editable fields with the pencil', () => {
    const { getByRole, queryByRole, container } = renderProfile();
    expect(queryByRole('textbox', { name: /О себе/ })).toBeNull();
    const pencil = getByRole('button', { name: 'Редактировать профиль' });
    expect(pencil.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(pencil);
    expect(getByRole('textbox', { name: /О себе/ })).toBeTruthy();
    fireEvent.change(getByRole('textbox', { name: /О себе/ }), { target: { value: 'Мой текст' } });
    fireEvent.click(pencil);
    expect(
      container.querySelector('.profile-media-editor .profile-identity-bio p')?.textContent,
    ).toBe('Мой текст');
    expect(container.querySelector('.profile-identity-bio h4')?.textContent).toBe('О себе');
    expect(queryByRole('textbox', { name: /О себе/ })).toBeNull();
    fireEvent.click(pencil);
    expect((getByRole('textbox', { name: /О себе/ }) as HTMLTextAreaElement).value).toBe(
      'Мой текст',
    );
  });

  it('previews actual event sounds and exposes microphone and ringtone settings', async () => {
    const joined = vi.spyOn(NotificationSounds.prototype, 'playJoined').mockResolvedValue();
    const disconnected = vi
      .spyOn(NotificationSounds.prototype, 'playDisconnected')
      .mockResolvedValue();
    vi.spyOn(NotificationSounds.prototype, 'setOutput').mockResolvedValue([]);
    const audio = vi.spyOn(window, 'Audio').mockImplementation(function () {
      return { play: vi.fn().mockResolvedValue(undefined) } as unknown as HTMLAudioElement;
    });
    const { getByRole, onVideoSetting } = renderProfile();
    fireEvent.click(getByRole('button', { name: 'Видео и звуки' }));
    fireEvent.click(getByRole('button', { name: 'Прослушать звук: Участник подключился' }));
    fireEvent.click(getByRole('button', { name: 'Прослушать звук: Участник отключился' }));
    await waitFor(() => {
      expect(joined).toHaveBeenCalledOnce();
      expect(disconnected).toHaveBeenCalledOnce();
    });
    fireEvent.click(getByRole('button', { name: 'Прослушать звук: Начало записи' }));
    expect(audio).toHaveBeenLastCalledWith(recordingStartSound);
    fireEvent.click(getByRole('button', { name: 'Прослушать звук: Микрофон включён' }));
    expect(audio).toHaveBeenLastCalledWith('/sounds/microphone-enabled.mp3');
    fireEvent.click(getByRole('button', { name: 'Прослушать звук: Микрофон выключен' }));
    expect(audio).toHaveBeenLastCalledWith('/sounds/microphone-disabled.mp3');
    fireEvent.click(getByRole('button', { name: 'Прослушать звук: Входящий звонок' }));
    expect(audio).toHaveBeenLastCalledWith('./sounds/incoming-call.wav');
    fireEvent.click(getByRole('switch', { name: 'Микрофон выключен' }));
    expect(onVideoSetting).toHaveBeenCalledWith({ microphoneDisabledSound: false });
  });
  it('keeps call-card appearance in Interface and saves it locally without an account profile request', () => {
    const { container, getByRole, onClose, onSaveProfile, onSetting } = renderProfile();
    expect(container.querySelector('.profile-card-preview')).toBeNull();
    fireEvent.click(getByRole('button', { name: 'Интерфейс' }));
    expect(container.querySelector('.profile-card-preview')).toBeTruthy();
    expect(getByRole('switch', { name: 'Жидкое стекло' }).getAttribute('aria-checked')).toBe(
      'false',
    );
    fireEvent.click(getByRole('switch', { name: 'Жидкое стекло' }));
    expect(onSetting).toHaveBeenCalledWith({ participantCardStyle: 'avatar-glass' }, false);
    expect(onSaveProfile).not.toHaveBeenCalled();
    fireEvent.click(getByRole('button', { name: 'Закрыть настройки' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('saves the complete draft with the only done button and closes', async () => {
    const { container, getAllByRole, getByRole, getByText, onClose, onSaveProfile } =
      renderProfile();
    const actionBar = container.querySelector('.profile-sticky-actions');
    expect(actionBar).toBeTruthy();
    expect(container.querySelector('.profile-identity-fields')).toBeNull();
    expect(getByText('Не привязан')).toBeTruthy();
    expect(getByText('ge•••@example.com')).toBeTruthy();
    expect(container.querySelector('.profile-full-preview-frame')).toBeNull();
    expect(getAllByRole('button', { name: 'Готово' })).toHaveLength(1);

    fireEvent.click(getByRole('button', { name: 'Редактировать профиль' }));
    fireEvent.change(getByRole('textbox', { name: /О себе/ }), {
      target: { value: 'Новая информация' },
    });
    fireEvent.click(getByRole('button', { name: 'Готово' }));
    await waitFor(() => expect(onSaveProfile).toHaveBeenCalledOnce());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes without a save request when the profile has not changed', () => {
    const { getByRole, onClose, onSaveProfile } = renderProfile();
    fireEvent.click(getByRole('button', { name: 'Готово' }));
    expect(onSaveProfile).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('asks what to do when closing with an unsaved profile draft', () => {
    const { getAllByRole, getByRole, onClose } = renderProfile();
    fireEvent.click(getByRole('button', { name: 'Редактировать профиль' }));
    fireEvent.change(getByRole('textbox', { name: /О себе/ }), {
      target: { value: 'Черновик' },
    });

    fireEvent.click(getAllByRole('button', { name: 'Закрыть настройки' }).at(-1)!);
    expect(getByRole('heading', { name: 'Сохранить изменения?' })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(getAllByRole('button', { name: 'Отмена' }).at(-1)!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps settings open and explains a failed profile save', async () => {
    const { getByRole, getByText, onClose, onSaveProfile } = renderProfile();
    onSaveProfile.mockRejectedValueOnce(new Error('Сервер временно недоступен'));
    fireEvent.click(getByRole('button', { name: 'Редактировать профиль' }));
    fireEvent.change(getByRole('textbox', { name: /О себе/ }), {
      target: { value: 'Новая информация' },
    });
    fireEvent.click(getByRole('button', { name: 'Готово' }));

    expect(await waitFor(() => getByText('Сервер временно недоступен'))).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(['en', 'zh-CN', 'kk', 'be', 'ka', 'es'])(
    'translates both chat previews in %s while keeping sample names unchanged',
    (language) => {
      localStorage.setItem('trlka.ui-language', language);
      const { container, getByRole, getAllByText } = renderProfile();
      fireEvent.click(getByRole('button', { name: t('Чаты') }));
      expect(container.querySelectorAll('.chat-settings-preview')).toHaveLength(2);
      const incoming = 'Привет! Как тебе оформление?';
      const outgoing = 'Отлично, так намного удобнее.';
      expect(t(incoming)).not.toBe(incoming);
      expect(t(outgoing)).not.toBe(outgoing);
      expect(getAllByText(t(incoming))).toHaveLength(2);
      expect(getAllByText(t(outgoing))).toHaveLength(2);
      expect(container.querySelector('.preview-composer')?.textContent).toBe(
        t('Написать сообщение…'),
      );
      expect(
        [...container.querySelectorAll('.compact-message-author')].map(
          (element) => element.textContent,
        ),
      ).toEqual(['Макс', 'Алекс', 'Макс', 'Алекс']);
    },
  );

  it('provides local chat appearance controls with a live preview', () => {
    const { container, getByRole, getByText, onSetting } = renderProfile();

    fireEvent.click(getByRole('button', { name: 'Чаты' }));
    expect(getByRole('heading', { name: 'Оформление чатов' })).toBeTruthy();
    expect(container.querySelector('.chat-settings-preview')).toBeTruthy();

    fireEvent.change(getByRole('slider', { name: 'Размер текста сообщений' }), {
      target: { value: '1.2' },
    });
    fireEvent.click(getByRole('radio', { name: 'Компактно' }));

    expect(onSetting).toHaveBeenCalledWith({ chatTextScale: 1.2 }, false);
    expect(onSetting).toHaveBeenCalledWith({ chatMessageStyle: 'compact' }, false);
    expect(getByText('Обои всех чатов')).toBeTruthy();
  });

  it('lets a custom wallpaper fit inside the chat without cropping', () => {
    const view = renderProfile();
    view.rerender(
      <SettingsPanel
        initialTab="chats"
        settings={{
          ...defaultSettings(),
          chatWallpaperDataUrl: 'data:image/png;base64,dGVzdA==',
        }}
        devices={{ inputs: [], outputs: [], cameras: [] }}
        inputLevel={0}
        appVersion="test"
        updateStatus={{ kind: 'idle' }}
        turnAvailable
        outputSupported
        accountUser={user}
        guestMode={false}
        onClose={vi.fn()}
        onInput={vi.fn()}
        onOutput={vi.fn()}
        onCamera={vi.fn()}
        onSetting={view.onSetting}
        onVideoSetting={vi.fn()}
        onKey={vi.fn()}
        onReset={vi.fn()}
        onCheckUpdate={vi.fn()}
        onInstallUpdate={vi.fn()}
        onSaveDiagnostics={vi.fn().mockResolvedValue('')}
        onSaveProfile={vi.fn().mockResolvedValue(undefined)}
        onAccountLogout={vi.fn()}
        onDeleteAccount={vi.fn().mockResolvedValue(undefined)}
        onChangePassword={vi.fn().mockResolvedValue(undefined)}
        onClearChatCache={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'Чаты' }));
    fireEvent.click(view.getByRole('radio', { name: 'Показать целиком' }));
    expect(view.onSetting).toHaveBeenCalledWith({ chatWallpaperFit: 'contain' }, false);
  });

  it('uses the Trlka-styled done action outside the profile tab', () => {
    const { getByRole } = renderProfile();
    fireEvent.click(getByRole('button', { name: 'Аудио' }));
    expect(getByRole('button', { name: 'Готово' }).classList).toContain('settings-done');
  });

  it('provides Zoom-style local recording settings without the side-by-side option', () => {
    const { getByRole, queryByText, onSetting } = renderProfile();

    fireEvent.click(getByRole('button', { name: 'Запись' }));
    expect(getByRole('heading', { name: 'Локальная запись' })).toBeTruthy();
    fireEvent.click(getByRole('switch', { name: 'Добавить временную метку' }));
    fireEvent.click(getByRole('switch', { name: 'Записывать видео при демонстрации экрана' }));

    expect(onSetting).toHaveBeenCalledWith({ recordingAddTimestamp: true }, false);
    expect(onSetting).toHaveBeenCalledWith({ recordingIncludeSharedVideo: false }, false);
    expect(queryByText(/рядом/i)).toBeNull();
  });

  it('groups matching device labels and disconnects only the confirmed session', async () => {
    const { findByText, getByText, getAllByText } = renderProfile();

    expect(await findByText('Сеансы: 3')).toBeTruthy();
    fireEvent.click(getByText('Подключённые устройства'));
    expect(getAllByText('Trlka · Windows')).toHaveLength(1);
    expect(getByText('Trlka Web · macOS')).toBeTruthy();
    const group = getByText('Trlka · Windows').closest('details')!;
    expect(group.hasAttribute('open')).toBe(false);
    fireEvent.click(getByText('Trlka · Windows'));
    fireEvent.click(within(group).getByText('Отключить'));
    expect(accountClient.request).toHaveBeenCalledTimes(1);
    const confirm = within(group).getByText('Завершить сеанс');
    expect(confirm.classList).toContain('session-disconnect-danger');
    vi.mocked(accountClient.request).mockRejectedValueOnce(new ApiError('NOT_FOUND', '', 404));
    fireEvent.click(confirm);
    expect(
      await findByText('Отключение устройств станет доступно после обновления сервера.'),
    ).toBeTruthy();
    fireEvent.click(confirm);
    expect(await findByText('Сеансы: 2')).toBeTruthy();
    expect(accountClient.request).toHaveBeenCalledWith('/v1/me/sessions/session-windows-old', {
      method: 'DELETE',
    });
    expect(getByText('Это устройство')).toBeTruthy();
  });

  it('keeps the profile available when the sessions response is malformed', async () => {
    const { findByText, getByRole, getByText } = renderProfile({ sessions: null });

    expect(await findByText('Сеансы: 0')).toBeTruthy();
    fireEvent.click(getByText('Подключённые устройства'));
    expect(getByText('Активных устройств нет.')).toBeTruthy();
    expect(getByRole('button', { name: 'Готово' })).toBeTruthy();
  });

  it('combines video, backgrounds and independently controlled event sounds', () => {
    const { getByRole, getByText, onVideoSetting } = renderProfile();

    fireEvent.click(getByRole('button', { name: 'Видео и звуки' }));
    expect(getByRole('heading', { name: 'Видео и звуки' })).toBeTruthy();
    expect(getByText('Фон видео')).toBeTruthy();
    expect(getByRole('button', { name: 'Размытие' })).toBeTruthy();
    fireEvent.click(getByRole('switch', { name: 'Участник подключился' }));
    expect(onVideoSetting).toHaveBeenCalledWith({ participantJoinedSound: false });
  });
});
