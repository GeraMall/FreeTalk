import type { ReactNode } from 'react';
import { useAppLanguage } from '../lib/app-language';

// Re-render every application surface with the selected catalog, without a key
// change or remount that would discard drafts, dialogs or an active call.
export function AppLanguageBoundary({ children }: { children: () => ReactNode }) {
  useAppLanguage();
  return children();
}
