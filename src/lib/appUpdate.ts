// Keeps an open app on the deployed version. An installed app can stay open in the background for days;
// when it comes back to the foreground and a newer version was deployed, it reloads.

declare const __APP_BUILD__: string;

// While the app stays in front, it checks now and then and reloads the next time it goes to the background
const CHECK_EVERY_MS = 30 * 60 * 1000;
// A failed reload must not turn into a loop
const RELOAD_GUARD_KEY = 'aegis:update-reload';
const RELOAD_GUARD_MS = 60 * 1000;

let updateWaiting = false;

async function newerVersionDeployed(): Promise<boolean> {
  try {
    const res = await fetch('/version.json', { cache: 'no-store' });
    if (!res.ok) return false;
    const { build } = await res.json();
    return typeof build === 'string' && build !== __APP_BUILD__;
  } catch {
    return false; // Offline or the server is restarting: try again next time
  }
}

// Text the athlete is typing (a coach message, a goal) is not thrown away
function isTyping(): boolean {
  const el = document.activeElement;
  return (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.value.trim() !== '';
}

function reload(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0);
    if (Date.now() - last < RELOAD_GUARD_MS) return false;
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
  } catch {
    // Without storage there is no guard; reloading is still better than a broken app
  }
  window.location.reload();
  return true;
}

async function check() {
  if (updateWaiting || !(await newerVersionDeployed())) return;
  updateWaiting = true;
  if (document.visibilityState === 'visible' && !isTyping()) reload();
}

export function keepAppUpdated() {
  if (!import.meta.env.PROD) return;

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (updateWaiting) reload();
    } else {
      check();
    }
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') check();
  }, CHECK_EVERY_MS);

  // After a deploy, the old version's code-split views (Coach, Map, …) are gone from the server
  window.addEventListener('vite:preloadError', event => {
    if (reload()) event.preventDefault();
  });
}
