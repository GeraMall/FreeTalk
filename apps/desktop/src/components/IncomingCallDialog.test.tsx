// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IncomingCallDialog } from './IncomingCallDialog';
import { accountClient } from '../lib/api-client';
const showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
const close = vi.fn(function (this: HTMLDialogElement) {
  this.removeAttribute('open');
});
const invitation = {
  invitationId: '11111111-1111-4111-8111-111111111111',
  roomId: 'ABCDEFGH2345',
  inviter: { id: '22222222-2222-4222-8222-222222222222', displayName: 'Друг', avatarUrl: null },
  expiresAt: new Date(Date.now() + 30_000).toISOString(),
};
beforeEach(() => {
  showModal.mockClear();
  close.mockClear();
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: showModal,
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: close });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it('shows the group and the three people already in the room', async () => {
  vi.spyOn(accountClient, 'request').mockResolvedValue({
    call: {
      roomId: invitation.roomId,
      title: 'Созвоны',
      memberIds: ['a', 'b', 'c', 'd'],
      participants: ['Пётр', 'Иван', 'Саша'].map((displayName) => ({ displayName })),
    },
  });
  render(
    <IncomingCallDialog
      invitation={invitation}
      secondsLeft={30}
      busy={false}
      onAccept={vi.fn()}
      onDecline={vi.fn()}
    />,
  );
  expect(await screen.findByText('Групповой звонок · 3')).toBeTruthy();
  expect(screen.getByText('Пётр, Иван, Саша')).toBeTruthy();
  expect(screen.getByRole('dialog', { name: 'Созвоны' })).toBeTruthy();
});

it('opens in the browser top layer and preserves the explicit accept/decline actions', () => {
  const accept = vi.fn(),
    decline = vi.fn();
  const view = render(
    <IncomingCallDialog
      invitation={invitation}
      secondsLeft={30}
      busy={false}
      onAccept={accept}
      onDecline={decline}
    />,
  );
  expect(showModal).toHaveBeenCalledOnce();
  const dialog = screen.getByRole('dialog', { name: 'Друг' });
  expect(dialog.tagName).toBe('DIALOG');
  expect(screen.getByText('Ответьте в течение 30 сек.')).toBeTruthy();
  const cancelled = fireEvent(dialog, new Event('cancel', { bubbles: true, cancelable: true }));
  expect(cancelled).toBe(false);
  expect(decline).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Принять звонок' }));
  expect(accept).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Отклонить звонок' }));
  expect(decline).toHaveBeenCalledOnce();
  view.unmount();
  expect(close).toHaveBeenCalledOnce();
});
it('keeps both actions disabled during an in-flight response', () => {
  const accept = vi.fn(),
    decline = vi.fn();
  render(
    <IncomingCallDialog
      invitation={invitation}
      secondsLeft={12}
      busy
      onAccept={accept}
      onDecline={decline}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Принять звонок' }));
  fireEvent.click(screen.getByRole('button', { name: 'Отклонить звонок' }));
  expect(accept).not.toHaveBeenCalled();
  expect(decline).not.toHaveBeenCalled();
});
