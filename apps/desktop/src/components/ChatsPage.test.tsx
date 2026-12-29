// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatsPage, MessageList, type ChatItem, type MessageItem } from './ChatsPage';
import { accountClient } from '../lib/api-client';
import { SERVICE_CHAT_ID } from '@freetalk/config';
import { collapseDuplicateCallMessages, extractMessageLinks } from '../lib/chat-call-messages';

const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
const originalScrollTo = HTMLElement.prototype.scrollTo;

function message(id: string, senderId: string, body = `Сообщение ${id}`): MessageItem {
  return {
    id,
    sender_id: senderId,
    username: senderId,
    display_name: senderId === 'self' ? 'Гера' : 'Алексей',
    kind: 'text',
    body,
    created_at: `2026-08-26T10:${id.padStart(2, '0')}:00.000Z`,
    expires_at: '2026-08-27T10:00:00.000Z',
  };
}

describe('call message normalization', () => {
  it('keeps one original call card when the server also returns a missed-call card', () => {
    const started = {
      ...message('1', 'self', 'Гера начал звонок'),
      kind: 'call',
      metadata: { roomId: 'ROOM-12345678' },
    };
    const missed = {
      ...message('2', 'self', 'Пропущенный звонок от Гера'),
      kind: 'call',
      metadata: { roomId: 'ROOM-12345678', missed: true },
    };
    expect(collapseDuplicateCallMessages([started, missed])).toEqual([started]);
  });

  it('preserves an isolated missed-call card received from an older server', () => {
    const missed = {
      ...message('2', 'self', 'Пропущенный звонок от Гера'),
      kind: 'call',
      metadata: { roomId: 'ROOM-12345678', missed: true },
    };
    expect(collapseDuplicateCallMessages([missed])).toEqual([missed]);
  });
});

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() {
      return (this as HTMLElement).classList?.contains('message-scroll-container')
        ? 500 + (this as HTMLElement).querySelectorAll('.message-entry').length * 100
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return (this as HTMLElement).classList?.contains('message-scroll-container') ? 200 : 0;
    },
  });
  HTMLElement.prototype.scrollTo = function scrollTo(options?: ScrollToOptions | number) {
    this.scrollTop = typeof options === 'number' ? options : (options?.top ?? 0);
  };
});

afterAll(() => {
  if (originalScrollHeight)
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
  if (originalClientHeight)
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
  HTMLElement.prototype.scrollTo = originalScrollTo;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function view(
  chatId: string,
  messages: MessageItem[],
  sentMessageVersion = 0,
  onJoinCall = vi.fn(),
) {
  return (
    <MessageList
      chatId={chatId}
      userId="self"
      groupChat
      messages={messages}
      loading={false}
      error=""
      sentMessageVersion={sentMessageVersion}
      onRetry={vi.fn()}
      onJoinCall={onJoinCall}
    />
  );
}

describe('Message links and selection', () => {
  it('recognizes links and renders a rich trusted-provider preview', async () => {
    expect(extractMessageLinks('Смотри https://youtu.be/abcDEF12345.')).toEqual([
      'https://youtu.be/abcDEF12345',
    ]);
    vi.spyOn(accountClient, 'request').mockResolvedValue({
      preview: {
        url: 'https://www.youtube.com/watch?v=abcDEF12345',
        provider: 'YouTube',
        title: 'Тестовый ролик',
        description: 'Автор',
      },
    });
    const screen = render(
      view('chat-links', [message('1', 'friend', 'Смотри https://youtu.be/abcDEF12345')]),
    );
    expect(
      screen.getByRole('link', { name: 'https://youtu.be/abcDEF12345' }).getAttribute('target'),
    ).toBe('_blank');
    expect(await screen.findByText('Тестовый ролик')).toBeTruthy();
    const text = screen.container.querySelector('.message-rich-text')!;
    expect(text.nextElementSibling?.classList.contains('message-link-preview')).toBe(true);
  });

  it('selects a range by dragging with the left mouse button and clears it with Escape', () => {
    const screen = render(view('chat-selection', [message('1', 'friend'), message('2', 'friend')]));
    const scroller = screen.container.querySelector<HTMLElement>('.message-scroll-container')!;
    const entries = screen.container.querySelectorAll<HTMLElement>('[data-message-id]');
    const originalElementFromPoint = document.elementFromPoint;
    let hovered = entries[1];
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => hovered,
    });
    const dispatchPointer = (target: Element, type: string, clientX: number, clientY: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: 'mouse' },
        pointerId: { value: 1 },
        button: { value: 0 },
        clientX: { value: clientX },
        clientY: { value: clientY },
      });
      fireEvent(target, event);
    };
    dispatchPointer(entries[0]!, 'pointerdown', 10, 10);
    dispatchPointer(scroller, 'pointermove', 30, 40);
    expect(screen.getByRole('toolbar', { name: 'Выбранные сообщения' }).textContent).toContain('2');
    hovered = entries[0];
    dispatchPointer(scroller, 'pointermove', 30, 10);
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(1);
    expect(screen.getAllByRole('checkbox', { checked: false })).toHaveLength(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('toolbar', { name: 'Выбранные сообщения' })).toBeNull();
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: originalElementFromPoint,
    });
  });

  const selectMessage = (screen: ReturnType<typeof render>, text: string) => {
    fireEvent.contextMenu(screen.getByText(text).closest('article')!, {
      clientX: 100,
      clientY: 100,
    });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Выделить' }));
  };

  const forwardView = (
    onForward: (messageId: string, chatId: string) => Promise<boolean> = async () => true,
    chatId = 'source',
  ) => (
    <MessageList
      chatId={chatId}
      userId="self"
      groupChat={false}
      messages={[message('1', 'friend'), message('2', 'friend'), message('3', 'friend')]}
      loading={false}
      error=""
      sentMessageVersion={0}
      onRetry={vi.fn()}
      onJoinCall={vi.fn()}
      chats={[
        {
          id: SERVICE_CHAT_ID,
          type: 'direct',
          title: 'TRLKA',
          members: [],
          lastMessageAt: '2026-11-09T12:00:00Z',
        },
        {
          id: 'old',
          type: 'group',
          title: 'Старый чат',
          members: [],
          lastMessageAt: '2026-11-01T12:00:00Z',
        },
        { id: 'saved', type: 'direct', title: null, members: [], isSaved: true },
        { id: 'source', type: 'group', title: 'Текущий чат', members: [] },
        {
          id: 'recent',
          type: 'group',
          title: 'Свежий чат',
          members: [],
          lastMessageAt: '2026-11-08T12:00:00Z',
        },
      ]}
      onForward={onForward}
    />
  );

  it('toggles a message from the empty selection row but preserves its text and checkbox clicks', () => {
    const screen = render(forwardView());
    selectMessage(screen, 'Сообщение 1');
    const rows = screen.container.querySelectorAll('.message-selection-row');
    fireEvent.click(rows[1]);
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
    fireEvent.click(screen.getByText('Сообщение 1'));
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
    fireEvent.click(rows[0].querySelector('article')!);
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(1);
    fireEvent.click(screen.getByRole('checkbox', { checked: true }));
    expect(screen.queryByRole('toolbar', { name: 'Выбранные сообщения' })).toBeNull();
  });

  it('clears stale row focus on Escape without moving focus away from a text input', () => {
    const screen = render(forwardView());
    selectMessage(screen, 'Сообщение 1');
    const article = screen.getByText('Сообщение 1').closest('article')!;
    article.tabIndex = 0;
    article.focus();
    expect(document.activeElement).toBe(article);
    fireEvent.keyDown(article, { key: 'Escape' });
    expect(document.activeElement).not.toBe(article);
    expect(screen.queryByRole('toolbar', { name: 'Выбранные сообщения' })).toBeNull();

    selectMessage(screen, 'Сообщение 1');
    const input = document.createElement('textarea');
    screen.container.append(input);
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('toolbar', { name: 'Выбранные сообщения' })).toBeNull();
  });

  it('puts saved messages first, recent conversations next, and TRLKA last without changing the source list', () => {
    const screen = render(forwardView());
    selectMessage(screen, 'Сообщение 1');
    fireEvent.click(screen.getByRole('button', { name: 'Поделиться выбранными сообщениями' }));
    const dialog = screen.getByRole('dialog', { name: 'Переслать сообщение' });
    expect(
      [...dialog.querySelectorAll('.forward-chat-list strong')].map((item) => item.textContent),
    ).toEqual(['Избранное', 'Свежий чат', 'Старый чат', 'TRLKA']);
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'свеж' } });
    expect(dialog.querySelectorAll('.forward-chat-list button')).toHaveLength(1);
    expect(within(dialog).getByText('Свежий чат')).toBeTruthy();
  });

  it('forwards a selection once in message order and retains only unsent messages after a failure', async () => {
    let resolveFirst!: (sent: boolean) => void;
    const onForward = vi
      .fn<(messageId: string, chatId: string) => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const screen = render(forwardView(onForward));
    selectMessage(screen, 'Сообщение 2');
    fireEvent.click(screen.container.querySelectorAll('.message-selection-row')[0]);
    const bar = screen.getByRole('toolbar', { name: 'Выбранные сообщения' });
    expect(
      within(bar)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual([
      'Копировать выбранные сообщения',
      'Поделиться выбранными сообщениями',
      'Снять выделение',
    ]);
    fireEvent.click(within(bar).getByRole('button', { name: 'Поделиться выбранными сообщениями' }));
    const target = screen.getByRole('button', { name: 'Свежий чат Группа' });
    fireEvent.click(target);
    fireEvent.click(target);
    expect(onForward.mock.calls).toEqual([['1', 'recent']]);
    await act(async () => resolveFirst(true));
    await screen.findByRole('alert');
    expect(onForward.mock.calls).toEqual([
      ['1', 'recent'],
      ['2', 'recent'],
    ]);
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Свежий чат Группа' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onForward.mock.calls).toEqual([
      ['1', 'recent'],
      ['2', 'recent'],
      ['2', 'recent'],
    ]);
    expect(screen.queryByRole('toolbar', { name: 'Выбранные сообщения' })).toBeNull();
  });

  it('stops a pending batch when the user changes chats', async () => {
    let resolveFirst!: (sent: boolean) => void;
    const onForward = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const screen = render(forwardView(onForward));
    selectMessage(screen, 'Сообщение 1');
    fireEvent.click(screen.container.querySelectorAll('.message-selection-row')[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Поделиться выбранными сообщениями' }));
    fireEvent.click(screen.getByRole('button', { name: 'Свежий чат Группа' }));
    screen.rerender(forwardView(onForward, 'another'));
    await act(async () => resolveFirst(true));
    expect(onForward).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('toolbar', { name: 'Выбранные сообщения' })).toBeNull();
  });

  it('keeps native text selection inside a message bubble separate from message selection', () => {
    const screen = render(view('chat-text-selection', [message('1', 'friend')]));
    const scroller = screen.container.querySelector<HTMLElement>('.message-scroll-container')!;
    const bubble = screen.container.querySelector<HTMLElement>('.message-bubble')!;
    const dispatchPointer = (target: Element, type: string, x: number, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        clientX: x,
        clientY: y,
      });
      fireEvent(target, event);
    };
    dispatchPointer(bubble, 'pointerdown', 10, 10);
    dispatchPointer(scroller, 'pointermove', 40, 40);
    dispatchPointer(scroller, 'pointerup', 40, 40);
    expect(screen.queryByRole('toolbar', { name: 'Выбранные сообщения' })).toBeNull();
    expect(scroller.classList.contains('is-drag-selecting')).toBe(false);
  });
});

describe('MessageList scrolling', () => {
  it('does not write the same bottom offset again on repeated content resize', () => {
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback);
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    const page = render(view('chat-stable', [message('1', 'friend')]));
    const scroller = page.container.querySelector<HTMLElement>('.message-scroll-container')!;
    let top = scroller.scrollTop;
    const writes = vi.fn((next: number) => {
      top = next;
    });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: writes,
    });
    for (let i = 0; i < 12; i++)
      for (const callback of callbacks) callback([], {} as ResizeObserver);
    expect(writes).not.toHaveBeenCalled();
  });
  it('opens each chat at the newest message', () => {
    const { container, rerender } = render(view('chat-a', [message('1', 'friend')]));
    const scroller = container.querySelector<HTMLElement>('.message-scroll-container')!;
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);

    scroller.scrollTop = 120;
    rerender(view('chat-b', [message('2', 'friend')]));
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);
  });

  it('does not interrupt reading old messages and offers an immediate return to the end', () => {
    const initial = [message('1', 'friend'), message('2', 'self')];
    const { container, rerender, getByRole } = render(view('chat-a', initial));
    const scroller = container.querySelector<HTMLElement>('.message-scroll-container')!;
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);

    rerender(view('chat-a', [...initial, message('3', 'friend')]));
    expect(scroller.scrollTop).toBe(200);
    expect(getByRole('status').textContent).toContain('Вы просматриваете старые сообщения');
    fireEvent.click(getByRole('button', { name: /Вернуться к последним сообщениям/ }));
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);
  });

  it('shows the old-message notice before any new message arrives', () => {
    const { container, getByRole } = render(
      view('chat-a', [message('1', 'friend'), message('2', 'self')]),
    );
    const scroller = container.querySelector<HTMLElement>('.message-scroll-container')!;
    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);

    expect(getByRole('status').textContent).toContain('Вы просматриваете старые сообщения');
  });

  it('waits until the reader is farther from the end before showing the old-message notice', () => {
    const { container, queryByRole } = render(
      view('chat-a', [message('1', 'friend'), message('2', 'self')]),
    );
    const scroller = container.querySelector<HTMLElement>('.message-scroll-container')!;
    scroller.scrollTop = 260;
    fireEvent.scroll(scroller);

    expect(queryByRole('status')).toBeNull();
  });

  it('scrolls down after sending a local message even when the user was above the end', () => {
    const initial = [message('1', 'friend')];
    const { container, rerender } = render(view('chat-a', initial));
    const scroller = container.querySelector<HTMLElement>('.message-scroll-container')!;
    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);

    rerender(view('chat-a', [...initial, message('2', 'self')], 1));
    expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);
  });

  it('preserves the visible position when older messages are prepended', () => {
    const initial = [message('2', 'friend'), message('3', 'self')];
    const { container, rerender } = render(view('chat-a', initial));
    const scroller = container.querySelector<HTMLElement>('.message-scroll-container')!;
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);

    rerender(view('chat-a', [message('1', 'friend'), ...initial]));
    expect(scroller.scrollTop).toBe(300);
  });

  it('loads older messages when the reader reaches the top', async () => {
    const onLoadOlder = vi.fn(async () => undefined);
    const { container } = render(
      <MessageList
        chatId="chat-a"
        userId="self"
        groupChat
        messages={[message('2', 'friend')]}
        loading={false}
        error=""
        sentMessageVersion={0}
        hasMore
        onRetry={vi.fn()}
        onLoadOlder={onLoadOlder}
        onJoinCall={vi.fn()}
      />,
    );
    const scroller = container.querySelector<HTMLElement>('.message-scroll-container')!;
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalledOnce());
  });
});

describe('MessageList rendering', () => {
  it('shows a neutral in-call state only for the joined call and restores join on leaving', () => {
    const call: MessageItem = {
      ...message('3', 'friend', 'Алексей начал звонок'),
      kind: 'call',
      metadata: { roomId: 'ROOM12345678' },
    };
    const onJoinCall = vi.fn();
    const renderList = (joinedRoomId?: string) => (
      <MessageList
        chatId="chat-a"
        userId="self"
        joinedRoomId={joinedRoomId}
        groupChat={false}
        messages={[call]}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={onJoinCall}
      />
    );
    const result = render(renderList('ROOM12345678'));
    expect(result.getByText('Вы в звонке')).toBeTruthy();
    expect(result.container.querySelector('.system-call-message.joined')).toBeTruthy();
    expect(result.queryByRole('button', { name: 'Присоединиться' })).toBeNull();
    result.rerender(renderList('OTHER-ROOM'));
    expect(result.queryByText('Вы в звонке')).toBeNull();
    fireEvent.click(result.getByRole('button', { name: 'Присоединиться' }));
    expect(onJoinCall).toHaveBeenCalledWith('ROOM12345678');
    result.rerender(renderList());
    expect(result.getByRole('button', { name: 'Присоединиться' })).toBeTruthy();
  });

  it('renders message bubbles, date separators and call cards', () => {
    const onJoinCall = vi.fn();
    const call: MessageItem = {
      ...message('3', 'friend', 'Алексей начал звонок'),
      kind: 'call',
      metadata: { roomId: 'ROOM12345678' },
    };
    const { getByText, getByRole, container } = render(
      view('chat-a', [message('1', 'friend'), message('2', 'self'), call], 0, onJoinCall),
    );

    expect(container.querySelectorAll('.message-bubble').length).toBe(2);
    expect(container.querySelector('.message-date-separator')).not.toBeNull();
    expect(getByText('Алексей начал звонок')).not.toBeNull();
    const callRow = getByText('Алексей начал звонок').closest('.message-event-row');
    expect(callRow).not.toBeNull();
    expect(callRow?.querySelector('[aria-label^="Поставить реакцию"]')).toBeNull();
    fireEvent.click(getByRole('button', { name: 'Присоединиться' }));
    expect(onJoinCall).toHaveBeenCalledWith('ROOM12345678');
  });

  it('turns an ended call action red and prevents joining it again', () => {
    const onJoinCall = vi.fn();
    const call: MessageItem = {
      ...message('3', 'friend', 'Алексей начал звонок'),
      kind: 'call',
      metadata: { roomId: 'ROOM12345678', ended: true },
    };
    const { getByText, queryByRole, container } = render(view('chat-a', [call], 0, onJoinCall));

    expect(getByText('Звонок завершён')).toBeTruthy();
    expect(queryByRole('button', { name: 'Присоединиться' })).toBeNull();
    expect(container.querySelector('.system-call-message.ended')).not.toBeNull();
    expect(onJoinCall).not.toHaveBeenCalled();
  });

  it('does not keep a live timer on an ended call missing its legacy end timestamp', () => {
    const call: MessageItem = {
      ...message('3', 'friend', 'Алексей начал звонок'),
      kind: 'call',
      metadata: {
        roomId: 'ROOM12345678',
        ended: true,
        startedAt: '2026-08-26T10:00:00.000Z',
      },
    };
    const { getByText, queryByLabelText } = render(view('chat-a', [call]));

    expect(getByText('Звонок завершён')).toBeTruthy();
    expect(queryByLabelText(/^Время разговора/)).toBeNull();
  });

  it('freezes an abandoned single-participant call at the five-minute timeout', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-26T10:12:00.000Z'));
      const call: MessageItem = {
        ...message('3', 'friend', 'Алексей начал звонок'),
        kind: 'call',
        metadata: {
          roomId: 'ROOM12345678',
          startedAt: '2026-08-26T10:00:00.000Z',
          participants: [{ userId: 'friend', displayName: 'Алексей' }],
        },
      };
      const rendered = render(view('chat-a', [call]));

      expect(rendered.getByText('Звонок завершён')).toBeTruthy();
      expect(rendered.getByLabelText('Время разговора 5:00')).toBeTruthy();
      act(() => vi.advanceTimersByTime(30_000));
      expect(rendered.getByLabelText('Время разговора 5:00')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows overlapping participant avatars and the final call duration', () => {
    const call: MessageItem = {
      ...message('3', 'friend', 'Алексей начал звонок'),
      kind: 'call',
      metadata: {
        roomId: 'ROOM12345678',
        ended: true,
        startedAt: '2026-08-26T10:00:00.000Z',
        endedAt: '2026-08-26T10:02:05.000Z',
        participants: [
          { userId: 'friend', displayName: 'Алексей', avatarUrl: 'https://example.test/a.jpg' },
          { userId: 'self', displayName: 'Гера' },
        ],
      },
    };
    const { container, getByLabelText } = render(view('chat-a', [call]));

    expect(container.querySelectorAll('.system-call-participant')).toHaveLength(2);
    expect(getByLabelText('Участники: Алексей, Гера')).toBeTruthy();
    expect(getByLabelText('Время разговора 2:05')).toBeTruthy();
  });

  it('renders sender avatars inside message groups', () => {
    const withAvatar = {
      ...message('1', 'friend'),
      avatar_url: 'https://api.example.test/avatar.webp',
    };
    const { container } = render(view('chat-a', [withAvatar]));
    expect(container.querySelector('.message-bubble-row img')?.getAttribute('src')).toBe(
      withAvatar.avatar_url,
    );
  });

  it('keeps the current user avatar on the right side of outgoing message groups', () => {
    const ownMessage = {
      ...message('1', 'self'),
      avatar_url: 'https://api.example.test/self-avatar.webp',
    };
    const { container } = render(view('chat-a', [ownMessage]));
    const row = container.querySelector('.message-bubble-row.own');

    expect(row?.querySelector('.chat-avatar img')?.getAttribute('src')).toBe(ownMessage.avatar_url);
    expect(row?.lastElementChild?.classList.contains('message-bubble-stack')).toBe(true);
  });

  it('renders group avatar changes as compact system messages', () => {
    const systemMessage: MessageItem = {
      ...message('4', 'self', 'Гера обновил(а) фотографию группы'),
      kind: 'system',
    };
    const { getByRole, getByText, queryByRole, container } = render(
      view('chat-a', [systemMessage]),
    );
    expect(getByText('Гера обновил(а) фотографию группы')).toBeTruthy();
    expect(container.querySelector('.system-message')).not.toBeNull();
    expect(container.querySelector('.message-event-row')).not.toBeNull();

    fireEvent.contextMenu(container.querySelector('.message-event-row')!, {
      clientX: 100,
      clientY: 100,
    });
    expect(getByRole('menu', { name: 'Действия с сообщением' })).toBeTruthy();
    expect(getByRole('menuitem', { name: 'Ответить' })).toBeTruthy();
    expect(queryByRole('button', { name: /Поставить реакцию/ })).toBeNull();
  });

  it('turns an in-app group invite link into a join card', async () => {
    const token = 'a'.repeat(32);
    vi.spyOn(accountClient, 'request').mockResolvedValue({
      chat: {
        id: 'group-a',
        title: 'Команда Trlka',
        memberCount: 7,
        avatarUrl: null,
        avatarPositionX: 50,
        avatarPositionY: 50,
        avatarScale: 100,
        isMember: false,
      },
    });
    const onJoinInvite = vi.fn(async () => true);
    const invite = message('5', 'friend', `freetalk://chat/${token}`);
    const { findByText, getByRole, container } = render(
      <MessageList
        chatId="chat-a"
        userId="self"
        groupChat
        messages={[invite]}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
        onJoinInvite={onJoinInvite}
      />,
    );

    expect(await findByText('Команда Trlka')).toBeTruthy();
    expect(await findByText('7 участников')).toBeTruthy();
    expect(container.querySelector('.invite-message-bubble')).not.toBeNull();
    fireEvent.click(getByRole('button', { name: 'Вступить' }));
    await waitFor(() => expect(onJoinInvite).toHaveBeenCalledWith(token));
  });

  it('turns an active room link into a call invitation card', async () => {
    const roomId = 'ABCDEFGHJKLM';
    vi.spyOn(accountClient, 'request').mockResolvedValue({
      room: {
        roomId,
        active: true,
        startedAt: '2026-08-26T10:00:00.000Z',
        participantCount: 2,
      },
    });
    const onJoinCall = vi.fn();
    const invite = message('6', 'friend', `https://freetalk.191-44-38-60.sslip.io/join/${roomId}`);
    const { findByText, getByRole } = render(view('chat-a', [invite], 0, onJoinCall));

    expect(await findByText('Приглашение в звонок')).toBeTruthy();
    expect(await findByText('2 участника')).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Присоединиться' }));
    expect(onJoinCall).toHaveBeenCalledWith(roomId, 'room-invite');
  });

  it('marks a room invitation as expired after the call has ended', async () => {
    const roomId = 'ABCDEFGHJKLM';
    vi.spyOn(accountClient, 'request').mockResolvedValue({
      room: { roomId, active: false, startedAt: null, participantCount: 0 },
    });
    const invite = message('7', 'friend', `freetalk://join/${roomId}`);
    const { findByText, queryByRole } = render(view('chat-a', [invite]));

    expect(await findByText('Ссылка истекла')).toBeTruthy();
    expect(queryByRole('button', { name: 'Присоединиться' })).toBeNull();
  });

  it('loads protected image messages through the authenticated client', async () => {
    const createObjectUrl = vi.fn(() => 'blob:freetalk-photo');
    const revokeObjectUrl = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectUrl });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrl });
    vi.spyOn(accountClient, 'chatImageBlob').mockResolvedValue(
      new Blob(['photo'], { type: 'image/webp' }),
    );
    const imageMessage: MessageItem = {
      ...message('6', 'friend', 'Смотри'),
      kind: 'image',
      expires_at: null,
      metadata: { width: 1600, height: 900 },
    };
    const { findByAltText, getByRole, queryByRole } = render(view('chat-a', [imageMessage]));

    const image = await findByAltText('Фотография от Алексей');
    expect(image.getAttribute('src')).toBe('blob:freetalk-photo');
    expect(image.closest('.message-bubble')?.classList.contains('image-message-bubble')).toBe(true);
    expect(accountClient.chatImageBlob).toHaveBeenCalledWith(imageMessage.id, 'thumbnail');
    fireEvent.click(image);
    const viewer = getByRole('dialog', { name: 'Фотография от Алексей' });
    expect(viewer).toBeTruthy();
    await waitFor(() =>
      expect(accountClient.chatImageBlob).toHaveBeenCalledWith(imageMessage.id, 'full'),
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.animationEnd(viewer);
    expect(queryByRole('dialog', { name: 'Фотография от Алексей' })).toBeNull();
  });

  it('restores a photo synchronously after switching chats, without another placeholder or URL', async () => {
    const create = vi.fn(() => 'blob:stable-photo');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const fetchPhoto = vi
      .spyOn(accountClient, 'chatImageBlob')
      .mockResolvedValue(new Blob(['photo'], { type: 'image/webp' }));
    const photo: MessageItem = {
      ...message('19', 'friend', ''),
      kind: 'image',
      expires_at: null,
      metadata: { width: 900, height: 1600 },
    };
    const page = render(view('photos-a', [photo]));
    const image = await page.findByAltText('Фотография от Алексей');
    expect(image.getAttribute('width')).toBe('900');
    expect(image.getAttribute('height')).toBe('1600');
    for (let index = 0; index < 4; index++) {
      page.rerender(view('photos-b', [message('1', 'self')]));
      page.rerender(view('photos-a', [photo]));
      expect(page.getByAltText('Фотография от Алексей').getAttribute('src')).toBe(
        'blob:stable-photo',
      );
      expect(page.queryByRole('status', { name: 'Загружаем фотографию' })).toBeNull();
    }
    expect(fetchPhoto).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
  });

  it('copies the full photo to the clipboard as an image from the message menu', async () => {
    const png = new Blob(['photo'], { type: 'image/png' });
    const fetchPhoto = vi.spyOn(accountClient, 'chatImageBlob').mockResolvedValue(png);
    let clipboardImage: Promise<Blob> | undefined;
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(data: Record<string, Promise<Blob>>) {
          clipboardImage = data['image/png'];
        }
      },
    );
    const write = vi.fn(async () => {});
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { write } } }));
    try {
      const photo = { ...message('8', 'friend', ''), kind: 'image' as const };
      const screen = render(view('chat-copy-photo', [photo]));
      fireEvent.contextMenu(screen.container.querySelector('.message-bubble-row')!);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Копировать фото' }));

      await screen.findByText('Фото скопировано');
      expect(fetchPhoto).toHaveBeenCalledWith(photo.id, 'full');
      expect(write).toHaveBeenCalledOnce();
      expect(await clipboardImage).toBe(png);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows a shimmer placeholder without loading text while a photo is fetched', () => {
    vi.spyOn(accountClient, 'chatImageBlob').mockReturnValue(new Promise(() => {}));
    const imageMessage: MessageItem = {
      ...message('7', 'friend', ''),
      kind: 'image',
      metadata: { width: 1200, height: 800 },
    };
    const { getByRole, queryByText } = render(view('chat-a', [imageMessage]));

    const placeholder = getByRole('status', { name: 'Загружаем фотографию' });
    expect(placeholder.classList.contains('chat-image-loading')).toBe(true);
    expect((placeholder as HTMLElement).style.aspectRatio).toBe('1200 / 800');
    expect(queryByText('Загружаем фотографию…')).toBeNull();
  });

  it('marks loaded message search results and the current result', () => {
    const { getByText } = render(
      <MessageList
        chatId="chat-a"
        userId="self"
        groupChat={false}
        messages={[
          message('1', 'friend', 'Первое сообщение'),
          message('2', 'self', 'Нужный текст'),
        ]}
        loading={false}
        error=""
        sentMessageVersion={0}
        searchQuery="нужный"
        focusedMessageId="2"
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
      />,
    );

    const result = getByText('Нужный текст').closest('.message-entry');
    expect(result?.classList.contains('search-match')).toBe(true);
    expect(result?.classList.contains('search-current')).toBe(true);
    expect(
      getByText('Первое сообщение').closest('.message-entry')?.classList.contains('search-match'),
    ).toBe(false);
  });
});

describe('Chat retention controls', () => {
  const ownerChat: ChatItem = {
    id: 'chat-a',
    type: 'group',
    title: 'Команда',
    members: [{ id: 'self', username: 'gera_1', displayName: 'Гера' }],
    retentionHours: 720,
    currentUserRole: 'owner',
  };

  it.each(['direct', 'group'] as const)(
    'uses the active %s call toolbar and enables participant details only for groups',
    (type) => {
      const toolbar = document.createElement('div');
      const revealChat = vi.fn();
      const pinned = { ...message('1', 'self', 'План встречи'), pinned_at: '2026-08-26T10:00:00Z' };
      const screen = render(
        <ChatsPage
          userId="self"
          chats={[{ ...ownerChat, type }]}
          friends={[]}
          activeChatId="chat-a"
          joinedChatId="chat-a"
          callToolbarTarget={toolbar}
          onRevealCallChat={revealChat}
          messages={[pinned]}
          chatsLoading={false}
          messagesLoading={false}
          messagesError=""
          sentMessageVersion={0}
          onOpenChat={vi.fn(async () => undefined)}
          onRetryMessages={vi.fn()}
          onSendMessage={vi.fn(async () => true)}
          onCreateGroup={vi.fn(async () => true)}
          onJoinInvite={vi.fn(async () => true)}
          onStartCall={vi.fn(async () => undefined)}
          onCreateInvite={vi.fn(async () => undefined)}
          onUpdateRetention={vi.fn(async () => undefined)}
          onClearHistory={vi.fn(async () => undefined)}
          onAddMember={vi.fn(async () => true)}
          onJoinCall={vi.fn()}
        />,
      );
      const actions = within(toolbar);
      const pin = actions.getByRole('button', { name: 'Закреплённые сообщения' });
      expect(pin.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(pin);
      expect(pin.getAttribute('aria-pressed')).toBe('false');

      const details = actions.getByRole('button', { name: 'Показать профиль' });
      expect((details as HTMLButtonElement).disabled).toBe(type === 'direct');
      fireEvent.click(details);
      expect(Boolean(screen.container.querySelector('.group-members-panel'))).toBe(
        type === 'group',
      );

      const search = actions.getByRole('textbox');
      fireEvent.focus(search);
      fireEvent.change(search, { target: { value: 'встречи' } });
      expect(actions.getByText('1/1')).toBeTruthy();
      expect(revealChat).toHaveBeenCalledTimes(type === 'group' ? 3 : 2);
    },
  );

  it('lets the owner change retention and requires confirmation before clearing', async () => {
    const onUpdateRetention = vi.fn(async () => undefined);
    const onClearHistory = vi.fn(async () => undefined);
    const { getByRole } = render(
      <ChatsPage
        userId="self"
        chats={[ownerChat]}
        friends={[]}
        activeChatId="chat-a"
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={onUpdateRetention}
        onClearHistory={onClearHistory}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />,
    );

    fireEvent.click(getByRole('button', { name: 'Действия с чатом' }));
    fireEvent.click(getByRole('button', { name: 'Настройки чата' }));
    fireEvent.change(getByRole('combobox', { name: 'Срок хранения сообщений' }), {
      target: { value: 'forever' },
    });
    expect(onUpdateRetention).toHaveBeenCalledWith(null);
    await waitFor(() =>
      expect(
        (getByRole('combobox', { name: 'Срок хранения сообщений' }) as HTMLSelectElement).disabled,
      ).toBe(false),
    );

    fireEvent.click(getByRole('button', { name: 'Очистить чат' }));
    expect(onClearHistory).not.toHaveBeenCalled();
    fireEvent.click(getByRole('button', { name: 'Подтвердить очистку' }));
    expect(onClearHistory).toHaveBeenCalledOnce();
  });

  it('opens the group avatar editor and shows the member list in the right panel', async () => {
    const onUpdateGroupAvatar = vi.fn(async () => true);
    const onAddMember = vi.fn(async () => true);
    const chat: ChatItem = {
      ...ownerChat,
      avatarUrl: 'https://api.example.test/group.webp',
      avatarPositionX: 42,
      avatarPositionY: 61,
      avatarScale: 135,
      members: [
        { id: 'self', username: 'gera_1', displayName: 'Гера', role: 'owner' },
        { id: 'friend', username: 'alex_1', displayName: 'Алексей', role: 'member' },
      ],
    };
    const { getByRole, getByText, getByAltText, queryByRole } = render(
      <ChatsPage
        userId="self"
        chats={[chat]}
        friends={[
          {
            id: 'friend',
            username: 'alex_1',
            displayName: 'Алексей',
            presence: 'online',
          },
          {
            id: 'marina',
            username: 'marina_1',
            displayName: 'Марина',
            presence: 'away',
          },
        ]}
        activeChatId="chat-a"
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onAddMember={onAddMember}
        onUpdateGroupAvatar={onUpdateGroupAvatar}
        onJoinCall={vi.fn()}
      />,
    );

    expect(getByRole('complementary', { name: 'Участники группы' })).toBeTruthy();
    expect(getByText('Участники — 2')).toBeTruthy();
    const groupSearch = getByRole('textbox', { name: 'Искать в Команда' });
    expect(groupSearch.getAttribute('placeholder')).toBe('Искать в «Команда»');
    expect(
      groupSearch.closest('header')?.parentElement?.classList.contains('messenger-layout'),
    ).toBe(true);
    expect(groupSearch.closest('label')?.previousElementSibling?.getAttribute('aria-label')).toBe(
      'Скрыть профиль',
    );
    expect(groupSearch.closest('label')).toBe(
      groupSearch.closest('.active-chat-actions')?.lastElementChild,
    );
    fireEvent.click(getByRole('button', { name: 'Открыть профиль Алексей' }));
    expect(getByRole('dialog', { name: 'Профиль Алексей' })).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Закрыть профиль' }));

    fireEvent.click(getByRole('button', { name: 'Пригласить в группу' }));
    expect(getByRole('dialog', { name: 'Пригласить в группу' })).toBeTruthy();
    expect(
      (getByRole('checkbox', { name: 'Алексей уже в группе' }) as HTMLInputElement).disabled,
    ).toBe(true);
    fireEvent.click(getByRole('checkbox', { name: 'Пригласить Марина' }));
    fireEvent.click(getByRole('button', { name: 'Пригласить' }));
    await waitFor(() => expect(onAddMember).toHaveBeenCalledWith('marina_1'));
    await waitFor(() => expect(queryByRole('dialog', { name: 'Пригласить в группу' })).toBeNull());

    fireEvent.click(getByRole('button', { name: 'Изменить аватар группы' }));
    expect(getByRole('dialog', { name: 'Редактировать группу' })).toBeTruthy();
    const titleInput = getByRole('textbox', { name: 'Название группы' }) as HTMLInputElement;
    expect(titleInput.value).toBe('Команда');
    fireEvent.change(titleInput, { target: { value: 'Новая команда' } });
    const preview = getByAltText('Предпросмотр аватара группы') as HTMLImageElement;
    expect(preview.style.transform).toContain('translate(');
    fireEvent.change(getByRole('slider', { name: 'Размер аватара' }), {
      target: { value: '150' },
    });
    expect(preview.style.transform).toContain('scale(1.5)');
    fireEvent.click(getByRole('button', { name: /Сохранить/ }));
    await waitFor(() =>
      expect(onUpdateGroupAvatar).toHaveBeenCalledWith(
        'chat-a',
        'Новая команда',
        undefined,
        42,
        61,
        150,
      ),
    );
    await waitFor(() => expect(queryByRole('dialog', { name: 'Редактировать группу' })).toBeNull());

    fireEvent.click(getByRole('button', { name: 'Изменить аватар группы' }));
    fireEvent.click(getByRole('button', { name: 'Закрыть' }));
    await waitFor(() => expect(queryByRole('dialog', { name: 'Редактировать группу' })).toBeNull());

    fireEvent.click(getByRole('button', { name: 'Изменить аватар группы' }));
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(queryByRole('dialog', { name: 'Редактировать группу' })).toBeNull());
  });
});

describe('Direct chat actions', () => {
  const directChat: ChatItem = {
    id: 'chat-direct',
    type: 'direct',
    title: null,
    members: [
      { id: 'self', username: 'gera_1', displayName: 'Гера' },
      { id: 'friend', username: 'alex_1', displayName: 'Алексей' },
    ],
    currentUserRole: 'owner',
  };

  it('never offers leaving a direct chat and confirms delete-for-both and block', async () => {
    const onDeleteDirectChat = vi.fn(async () => undefined);
    const onBlockUser = vi.fn(async () => undefined);
    const { getAllByRole, getByRole, getByText, queryByRole } = render(
      <ChatsPage
        userId="self"
        chats={[directChat]}
        friends={[]}
        activeChatId="chat-direct"
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onDeleteDirectChat={onDeleteDirectChat}
        onBlockUser={onBlockUser}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />,
    );

    await waitFor(() => expect(getByRole('button', { name: 'Полный профиль' })).toBeTruthy());
    fireEvent.click(getByRole('button', { name: 'Полный профиль' }));
    expect(getByRole('dialog', { name: 'Профиль Алексей' })).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Закрыть профиль' }));

    fireEvent.click(getByRole('button', { name: 'Действия с чатом' }));
    expect(queryByRole('button', { name: /Покинуть/ })).toBeNull();
    expect(queryByRole('button', { name: 'Очистить чат' })).toBeNull();
    fireEvent.click(getByRole('button', { name: 'Настройки чата' }));
    expect(getByText('История: бессрочно')).toBeTruthy();
    expect(queryByRole('combobox', { name: 'Срок хранения сообщений' })).toBeNull();
    fireEvent.pointerDown(document.body);
    expect(queryByRole('menu')).toBeNull();

    fireEvent.click(getByRole('button', { name: 'Действия с чатом' }));
    fireEvent.click(getByRole('button', { name: 'Удалить чат у обоих' }));
    fireEvent.click(getByRole('button', { name: 'Удалить у обоих' }));
    await waitFor(() => expect(onDeleteDirectChat).toHaveBeenCalledOnce());
    await waitFor(() => expect(queryByRole('alertdialog')).toBeNull());

    fireEvent.click(getByRole('button', { name: 'Действия с чатом' }));
    fireEvent.click(getByRole('button', { name: 'Заблокировать' }));
    fireEvent.click(getAllByRole('button', { name: 'Заблокировать' }).at(-1)!);
    await waitFor(() => expect(onBlockUser).toHaveBeenCalledWith('friend'));
  });
});

describe('Chat slow mode', () => {
  it('shows the anti-spam warning and keeps the composer paused after dismissal', () => {
    const chat: ChatItem = {
      id: 'chat-slow',
      type: 'direct',
      title: null,
      members: [
        { id: 'self', username: 'gera_1', displayName: 'Гера' },
        { id: 'friend', username: 'alex_1', displayName: 'Алексей' },
      ],
    };
    const { getByRole, getByText, queryByRole } = render(
      <ChatsPage
        userId="self"
        chats={[chat]}
        friends={[]}
        activeChatId="chat-slow"
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        slowModeUntil={Date.now() + 30_000}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />,
    );

    expect(getByRole('alertdialog', { name: 'ВОУ, ВОУ, ПОЛЕГЧЕ!' })).toBeTruthy();
    expect(getByText('Вы отправляете сообщения слишком быстро!')).toBeTruthy();
    expect((getByRole('textbox', { name: 'Сообщение' }) as HTMLTextAreaElement).disabled).toBe(
      true,
    );

    fireEvent.click(getByRole('button', { name: 'Закрыть предупреждение' }));
    expect(queryByRole('alertdialog')).toBeNull();
    expect((getByRole('textbox', { name: 'Сообщение' }) as HTMLTextAreaElement).disabled).toBe(
      true,
    );
  });
});

describe('Resizable chat list', () => {
  const chat: ChatItem = {
    id: 'chat-a',
    type: 'direct',
    title: null,
    members: [
      { id: 'self', username: 'gera_1', displayName: 'Гера' },
      { id: 'friend', username: 'alex_1', displayName: 'Алексей' },
    ],
  };

  const renderPage = (
    onSendImage = vi.fn(async () => true),
    onSendMessage = vi.fn(async () => true),
  ) =>
    render(
      <ChatsPage
        userId="self"
        chats={[chat]}
        friends={[]}
        activeChatId="chat-a"
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={onSendMessage}
        onSendImage={onSendImage}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />,
    );

  it('preserves an over-limit draft and sends once it fits the limit', async () => {
    const send = vi.fn(async () => true);
    const { getByRole, getByText } = renderPage(undefined, send);
    const input = getByRole('textbox', { name: 'Сообщение' }) as HTMLTextAreaElement;
    const body = 'а'.repeat(2000);
    fireEvent.change(input, { target: { value: body + 'а' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    expect(input.value).toHaveLength(2001);
    expect(getByText('-1 · лимит 2000 символов')).toBeTruthy();

    fireEvent.change(input, { target: { value: body } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(input.value).toBe(''));
    expect(send).toHaveBeenCalledOnce();
  });

  it('renders the direct profile as a separate island', async () => {
    const { getByRole } = renderPage();
    const panel = getByRole('complementary', { name: 'Профиль собеседника' });

    expect(panel.firstElementChild?.classList.contains('chat-profile-island')).toBe(true);
    await waitFor(() => expect(panel.querySelector('.chat-profile-avatar')).toBeTruthy());
    const avatar = panel.querySelector('.chat-profile-avatar')!;
    expect(avatar.querySelector('.avatar-presence-badge')).toBeTruthy();
    expect(panel.querySelector('.chat-profile-identity .chat-presence')).toBeNull();
  });

  it('keeps a loaded profile visible during refresh and failure, and updates presence without a new request', async () => {
    const profile = {
      id: 'friend',
      username: 'alex_1',
      displayName: 'Алексей',
      bio: 'Описание друга',
      avatarUrl: null,
      coverUrl: null,
      registeredAt: '2026-08-26T00:00:00Z',
      presence: 'offline',
      mutualFriendsCount: 0,
      mutualFriends: [],
    };
    const refresh: { promise?: Promise<unknown> } = {};
    const request = vi
      .spyOn(accountClient, 'request')
      .mockImplementation(async (path) =>
        path === '/v1/users/friend/profile' ? (refresh.promise ?? { profile }) : { call: null },
      );
    const profileRequests = () =>
      request.mock.calls.filter(([path]) => path === '/v1/users/friend/profile').length;
    const page = (revision = 0, presence: 'online' | 'offline' = 'offline') => (
      <ChatsPage
        userId="self"
        chats={[
          {
            ...chat,
            members: chat.members.map((member) =>
              member.id === 'friend' ? { ...member, presence } : member,
            ),
          },
        ]}
        friends={[]}
        activeChatId="chat-a"
        profileRevision={revision}
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />
    );
    const screen = render(page());
    const panel = screen.getByRole('complementary', { name: 'Профиль собеседника' });
    await within(panel).findByText('Описание друга');
    const avatar = panel.querySelector('.chat-profile-avatar');
    const count = profileRequests();
    screen.rerender(page(0, 'online'));
    expect(profileRequests()).toBe(count);
    expect(panel.querySelector('.chat-profile-avatar')).toBe(avatar);
    expect(panel.querySelector('.profile-panel-skeleton')).toBeNull();
    expect(
      within(panel).getByRole('button', { name: 'Открыть полный профиль Алексей. В сети' }),
    ).toBeTruthy();
    let rejectRefresh!: (reason: Error) => void;
    refresh.promise = new Promise((_resolve, reject) => {
      rejectRefresh = reject;
    });
    screen.rerender(page(1, 'online'));
    expect(panel.querySelector('.chat-profile-avatar')).toBe(avatar);
    expect(panel.querySelector('.profile-panel-skeleton')).toBeNull();
    await act(async () => rejectRefresh(Error('offline')));
    expect(within(panel).getByText('Описание друга')).toBeTruthy();
    expect(panel.querySelector('.chat-profile-avatar')).toBe(avatar);
  });

  it('reveals chat actions with a horizontal mobile swipe and confirms deletion', async () => {
    const onDeleteChat = vi.fn(async () => undefined);
    const view = render(
      <ChatsPage
        mobile
        userId="self"
        chats={[chat]}
        friends={[]}
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onDeleteChat={onDeleteChat}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />,
    );
    const row = view.container.querySelector<HTMLElement>('.swipe-chat-row')!;
    const pointer = (type: string, clientX: number, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
      Object.defineProperties(event, {
        pointerId: { value: 4 },
        pointerType: { value: 'touch' },
      });
      fireEvent(row, event);
    };

    expect(row.classList.contains('actions-visible')).toBe(false);
    pointer('pointerdown', 260, 100);
    pointer('pointermove', 200, 102);
    expect(row.classList.contains('actions-visible')).toBe(false);
    const actions = row.querySelector<HTMLElement>('.conversation-swipe-actions')!;
    expect(Number(actions.style.opacity)).toBeGreaterThan(0);
    expect(Number(actions.style.opacity)).toBeLessThan(1);
    pointer('pointerup', 200, 102);
    expect(row.classList.contains('actions-visible')).toBe(false);
    expect(actions.style.visibility).toBe('hidden');

    pointer('pointerdown', 260, 100);
    pointer('pointermove', 100, 104);
    pointer('pointerup', 100, 104);
    expect(row.classList.contains('actions-visible')).toBe(true);

    pointer('pointerdown', 100, 104);
    pointer('pointermove', 110, 105);
    expect(row.classList.contains('actions-visible')).toBe(false);
    pointer('pointerup', 110, 105);
    expect(row.classList.contains('actions-visible')).toBe(false);

    pointer('pointerdown', 260, 100);
    pointer('pointermove', 100, 104);
    pointer('pointerup', 100, 104);

    fireEvent.click(view.getByRole('button', { name: 'Без звука' }));
    expect(localStorage.getItem('trlka:muted-chats:self')).toContain(chat.id);

    pointer('pointerdown', 260, 100);
    pointer('pointermove', 100, 104);
    pointer('pointerup', 100, 104);
    fireEvent.click(view.getByRole('button', { name: 'Удалить' }));
    expect(view.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Удалить чат' }));
    await waitFor(() => expect(onDeleteChat).toHaveBeenCalledWith(chat.id));
  });

  it('grows for a multiline draft but never sizes the empty field to its placeholder', () => {
    const { getByRole } = renderPage();
    const input = getByRole('textbox', { name: 'Сообщение' });
    expect(input.style.height).toBe('');
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 110 });
    fireEvent.change(input, { target: { value: 'Первая\nВторая' } });
    expect(input.style.height).toBe('110px');
    fireEvent.change(input, { target: { value: '' } });
    expect(input.style.height).toBe('');
  });

  it('replaces the native composer menu with Trlka controls', () => {
    const { getByRole, queryByRole } = renderPage();
    const textarea = getByRole('textbox', { name: 'Сообщение' });

    fireEvent.contextMenu(textarea, { clientX: 100, clientY: 100 });

    expect(getByRole('menu', { name: 'Действия с полем сообщения' })).toBeTruthy();
    expect(getByRole('menuitem', { name: 'Предложения' })).toBeTruthy();
    expect(getByRole('menuitem', { name: 'Языки' })).toBeTruthy();
    expect(getByRole('menuitem', { name: /Вставить/ })).toBeTruthy();

    fireEvent.click(getByRole('menuitemcheckbox', { name: 'Проверка правописания' }));
    expect(textarea.getAttribute('spellcheck')).toBe('false');

    fireEvent.click(getByRole('menuitemcheckbox', { name: 'Кнопка отправки сообщений' }));
    expect(queryByRole('button', { name: 'Отправить сообщение' })).toBeNull();
  });

  it('shrinks only to the left and restores the saved width', () => {
    const first = renderPage();
    const divider = first.getByRole('separator', { name: 'Изменить ширину списка чатов' });
    const pointerEvent = (type: string, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      return event;
    };
    fireEvent(divider, pointerEvent('pointerdown', 300));
    fireEvent(divider, pointerEvent('pointermove', 220));
    fireEvent(divider, pointerEvent('pointerup', 220));

    expect(localStorage.getItem('freetalkChatSidebarWidth')).toBe('220');
    expect(
      first.container
        .querySelector<HTMLElement>('.messenger-layout')
        ?.style.getPropertyValue('--conversation-sidebar-width'),
    ).toBe('220px');

    first.unmount();
    const second = renderPage();
    expect(
      second.container
        .querySelector<HTMLElement>('.messenger-layout')
        ?.style.getPropertyValue('--conversation-sidebar-width'),
    ).toBe('220px');
  });

  it('prepares and sends an image pasted into the message field', async () => {
    const onSendImage = vi.fn(async () => true);
    const close = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 320, height: 180, close })),
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'high',
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
      'data:image/webp;base64,dGh1bWI=',
    );
    const { getByRole, findByAltText } = renderPage(onSendImage);
    const textarea = getByRole('textbox', { name: 'Сообщение' });
    const image = new File(['photo'], 'clipboard.png', { type: 'image/png' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => image }],
      },
    });

    expect(await findByAltText('Предпросмотр отправляемой фотографии')).toBeTruthy();
    fireEvent.change(textarea, { target: { value: 'Из буфера' } });
    fireEvent.click(getByRole('button', { name: 'Отправить сообщение' }));
    await waitFor(() =>
      expect(onSendImage).toHaveBeenCalledWith(
        expect.stringMatching(/^data:image\/png;base64,/),
        'Из буфера',
        'data:image/webp;base64,dGh1bWI=',
      ),
    );
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('Message interactions', () => {
  it('does not carry a draft into another chat', () => {
    const chats: ChatItem[] = [
      {
        id: 'chat-a',
        type: 'group',
        title: 'Первый чат',
        members: [{ id: 'self', username: 'gera_1', displayName: 'Гера', role: 'owner' }],
        currentUserRole: 'owner',
      },
      {
        id: 'chat-b',
        type: 'group',
        title: 'Второй чат',
        members: [{ id: 'self', username: 'gera_1', displayName: 'Гера', role: 'owner' }],
        currentUserRole: 'owner',
      },
    ];
    const page = (activeChatId: string) => (
      <ChatsPage
        userId="self"
        chats={chats}
        friends={[]}
        activeChatId={activeChatId}
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />
    );
    const view = render(page('chat-a'));
    fireEvent.change(view.getByRole('textbox', { name: 'Сообщение' }), {
      target: { value: 'Черновик только для первого чата' },
    });

    view.rerender(page('chat-b'));

    expect((view.getByRole('textbox', { name: 'Сообщение' }) as HTMLTextAreaElement).value).toBe(
      '',
    );
  });

  it('opens the Trlka context menu and accepts a custom emoji reaction', async () => {
    const onReact = vi.fn(async () => true);
    const source = {
      ...message('8', 'friend', 'Выберите реакцию'),
      reactions: [{ emoji: '❤️', count: 2, userIds: ['friend'] }],
    };
    const { getByRole, getByText } = render(
      <MessageList
        chatId="chat-a"
        userId="self"
        groupChat
        messages={[source]}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
        onReact={onReact}
      />,
    );

    fireEvent.contextMenu(getByText('Выберите реакцию').closest('article')!, {
      clientX: 100,
      clientY: 100,
    });
    expect(getByRole('menu', { name: 'Действия с сообщением' })).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Все реакции' }));
    const input = getByRole('textbox', { name: 'Любой эмодзи' });
    fireEvent.change(input, { target: { value: '🦄' } });
    fireEvent.click(getByRole('button', { name: 'Поставить введённую реакцию' }));
    await waitFor(() => expect(onReact).toHaveBeenCalledWith('8', '🦄'));
  });

  it('opens message actions with a touch long press', () => {
    vi.useFakeTimers();
    const source = message('8', 'friend', 'Долгое нажатие');
    const { getByRole, getByText } = render(
      <MessageList
        chatId="chat-a"
        userId="self"
        groupChat
        messages={[source]}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
      />,
    );

    const pointerDown = new MouseEvent('pointerdown', {
      bubbles: true,
      button: 0,
      clientX: 90,
      clientY: 120,
    });
    Object.defineProperty(pointerDown, 'pointerType', { value: 'touch' });
    fireEvent(getByText('Долгое нажатие').closest('article')!, pointerDown);
    act(() => vi.advanceTimersByTime(480));
    expect(getByRole('menu', { name: 'Действия с сообщением' })).toBeTruthy();
  });

  it('edits an own message from the quick toolbar and marks edited messages', async () => {
    const onEdit = vi.fn(async () => true);
    const source = {
      ...message('8', 'self', 'Первоначальный текст'),
      edited_at: '2026-09-06T12:00:00.000Z',
    };
    const { getByRole, getByText } = render(
      <MessageList
        chatId="chat-a"
        userId="self"
        groupChat={false}
        messages={[source]}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
        onEdit={onEdit}
      />,
    );

    expect(getByText('изменено')).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Изменить сообщение' }));
    const input = getByRole('textbox', { name: 'Текст сообщения' });
    fireEvent.change(input, { target: { value: 'Новый текст' } });
    fireEvent.click(getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(onEdit).toHaveBeenCalledWith('8', 'Новый текст'));
  });

  it('places edit directly below reply in the full menu for an own text message', () => {
    const { getAllByRole, getByText } = render(
      <MessageList
        chatId="chat-a"
        userId="self"
        groupChat={false}
        messages={[message('8', 'self', 'Моё сообщение')]}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
      />,
    );

    fireEvent.contextMenu(getByText('Моё сообщение').closest('article')!, {
      clientX: 100,
      clientY: 100,
    });
    expect(
      getAllByRole('menuitem')
        .slice(0, 2)
        .map((item) => item.textContent?.trim()),
    ).toEqual(['Ответить', 'Изменить']);
  });

  it('replies with the source id and renders forwarded, pinned and reacted states', async () => {
    const onSendMessage = vi.fn(async () => true);
    const source: MessageItem = {
      ...message('9', 'friend', 'Исходное сообщение'),
      pinned_at: '2026-08-26T10:09:30.000Z',
      reply_to: {
        id: '8',
        kind: 'text',
        body: 'Предыдущее сообщение',
        sender_id: 'friend',
        display_name: 'Алексей',
      },
      metadata: { forwardedFrom: { displayName: 'Команда Trlka' } },
      reactions: [{ emoji: '🔥', count: 3, userIds: ['self', 'friend'] }],
    };
    const chat: ChatItem = {
      id: 'chat-a',
      type: 'group',
      title: 'Команда',
      members: [{ id: 'self', username: 'gera_1', displayName: 'Гера', role: 'owner' }],
      currentUserRole: 'owner',
    };
    const { container, getByRole, getByText } = render(
      <ChatsPage
        userId="self"
        chats={[chat]}
        friends={[]}
        activeChatId="chat-a"
        messages={[source]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={onSendMessage}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />,
    );

    expect(getByText('Переслано от Команда Trlka')).toBeTruthy();
    expect(getByText('Закреплённое сообщение')).toBeTruthy();
    const pinnedToggle = getByRole('button', { name: 'Закреплённые сообщения' });
    expect(pinnedToggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pinnedToggle);
    expect(container.querySelector('.message-pinned-banner')).toBeNull();
    fireEvent.click(pinnedToggle);
    expect(getByText('Закреплённое сообщение')).toBeTruthy();
    expect(container.querySelector('.message-reactions > button.mine')).not.toBeNull();
    fireEvent.contextMenu(container.querySelector('.message-bubble-row')!, {
      clientX: 120,
      clientY: 120,
    });
    fireEvent.click(getByRole('menuitem', { name: 'Ответить' }));
    expect(getByText('Ответ для Алексей')).toBeTruthy();
    const composer = getByRole('textbox', { name: 'Сообщение' });
    fireEvent.change(composer, { target: { value: 'Мой ответ' } });
    fireEvent.click(getByRole('button', { name: 'Отправить сообщение' }));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledWith('Мой ответ', '9'));
  });

  it('keeps an older pinned message visible and requests it when outside the loaded page', async () => {
    const onReveal = vi.fn(async () => true);
    const pinned = {
      ...message('6', 'friend', 'Важное старое сообщение'),
      pinned_at: '2026-08-25T10:00:00.000Z',
    };
    const { getByRole, getByText, queryByText } = render(
      <MessageList
        chatId="chat-a"
        userId="self"
        groupChat
        messages={[message('7', 'friend', 'Последнее сообщение')]}
        pinnedMessage={pinned}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
        onReveal={onReveal}
      />,
    );

    expect(getByText('Закреплённое сообщение')).toBeTruthy();
    expect(getByText('Важное старое сообщение')).toBeTruthy();
    expect(queryByText('Важное старое сообщение', { selector: '.message-bubble p' })).toBeNull();
    fireEvent.click(getByRole('button', { name: /Закреплённое сообщение/ }));
    await waitFor(() => expect(onReveal).toHaveBeenCalledWith('6'));
  });

  it('selects and sends an arbitrary file from the attachment button', async () => {
    const onSendFile = vi.fn(async () => true);
    const chat: ChatItem = {
      id: 'chat-files',
      type: 'group',
      title: 'Файлы',
      members: [{ id: 'self', username: 'gera_1', displayName: 'Гера', role: 'owner' }],
      currentUserRole: 'owner',
    };
    const { container, getByRole, getByText } = render(
      <ChatsPage
        userId="self"
        chats={[chat]}
        friends={[]}
        activeChatId="chat-files"
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onSendFile={onSendFile}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />,
    );
    const file = new File(['payload'], 'notes.pdf', { type: 'application/pdf' });
    const input = container.querySelector<HTMLInputElement>('.composer-image-input')!;
    expect(input.getAttribute('accept')).toBeNull();
    fireEvent.change(input, { target: { files: [file] } });
    expect(getByText('notes.pdf')).toBeTruthy();
    expect(getByRole('button', { name: 'Добавить файл или фотографию' })).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Отправить сообщение' }));
    await waitFor(() =>
      expect(onSendFile).toHaveBeenCalledWith(file, '', undefined, expect.any(Function)),
    );
  });

  it('searches the configured GIF provider and sends an animated compact rendition', async () => {
    const onSendGif = vi.fn(async () => true);
    const originalRequest = accountClient.request.bind(accountClient);
    vi.spyOn(accountClient, 'request').mockImplementation((path, init, retry) =>
      path === '/v1/gifs/config'
        ? (Promise.resolve({ provider: 'KLIPY', apiKey: 'fixture-key' }) as never)
        : originalRequest(path, init, retry),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              result: true,
              data: {
                has_next: false,
                data: [
                  {
                    id: '17',
                    title: 'Happy reaction',
                    slug: 'happy-reaction',
                    file: {
                      md: {
                        gif: {
                          url: 'https://static.klipy.com/happy-reaction.gif',
                          width: 320,
                          height: 180,
                          size: 10000,
                        },
                      },
                      xs: {
                        gif: {
                          url: 'https://static.klipy.com/happy-reaction-preview.gif',
                          width: 160,
                          height: 90,
                          size: 2000,
                        },
                      },
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const chat: ChatItem = {
      id: 'chat-gif',
      type: 'group',
      title: 'GIF чат',
      members: [{ id: 'self', username: 'gera_1', displayName: 'Гера', role: 'owner' }],
      currentUserRole: 'owner',
    };
    const { findByRole, getByRole } = render(
      <ChatsPage
        userId="self"
        chats={[chat]}
        friends={[]}
        activeChatId="chat-gif"
        messages={[]}
        chatsLoading={false}
        messagesLoading={false}
        messagesError=""
        sentMessageVersion={0}
        onOpenChat={vi.fn(async () => undefined)}
        onRetryMessages={vi.fn()}
        onSendMessage={vi.fn(async () => true)}
        onSendGif={onSendGif}
        onCreateGroup={vi.fn(async () => true)}
        onJoinInvite={vi.fn(async () => true)}
        onStartCall={vi.fn(async () => undefined)}
        onCreateInvite={vi.fn(async () => undefined)}
        onUpdateRetention={vi.fn(async () => undefined)}
        onClearHistory={vi.fn(async () => undefined)}
        onAddMember={vi.fn(async () => true)}
        onJoinCall={vi.fn()}
      />,
    );

    fireEvent.click(getByRole('button', { name: 'Открыть поиск GIF' }));
    const result = await findByRole('button', { name: 'Отправить GIF: Happy reaction' });
    fireEvent.click(result);
    await waitFor(() =>
      expect(onSendGif).toHaveBeenCalledWith({
        providerId: '17',
        url: 'https://static.klipy.com/happy-reaction.gif',
        previewUrl: 'https://static.klipy.com/happy-reaction-preview.gif',
        width: 320,
        height: 180,
        alt: 'Happy reaction',
        attribution: {
          provider: 'KLIPY',
          title: 'Happy reaction',
          pageUrl: 'https://klipy.com/gifs/happy-reaction',
        },
      }),
    );
  });
});

describe('download receipts', () => {
  it('shows a separate folder action only after a native file is fully saved and retains it on remount', async () => {
    const previousUser = accountClient.user;
    const originalBridge = Object.getOwnPropertyDescriptor(window, 'trlkaLinuxDesktop');
    accountClient.user = {
      id: 'self',
      email: 'self@example.test',
      username: 'self',
      displayName: 'Self',
      emailVerified: true,
      avatarUrl: null,
      registeredAt: new Date().toISOString(),
    };
    const bridge = {
      begin: vi.fn().mockResolvedValue(undefined),
      append: vi.fn().mockResolvedValue(undefined),
      finish: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      reveal: vi.fn().mockResolvedValue(undefined),
    };
    Object.defineProperty(window, 'trlkaLinuxDesktop', {
      configurable: true,
      value: { downloads: bridge },
    });
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(accountClient, 'streamChatFile').mockImplementation(async (_id, _size, write) => {
      await write(new Uint8Array([1, 2, 3]));
      await wait;
    });
    const file = {
      ...message('1', 'self', ''),
      id: 'native-download-location-1',
      expires_at: null,
      kind: 'file',
      metadata: { filename: 'report.pdf', size: 3 },
    };
    try {
      const page = render(view('native-download-chat', [file]));
      expect(page.queryByRole('button', { name: 'Показать в папке: report.pdf' })).toBeNull();
      fireEvent.click(page.getByRole('button', { name: 'Скачать: report.pdf' }));
      await waitFor(() => expect(bridge.append).toHaveBeenCalledOnce());
      expect(page.queryByLabelText('Файл скачан')).toBeNull();
      expect(page.queryByRole('button', { name: 'Показать в папке: report.pdf' })).toBeNull();
      finish();
      await page.findByLabelText('Файл скачан');
      const folder = page.getByRole('button', { name: 'Показать в папке: report.pdf' });
      expect(folder.closest('.chat-file-message')).toBeTruthy();
      expect(folder.parentElement?.closest('button')).toBeNull();
      fireEvent.click(folder);
      await waitFor(() =>
        expect(bridge.reveal).toHaveBeenCalledExactlyOnceWith(bridge.begin.mock.calls[0]![0]),
      );
      expect(accountClient.streamChatFile).toHaveBeenCalledOnce();
      page.unmount();
      const again = render(view('native-download-chat', [file]));
      expect(again.getByRole('button', { name: 'Показать в папке: report.pdf' })).toBeTruthy();
      bridge.reveal.mockRejectedValueOnce(new Error('File moved'));
      fireEvent.click(again.getByRole('button', { name: 'Показать в папке: report.pdf' }));
      expect(await again.findByRole('alert')).toHaveProperty(
        'textContent',
        'Не удалось найти скачанный файл. Возможно, он перемещён или удалён.',
      );
      expect(accountClient.streamChatFile).toHaveBeenCalledOnce();
      fireEvent.click(again.getByRole('button', { name: 'Скачать повторно: report.pdf' }));
      await waitFor(() => expect(bridge.finish).toHaveBeenCalledTimes(2));
      expect(again.queryByRole('alert')).toBeNull();
    } finally {
      accountClient.user = previousUser;
      if (originalBridge) Object.defineProperty(window, 'trlkaLinuxDesktop', originalBridge);
      else Reflect.deleteProperty(window, 'trlkaLinuxDesktop');
    }
  });

  it('shows a check after downloading, retains it across chat remounts, and downloads again on click', async () => {
    const previousUser = accountClient.user;
    accountClient.user = {
      id: 'self',
      email: 'self@example.test',
      username: 'self',
      displayName: 'Self',
      emailVerified: true,
      avatarUrl: null,
      registeredAt: new Date().toISOString(),
    };
    const download = vi.spyOn(accountClient, 'chatFileBlob').mockResolvedValue(new Blob(['file']));
    const create = URL.createObjectURL,
      revoke = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:download-test'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const file = {
      ...message('1', 'self', ''),
      id: 'download-receipt-1',
      expires_at: null,
      kind: 'file',
      metadata: { filename: 'report.pdf', size: 4 },
    };
    try {
      const page = render(view('download-receipt-chat', [file]));
      fireEvent.click(page.getByRole('button', { name: 'Скачать: report.pdf' }));
      await page.findByLabelText('Файл скачан');
      expect(download).toHaveBeenCalledOnce();
      page.unmount();
      const again = render(view('download-receipt-chat', [file]));
      expect(again.getByLabelText('Файл скачан')).toBeTruthy();
      fireEvent.click(again.getByRole('button', { name: 'Скачать повторно: report.pdf' }));
      await waitFor(() => expect(download).toHaveBeenCalledTimes(2));
      expect(await again.findByLabelText('Файл скачан')).toBeTruthy();
    } finally {
      accountClient.user = previousUser;
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
    }
  });
});
