// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const windowApi = vi.hoisted(() => ({
  close: vi.fn().mockResolvedValue(undefined),
  isMaximized: vi.fn<() => Promise<boolean>>(),
  minimize: vi.fn().mockResolvedValue(undefined),
  onResized: vi.fn().mockResolvedValue(vi.fn()),
  onMoved: vi.fn().mockResolvedValue(vi.fn()),
  outerPosition: vi.fn().mockResolvedValue({ x: 100, y: 80 }),
  scaleFactor: vi.fn().mockResolvedValue(1),
  setPosition: vi.fn().mockResolvedValue(undefined),
  toggleMaximize: vi.fn().mockResolvedValue(undefined),
}));

const coreApi = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

const availability = vi.hoisted(() => ({
  value: 'checking' as 'checking' | 'online' | 'offline',
  listeners: new Set<() => void>(),
}));

vi.mock('../lib/server-endpoints', () => ({
  serverEndpoints: {
    availabilitySnapshot: () => availability.value,
    subscribeAvailability: (listener: () => void) => {
      availability.listeners.add(listener);
      return () => availability.listeners.delete(listener);
    },
  },
}));

vi.mock('@tauri-apps/api/core', () => coreApi);

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => windowApi,
}));

import { CustomTitleBar } from './CustomTitleBar';

beforeEach(() => {
  vi.clearAllMocks();
  windowApi.close.mockResolvedValue(undefined);
  windowApi.isMaximized.mockResolvedValue(false);
  windowApi.minimize.mockResolvedValue(undefined);
  windowApi.onResized.mockResolvedValue(vi.fn());
  windowApi.onMoved.mockResolvedValue(vi.fn());
  windowApi.outerPosition.mockResolvedValue({ x: 100, y: 80 });
  windowApi.scaleFactor.mockResolvedValue(1);
  windowApi.setPosition.mockResolvedValue(undefined);
  windowApi.toggleMaximize.mockResolvedValue(undefined);
  coreApi.invoke.mockResolvedValue(undefined);
  availability.value = 'checking';
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CustomTitleBar', () => {
  it('does not claim online before a real result and follows failure and recovery', () => {
    const { getByText } = render(<CustomTitleBar />);

    expect(getByText('Проверяем соединение…')).toBeTruthy();
    expect(getByText(/^Beta \d+$/)).toBeTruthy();
    act(() => {
      availability.value = 'offline';
      availability.listeners.forEach((listener) => listener());
    });
    expect(getByText('Нет соединения').dataset.availability).toBe('offline');
    act(() => {
      availability.value = 'online';
      availability.listeners.forEach((listener) => listener());
    });
    expect(getByText('Сервисы доступны').dataset.availability).toBe('online');
  });

  it('keeps minimize, maximize and background close connected to the native window', async () => {
    const { getByRole } = render(<CustomTitleBar />);
    await waitFor(() => expect(windowApi.isMaximized).toHaveBeenCalled());

    fireEvent.click(getByRole('button', { name: 'Свернуть' }));
    fireEvent.click(getByRole('button', { name: 'Развернуть' }));
    fireEvent.click(getByRole('button', { name: 'Свернуть в фон' }));

    expect(windowApi.minimize).toHaveBeenCalledOnce();
    expect(windowApi.toggleMaximize).toHaveBeenCalledOnce();
    expect(windowApi.close).toHaveBeenCalledOnce();
  });

  it('uses native history for back and forward navigation', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const forward = vi.spyOn(history, 'forward').mockImplementation(() => undefined);
    const { getByRole } = render(<CustomTitleBar />);

    fireEvent.click(getByRole('button', { name: 'Назад' }));
    fireEvent.click(getByRole('button', { name: 'Вперёд' }));

    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
  });

  it('toggles maximize on a double click outside window controls', async () => {
    const { container } = render(<CustomTitleBar />);
    await waitFor(() => expect(windowApi.isMaximized).toHaveBeenCalled());
    fireEvent.doubleClick(container.querySelector('.custom-titlebar-drag')!);
    await waitFor(() => expect(windowApi.toggleMaximize).toHaveBeenCalledOnce());
  });

  it('moves the real window while the title bar is dragged', async () => {
    const { container } = render(<CustomTitleBar />);
    await waitFor(() => expect(windowApi.outerPosition).toHaveBeenCalled());
    const titlebar = container.querySelector('.custom-titlebar')!;
    fireEvent.mouseDown(titlebar, { button: 0, screenX: 200, screenY: 100 });
    expect(coreApi.invoke).toHaveBeenCalledWith('main_window_start_dragging');
    fireEvent.mouseMove(window, { buttons: 1, screenX: 240, screenY: 125 });
    await waitFor(() => expect(windowApi.setPosition).toHaveBeenCalled());
  });

  it('shows restore after the native window reports maximized state', async () => {
    windowApi.isMaximized.mockResolvedValue(true);
    const { getByRole } = render(<CustomTitleBar />);
    expect(await waitFor(() => getByRole('button', { name: 'Восстановить' }))).toBeTruthy();
  });
});
