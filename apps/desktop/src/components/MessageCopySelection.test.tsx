// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageList, type MessageItem } from './ChatsPage';
import { RoomChatPanel } from './RoomChatPanel';

const body = 'До  нужный\nфрагмент  после';
const otherBody = 'Другое сообщение';
const messages: MessageItem[] = [body, otherBody].map((text, index) => ({
  id: String(index + 1),
  sender_id: 'friend',
  username: 'friend',
  display_name: 'Друг',
  kind: 'text',
  body: text,
  created_at: '2026-12-05T10:00:00.000Z',
  expires_at: null,
}));

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountChat(kind: 'direct' | 'group' | 'room' | 'legacy-room') {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
  const view = render(
    kind === 'room' || kind === 'legacy-room' ? (
      <RoomChatPanel
        messages={messages.map((message) => ({
          id: message.id,
          participantId: message.sender_id!,
          senderName: 'Друг',
          text: message.body,
          timestamp: Date.parse(message.created_at),
        }))}
        selfId="self"
        onSend={() => true}
        onAction={kind === 'room' ? vi.fn() : undefined}
        onClose={vi.fn()}
      />
    ) : (
      <MessageList
        chatId="copy-test"
        userId="self"
        groupChat={kind === 'group'}
        messages={messages}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
      />
    ),
  );
  const text = view.getByText(body, { exact: true, collapseWhitespace: false });
  const otherText = view.getByText(otherBody);
  const first = text.closest('article')!;
  const second = otherText.closest('article')!;
  const copy = () => fireEvent.click(view.getByRole('menuitem', { name: 'Копировать текст' }));
  return { ...view, writeText, text, otherText, first, second, copy };
}

function select(start: Node, startOffset: number, end = start, endOffset = startOffset) {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

function rightPointerDown(target: Element, controlClick = false) {
  const event = new Event('pointerdown', { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    button: { value: controlClick ? 0 : 2 },
    ctrlKey: { value: controlClick },
    pointerType: { value: 'mouse' },
  });
  fireEvent(target, event);
}

describe.each(['direct', 'group', 'room', 'legacy-room'] as const)('%s message copy', (kind) => {
  it('copies the exact selected fragment after menu focus clears or replaces the selection', () => {
    const screen = mountChat(kind);
    select(screen.text.firstChild!, 2, screen.text.firstChild!, body.length - 5);
    const fragment = document.getSelection()!.toString();
    rightPointerDown(screen.text);
    // Some webviews change focus before contextmenu, and menu autofocus changes it again.
    document.getSelection()!.removeAllRanges();
    fireEvent.contextMenu(screen.text);
    select(screen.otherText.firstChild!, 0, screen.otherText.firstChild!, otherBody.length);
    screen.copy();
    expect(screen.writeText).toHaveBeenCalledExactlyOnceWith(fragment);
    expect(fragment).toBe('  нужный\nфрагмент  ');
  });

  it('falls back to the complete message with no selection and resets the previous menu snapshot', () => {
    const screen = mountChat(kind);
    select(screen.text.firstChild!, 4, screen.text.firstChild!, 10);
    fireEvent.contextMenu(screen.text);
    document.getSelection()!.removeAllRanges();
    screen.copy();
    fireEvent.contextMenu(screen.otherText);
    screen.copy();
    expect(screen.writeText.mock.calls).toEqual([['нужный'], [otherBody]]);
  });

  it('never copies another message’s selection or a range spanning two messages', () => {
    const screen = mountChat(kind);
    select(screen.text.firstChild!, 4, screen.text.firstChild!, 10);
    rightPointerDown(screen.otherText);
    fireEvent.contextMenu(screen.otherText);
    screen.copy();
    expect(screen.writeText).toHaveBeenLastCalledWith(otherBody);
    select(screen.text.firstChild!, 4, screen.otherText.firstChild!, 4);
    fireEvent.contextMenu(screen.text);
    screen.copy();
    expect(screen.writeText).toHaveBeenLastCalledWith(body);
  });

  it('captures the current selection for keyboard menus without reading it again on Copy', () => {
    const screen = mountChat(kind);
    select(screen.text.firstChild!, 4, screen.text.firstChild!, 10);
    fireEvent.keyDown(screen.first, { key: 'F10', shiftKey: true });
    document.getSelection()!.removeAllRanges();
    screen.copy();
    expect(screen.writeText).toHaveBeenCalledExactlyOnceWith('нужный');
  });
});

it('preserves the selection before a Mac Control-click moves focus', () => {
  const screen = mountChat('direct');
  select(screen.text.firstChild!, 4, screen.text.firstChild!, 10);
  rightPointerDown(screen.text, true);
  document.getSelection()!.removeAllRanges();
  fireEvent.contextMenu(screen.text, { button: 0, ctrlKey: true });
  screen.copy();
  expect(screen.writeText).toHaveBeenCalledExactlyOnceWith('нужный');
});

it.each(['deleted_at', 'metadata'] as const)(
  'never copies a stale selected fragment after realtime deletion through %s',
  (deletion) => {
    const screen = mountChat('direct');
    select(screen.text.firstChild!, 4, screen.text.firstChild!, 10);
    fireEvent.contextMenu(screen.text);
    document.getSelection()!.removeAllRanges();
    screen.rerender(
      <MessageList
        chatId="copy-test"
        userId="self"
        groupChat={false}
        messages={messages.map((message, index) =>
          index === 0
            ? {
                ...message,
                body: '',
                ...(deletion === 'metadata'
                  ? { metadata: { deleted: true } }
                  : { deleted_at: '2026-12-05T10:01:00.000Z' }),
              }
            : message,
        )}
        loading={false}
        error=""
        sentMessageVersion={0}
        onRetry={vi.fn()}
        onJoinCall={vi.fn()}
      />,
    );
    screen.copy();
    expect(screen.writeText).not.toHaveBeenCalled();
  },
);

it('closes the room menu when its selected message is deleted', () => {
  const screen = mountChat('room');
  select(screen.text.firstChild!, 4, screen.text.firstChild!, 10);
  fireEvent.contextMenu(screen.text);
  screen.rerender(
    <RoomChatPanel
      messages={messages.map((message, index) => ({
        id: message.id,
        participantId: message.sender_id!,
        senderName: 'Друг',
        text: index === 0 ? '' : message.body,
        deleted: index === 0,
        timestamp: Date.parse(message.created_at),
      }))}
      selfId="self"
      onSend={() => true}
      onAction={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  expect(screen.queryByRole('menu')).toBeNull();
  expect(screen.writeText).not.toHaveBeenCalled();
});

it('copies a selection across rich-text link nodes as visible text', () => {
  const text = 'До https://example.test/ страница после';
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
  const view = render(
    <MessageList
      chatId="copy-link"
      userId="self"
      groupChat={false}
      messages={[{ ...messages[0]!, body: text }]}
      loading={false}
      error=""
      sentMessageVersion={0}
      onRetry={vi.fn()}
      onJoinCall={vi.fn()}
    />,
  );
  const content = view.container.querySelector('.message-rich-text')!;
  select(content.firstChild!, 1, content.lastChild!, 9);
  const fragment = document.getSelection()!.toString();
  fireEvent.contextMenu(content);
  document.getSelection()!.removeAllRanges();
  fireEvent.click(view.getByRole('menuitem', { name: 'Копировать текст' }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(fragment);
  expect(fragment).toBe('о https://example.test/ страница');
});
