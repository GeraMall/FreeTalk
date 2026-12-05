// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useEffect, useState } from 'react';
import { t } from '../lib/app-language';
import { AppLanguageBoundary } from './AppLanguageBoundary';
import { LanguagePicker } from './LanguagePicker';

const { relaunch } = vi.hoisted(() => ({ relaunch: vi.fn(async () => undefined) }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.lang = 'ru';
  relaunch.mockClear();
  vi.restoreAllMocks();
});

it('allows choosing Russian again after English without waiting for a process restart', async () => {
  render(<LanguagePicker />);
  fireEvent.click(screen.getByRole('button', { name: 'English', hidden: true }));
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Русский', hidden: true }).hasAttribute('disabled'),
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Русский', hidden: true }));
  await waitFor(() => expect(localStorage.getItem('trlka.ui-language')).toBe('ru'));
  expect(
    screen.getByRole('button', { name: 'Русский', hidden: true }).getAttribute('aria-pressed'),
  ).toBe('true');
  expect(relaunch).not.toHaveBeenCalled();
});

it('updates the whole interface in both directions and keeps mounted state and drafts', async () => {
  const lifecycle = { mounts: 0, unmounts: 0 };
  function Conversation() {
    const [connected, setConnected] = useState(false);
    useEffect(() => {
      lifecycle.mounts++;
      return () => {
        lifecycle.unmounts++;
      };
    }, []);
    return (
      <>
        <h1>{t('Настройки')}</h1>
        <input aria-label="draft" defaultValue="" />
        <button onClick={() => setConnected(true)}>connect</button>
        <output>{connected ? 'connected' : 'idle'}</output>
        <LanguagePicker />
      </>
    );
  }
  render(<AppLanguageBoundary>{() => <Conversation />}</AppLanguageBoundary>);
  fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsent message' } });
  fireEvent.click(screen.getByRole('button', { name: 'connect' }));
  fireEvent.click(screen.getByRole('button', { name: 'English', hidden: true }));
  await waitFor(() => expect(screen.getByRole('heading').textContent).toBe('Settings'));
  expect(document.documentElement.lang).toBe('en');
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: 'Русский', hidden: true }).hasAttribute('disabled'),
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Русский', hidden: true }));
  await waitFor(() => expect(screen.getByRole('heading').textContent).toBe('Настройки'));
  expect(document.documentElement.lang).toBe('ru');
  expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('unsent message');
  expect(screen.getByRole('status').textContent).toBe('connected');
  expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
});

it('restores the saved language on mount and follows another window language changes', () => {
  localStorage.setItem('trlka.ui-language', 'en');
  render(
    <AppLanguageBoundary>
      {() => (
        <>
          <h1>{t('Настройки')}</h1>
          <LanguagePicker />
        </>
      )}
    </AppLanguageBoundary>,
  );
  expect(screen.getByRole('heading').textContent).toBe('Settings');
  act(() => {
    localStorage.setItem('trlka.ui-language', 'ru');
    window.dispatchEvent(new StorageEvent('storage', { key: 'trlka.ui-language', newValue: 'ru' }));
  });
  expect(screen.getByRole('heading').textContent).toBe('Настройки');
  expect(document.documentElement.lang).toBe('ru');
  cleanup();
  render(<LanguagePicker />);
  expect(
    screen.getByRole('button', { name: 'Русский', hidden: true }).getAttribute('aria-pressed'),
  ).toBe('true');
});

it('keeps the current language and unlocks the picker when storage is unavailable', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Storage full');
  });
  render(<LanguagePicker />);
  fireEvent.click(screen.getByRole('button', { name: 'English', hidden: true }));
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBe('Не удалось изменить язык программы.'),
  );
  expect(localStorage.getItem('trlka.ui-language')).toBe(null);
  expect(
    screen.getByRole('button', { name: 'Русский', hidden: true }).hasAttribute('disabled'),
  ).toBe(false);
});
