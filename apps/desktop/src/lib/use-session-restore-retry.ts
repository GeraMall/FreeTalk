import { useCallback, useEffect, useRef } from 'react';
import { RetryableSessionRestoreError } from './api-client';

const DELAYS = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000];

/** Retry only completed, explicitly safe restore failures, never a pending refresh POST. */
export function useSessionRestoreRetry(options: {
  failed: boolean;
  busy: boolean;
  error: unknown;
  retry: () => boolean;
}) {
  const latest = useRef(options);
  latest.current = options;
  const attempts = useRef(0);
  const inFlight = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearTimer = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  const retryManually = useCallback(() => {
    if (latest.current.busy || !latest.current.failed || inFlight.current) return;
    clearTimer();
    attempts.current = 0;
    inFlight.current = true;
    if (!latest.current.retry()) inFlight.current = false;
  }, [clearTimer]);

  useEffect(() => {
    clearTimer();
    if (!options.failed) {
      if (!options.busy) {
        attempts.current = 0;
        inFlight.current = false;
      }
      return;
    }
    inFlight.current = false;
    if (!(options.error instanceof RetryableSessionRestoreError)) return;

    const eligible = () =>
      latest.current.failed &&
      !latest.current.busy &&
      !inFlight.current &&
      latest.current.error instanceof RetryableSessionRestoreError &&
      navigator.onLine !== false &&
      document.visibilityState === 'visible' &&
      attempts.current < DELAYS.length;
    const retry = () => {
      clearTimer();
      if (!eligible()) return;
      inFlight.current = true;
      if (latest.current.retry()) attempts.current++;
      else inFlight.current = false;
    };
    const schedule = () => {
      clearTimer();
      if (!eligible()) return;
      const delay = Math.min(
        60_000,
        Math.round(DELAYS[attempts.current] * (0.8 + Math.random() * 0.4)),
      );
      timer.current = setTimeout(retry, delay);
    };
    const online = () => {
      if (eligible()) retry();
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', schedule);
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      clearTimer();
      window.removeEventListener('online', online);
      window.removeEventListener('offline', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [options.failed, options.busy, options.error, clearTimer]);

  return retryManually;
}
