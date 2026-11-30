import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
// Listens for the browser's install prompt from the first moment
import './lib/device';
import {keepAppUpdated} from './lib/appUpdate';
import {MAX_VISIBLE_MS, hideSplash} from './lib/splash';

createRoot(document.getElementById('root')!).render(<App />);

// The app hides the splash once it is ready; this is the limit if it takes long (a server waking up)
setTimeout(hideSplash, MAX_VISIBLE_MS);

// Reloads an app that was left open when a newer version is deployed
keepAppUpdated();

// The service worker shows push notifications (see public/sw.js)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(err => console.warn('Service worker registration failed:', err));
  });
}
