import { applyInterfaceTheme, storedInterfaceTheme } from './lib/interface-theme';
import { PasskeyDesktopApproval } from './components/PasskeySettings';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { appLanguage } from './lib/app-language';
import { AppLanguageBoundary } from './components/AppLanguageBoundary';
import { AppTooltips } from './components/AppTooltips';
import { NativeScreenSourcePicker } from './components/NativeScreenSourcePicker';
import { BrowserPlatformGate } from './components/BrowserPlatformGate';
import { ChatLayoutPreview } from './components/ChatLayoutPreview';
import { CallPopoutPlaceholder } from './components/CallPopoutPlaceholder';
import { CustomTitleBar } from './components/CustomTitleBar';
import { NotificationOverlay } from './components/NotificationOverlay';
import { installInteractionGuards } from './lib/interaction-guards';
import { installMobileViewport } from './lib/mobile-viewport';
import { usesCustomWindowChrome, usesMacDesktop } from './lib/window-chrome';
import './styles.css';
import './profile-panel.css';
import './gif-library.css';
import './theme-steel.css';
import './chat-theme.css';
import './control-motion.css';
import './interface-themes.css';
import './screen-share-viewport.css';

const themeSurface = new URLSearchParams(location.search);
applyInterfaceTheme(
  ['chat-preview', 'call-placeholder', 'notification-overlay'].some((key) =>
    themeSurface.has(key),
  ) || window.__FREETALK_CALL_PLACEHOLDER__
    ? storedInterfaceTheme()
    : 'default',
);

document.documentElement.lang = appLanguage();
document.documentElement.classList.toggle('mac-desktop-app', usesMacDesktop());
installInteractionGuards();
installMobileViewport();

const standaloneWebApp =
  window.matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;
document.documentElement.classList.toggle('standalone-web-app', standaloneWebApp);

const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
const lowPerformanceDevice =
  window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
  navigator.hardwareConcurrency <= 4 ||
  deviceMemory <= 4;
document.documentElement.classList.toggle('performance-low', lowPerformanceDevice);

const preview =
  import.meta.env.DEV && new URLSearchParams(window.location.search).has('chat-preview');
const callPreview =
  (import.meta.env.DEV &&
    (themeSurface.has('call-preview') || themeSurface.has('call-preview-frame'))) ||
  import.meta.env.VITE_CALL_LAYOUT_PREVIEW === 'true';
const CallLayoutPreview =
  import.meta.env.DEV || import.meta.env.VITE_CALL_LAYOUT_PREVIEW === 'true'
    ? lazy(() => import('./components/CallLayoutPreview'))
    : () => null;
const notificationOverlay = new URLSearchParams(window.location.search).has('notification-overlay');
const callPlaceholder =
  window.__FREETALK_CALL_PLACEHOLDER__ === true ||
  new URLSearchParams(window.location.search).has('call-placeholder');
if (notificationOverlay) document.documentElement.classList.add('notification-overlay-document');
const passkeyChallenge = new URLSearchParams(location.hash.slice(1)).get('passkey');
const customWindowChrome =
  usesCustomWindowChrome() && !(callPreview && themeSurface.has('call-preview-frame'));
const applicationContent = () =>
  passkeyChallenge && /^[A-Za-z0-9_-]{43}$/.test(passkeyChallenge) ? (
    <PasskeyDesktopApproval challenge={passkeyChallenge} />
  ) : notificationOverlay ? (
    <NotificationOverlay />
  ) : callPlaceholder ? (
    <CallPopoutPlaceholder />
  ) : callPreview ? (
    <Suspense fallback={null}>
      <CallLayoutPreview />
    </Suspense>
  ) : preview ? (
    <ChatLayoutPreview />
  ) : (
    <BrowserPlatformGate>
      <App />
    </BrowserPlatformGate>
  );
createRoot(document.getElementById('root')!).render(
  <AppLanguageBoundary>
    {() => (
      <StrictMode>
        <NativeScreenSourcePicker />
        <AppTooltips />
        {customWindowChrome && !notificationOverlay ? (
          <div className="desktop-app-frame">
            <CustomTitleBar />
            <div className="desktop-app-content">{applicationContent()}</div>
          </div>
        ) : (
          applicationContent()
        )}
      </StrictMode>
    )}
  </AppLanguageBoundary>,
);
