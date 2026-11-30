// Installing the app and push notifications in this browser.

// ---------- Install ----------

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

// Chrome, Edge and Android offer their install prompt once; it is kept until the athlete asks to install
let installPrompt: InstallPromptEvent | null = null;
const installListeners = new Set<() => void>();
const notifyInstall = () => installListeners.forEach(listener => listener());

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event as InstallPromptEvent;
  notifyInstall();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  notifyInstall();
});

export const canPromptInstall = () => installPrompt !== null;

export function onInstallChange(listener: () => void): () => void {
  installListeners.add(listener);
  return () => installListeners.delete(listener);
}

export async function promptInstall(): Promise<boolean> {
  if (!installPrompt) return false;
  await installPrompt.prompt();
  const { outcome } = await installPrompt.userChoice;
  installPrompt = null;
  notifyInstall();
  return outcome === 'accepted';
}

// Opened from the home screen or as an installed app
export const isInstalled = () =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

// iPads report themselves as Macs, but Macs have no touch screen
export const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// ---------- Push notifications ----------

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function registration(): Promise<ServiceWorkerRegistration> {
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The service worker did not start.')), 10000));
  return Promise.race([navigator.serviceWorker.ready, timeout]);
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  return (await registration()).pushManager.getSubscription();
}

function keyBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const base64 = (base64Url + '='.repeat((4 - (base64Url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export type PushStep = 'permission' | 'service worker' | 'subscribe';

// A failed step of turning on notifications, with what the browser said
export class PushSetupError extends Error {
  constructor(readonly step: PushStep, message: string, readonly detail: string) {
    super(message);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms))]);
}

const describe = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

// Asks for permission, then subscribes this browser with the server's key
export async function subscribeToPush(publicKey: string): Promise<PushSubscription> {
  let permission: NotificationPermission;
  try {
    permission = await Notification.requestPermission();
  } catch (err) {
    throw new PushSetupError('permission', 'The browser did not ask for permission.', describe(err));
  }
  if (permission !== 'granted') {
    throw new PushSetupError(
      'permission',
      permission === 'denied' ? 'Notifications are blocked for this site. Allow them in your browser settings.' : 'Notifications were not allowed.',
      `permission ${permission}`
    );
  }

  let reg: ServiceWorkerRegistration;
  try {
    reg = await registration();
  } catch (err) {
    throw new PushSetupError('service worker', 'The app’s background worker is not running. Reload the app and try again.', describe(err));
  }

  try {
    // A subscription made with an older server key can't receive anything
    const existing = await reg.pushManager.getSubscription();
    if (existing) await existing.unsubscribe();
    return await withTimeout(
      reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }),
      20000,
      'Push subscription'
    );
  } catch (err) {
    throw new PushSetupError('subscribe', 'The browser could not register this device for notifications.', describe(err));
  }
}

// "iPhone", "Chrome on Mac", … so devices can be told apart in Settings
export function deviceName(): string {
  const ua = navigator.userAgent;
  const device = /iphone/i.test(ua) ? 'iPhone' : isIos() ? 'iPad' : /android/i.test(ua) ? 'Android' : /mac/i.test(ua) ? 'Mac' : /windows/i.test(ua) ? 'Windows' : 'Linux';
  if (device === 'iPhone' || device === 'iPad') return device;
  const browser = /edg\//i.test(ua) ? 'Edge' : /firefox/i.test(ua) ? 'Firefox' : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : 'Browser';
  return `${browser} on ${device}`;
}
