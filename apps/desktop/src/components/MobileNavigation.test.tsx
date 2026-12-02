// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileNavigation } from './MobileNavigation';
import { setMobileQrShortcut } from '../lib/mobile-navigation-preference';

vi.mock('./QrLoginDialog', () => ({
  QrScanDialog: ({ onClose }: { onClose(): void }) => (
    <div role="dialog" aria-label="Сканер QR">
      <button onClick={onClose}>Закрыть QR</button>
    </div>
  ),
}));

beforeEach(() => localStorage.removeItem('trlka.showBottomQR'));
afterEach(() => {
  cleanup();
  localStorage.removeItem('trlka.showBottomQR');
});

describe('MobileNavigation', () => {
  it('renders at the document level so iOS standalone mode uses the real viewport', () => {
    const onNavigate = vi.fn();
    const { container } = render(
      <div data-testid="application-grid">
        <MobileNavigation activePage="home" onNavigate={onNavigate} />
      </div>,
    );

    const navigation = screen.getByRole('navigation', { name: 'Основная навигация' });
    expect(navigation.parentElement).toBe(document.body);
    expect(container.querySelector('.mobile-bottom-navigation')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Чаты' }));
    expect(onNavigate).toHaveBeenCalledWith('chats');
  });

  it('places the QR scanner between chats and friends and opens it without leaving the current page', () => {
    const onNavigate = vi.fn();
    render(<MobileNavigation activePage="chats" onNavigate={onNavigate} />);
    const navigation = screen.getByRole('navigation', { name: 'Основная навигация' });
    expect(
      within(navigation)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label') || button.textContent),
    ).toEqual(['Главная', 'Чаты', 'Сканировать QR для входа', 'Друзья', 'История']);
    fireEvent.click(screen.getByRole('button', { name: 'Сканировать QR для входа' }));
    expect(screen.getByRole('dialog', { name: 'Сканер QR' })).toBeTruthy();
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть QR' }));
    expect(screen.queryByRole('dialog', { name: 'Сканер QR' })).toBeNull();
  });

  it('applies the settings shortcut preference immediately and preserves it on remount', () => {
    const view = render(<MobileNavigation activePage="home" onNavigate={vi.fn()} />);
    act(() => setMobileQrShortcut(false));
    expect(screen.queryByRole('button', { name: 'Сканировать QR для входа' })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(4);
    view.unmount();
    render(<MobileNavigation activePage="history" onNavigate={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Сканировать QR для входа' })).toBeNull();
    act(() => setMobileQrShortcut(true));
    expect(screen.getByRole('button', { name: 'Сканировать QR для входа' })).toBeTruthy();
  });
});
