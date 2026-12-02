import { t } from '../lib/app-language';
import { History, House, MessageCircle, ScanQrCode, Users } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useState } from 'react';
import type { AccountPage } from './AccountSidebar';
import { useMobileQrShortcut } from '../lib/mobile-navigation-preference';
import { QrScanDialog } from './QrLoginDialog';

const ITEMS = [
  { page: 'home' as const, label: 'Главная', icon: House },
  { page: 'chats' as const, label: 'Чаты', icon: MessageCircle },
  { page: 'friends' as const, label: 'Друзья', icon: Users },
  { page: 'history' as const, label: 'История', icon: History },
];

export function MobileNavigation({
  activePage,
  onNavigate,
}: {
  activePage: AccountPage;
  storeUnlocked?: boolean;
  onNavigate(page: AccountPage): void;
}) {
  const showQr = useMobileQrShortcut();
  const [scanQr, setScanQr] = useState(false);
  const tab = ({ page, label, icon: Icon }: (typeof ITEMS)[number]) => (
    <button
      type="button"
      className={activePage === page ? 'active' : ''}
      aria-current={activePage === page ? 'page' : undefined}
      key={page}
      onClick={() => onNavigate(page)}
    >
      <Icon aria-hidden="true" />
      <span>{t(label)}</span>
    </button>
  );
  const navigation = (
    <>
      <nav
        className={`mobile-bottom-navigation${showQr ? '' : ' qr-shortcut-hidden'}`}
        aria-label={t('Основная навигация')}
      >
        {ITEMS.slice(0, 2).map(tab)}
        {showQr && (
          <button
            type="button"
            className="mobile-qr-shortcut"
            aria-label={t('Сканировать QR для входа')}
            onClick={() => setScanQr(true)}
          >
            <span className="mobile-qr-shortcut-mark">
              <ScanQrCode aria-hidden="true" />
            </span>
          </button>
        )}
        {ITEMS.slice(2).map(tab)}
      </nav>
      {scanQr && <QrScanDialog onClose={() => setScanQr(false)} />}
    </>
  );

  // WebKit can retain Safari's toolbar-reduced containing block after the site
  // is launched from the iOS home screen. Portaling the fixed navigation out of
  // the application grid makes its bottom edge relative to the real window.
  return createPortal(navigation, document.body);
}
