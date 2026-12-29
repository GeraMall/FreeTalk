import { useEffect, useState } from 'react';

export const MOBILE_QUERY = '(max-width: 760px), (pointer: coarse) and (max-height: 500px)';

export function mobileLayoutMatches() {
  if (typeof window === 'undefined') return false;
  return window.matchMedia?.(MOBILE_QUERY).matches === true;
}

export function useMobileLayout() {
  const [mobile, setMobile] = useState(mobileLayoutMatches);

  useEffect(() => {
    const media = window.matchMedia?.(MOBILE_QUERY);
    const update = () => setMobile(mobileLayoutMatches());
    media?.addEventListener?.('change', update);
    window.addEventListener('resize', update);
    return () => {
      media?.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  return mobile;
}
