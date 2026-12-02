import { useSyncExternalStore } from 'react';

const key = 'trlka.showBottomQR';
const changed = 'trlka:bottom-qr-changed';
let fallback = true;

export function readMobileQrShortcut() {
  try {
    return localStorage.getItem(key) !== 'false';
  } catch {
    return fallback;
  }
}

export function setMobileQrShortcut(visible: boolean) {
  fallback = visible;
  try {
    localStorage.setItem(key, String(visible));
  } catch {
    // Keep the control usable for this session if browser storage is unavailable.
  }
  window.dispatchEvent(new Event(changed));
}

function subscribe(listener: () => void) {
  const stored = (event: StorageEvent) => {
    if (event.key === key || event.key === null) listener();
  };
  window.addEventListener(changed, listener);
  window.addEventListener('storage', stored);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener('storage', stored);
  };
}

export function useMobileQrShortcut() {
  return useSyncExternalStore(subscribe, readMobileQrShortcut, () => true);
}
