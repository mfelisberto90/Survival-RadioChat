import { registerSW } from 'virtual:pwa-register';
import './styles/tactical.css';
import { AppShell, type AppLoopbackBridge } from './ui/app-shell.js';
import { requestPersistentStorage, watchOfflineState } from './pwa/offline-status.js';

declare global {
  interface Window {
    __radioLoopback?: AppLoopbackBridge;
  }
}

const rootEl = document.getElementById('app');
if (!rootEl) {
  throw new Error('Missing #app root container');
}

const masterPublicKeyHex = import.meta.env.VITE_MASTER_PUBLIC_KEY ?? '';
const app = new AppShell(rootEl, masterPublicKeyHex);
window.__radioLoopback = app.createLoopbackBridge();

let updateServiceWorker: ((reloadPage?: boolean) => Promise<void>) | undefined;

if ('serviceWorker' in navigator) {
  updateServiceWorker = registerSW({
    immediate: true,
    onNeedReload() {
      // Never auto-reload mid-session because cryptographic keys live in volatile RAM only.
      app.notifyUpdateAvailable(() => {
        if (updateServiceWorker) {
          void updateServiceWorker(true);
        }
      });
    },
    onRegisterError() {
      app.setOfflineState('unsupported');
    },
  });
  watchOfflineState(navigator.serviceWorker, (state) => {
    app.setOfflineState(state);
    if (state === 'saved') {
      // Keeps the saved copy from being evicted on phones that never install the app.
      void requestPersistentStorage(navigator.storage);
    }
  });
} else {
  app.setOfflineState('unsupported');
}
