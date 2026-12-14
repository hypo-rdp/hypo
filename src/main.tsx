import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { isTauriEnv } from './bridge/tauri';
import App from './App';
import './index.css';

// Register lightweight PWA service worker on HTTPS web builds so iOS & Android
// browsers can install HYPO directly to the Home Screen as a fullscreen app.
if (
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  !isTauriEnv() &&
  (window.location.protocol === 'https:' || window.location.hostname === 'localhost')
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
