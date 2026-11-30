// Web push notifications to the athlete's browsers and installed app. VAPID keys identify this server to the
// browsers' push services: from the environment when deployed (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY), else
// generated once and kept in data/vapid.json for local development.
import fs from 'fs';
import path from 'path';
import webpush from 'web-push';
import { DatabaseSchema, NotificationSettings, PushSubscriptionRecord } from './types.js';

const VAPID_FILE = path.resolve(process.cwd(), 'data', 'vapid.json');
const MAX_DEVICES = 10;

export const DEFAULT_SETTINGS: NotificationSettings = { dailyWorkout: true, weeklyReview: true, checkIn: true, hour: 7 };

let keys: { publicKey: string; privateKey: string } | null | undefined;

function vapidKeys() {
  if (keys !== undefined) return keys;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else if (process.env.NODE_ENV === 'production') {
    // A deployment's disk is wiped on restart: keys made here would change and break every subscription
    keys = null;
  } else {
    try {
      keys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf-8'));
    } catch {
      keys = webpush.generateVAPIDKeys();
      fs.mkdirSync(path.dirname(VAPID_FILE), { recursive: true });
      fs.writeFileSync(VAPID_FILE, JSON.stringify(keys));
    }
  }
  if (keys) {
    // Push services contact this address when something is wrong with the notifications sent
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:aegis@localhost', keys.publicKey, keys.privateKey);
  }
  return keys;
}

// Null when notifications aren't set up on this server
export function pushPublicKey(): string | null {
  return vapidKeys()?.publicKey ?? null;
}

export function notificationSettings(db: DatabaseSchema): NotificationSettings {
  return { ...DEFAULT_SETTINGS, ...db.notificationSettings };
}

export function validateSubscription(raw: any): Pick<PushSubscriptionRecord, 'endpoint' | 'keys'> {
  const endpoint = typeof raw?.endpoint === 'string' ? raw.endpoint : '';
  const p256dh = raw?.keys?.p256dh;
  const auth = raw?.keys?.auth;
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || typeof p256dh !== 'string' || typeof auth !== 'string') {
    throw new Error('Not a valid push subscription.');
  }
  return { endpoint, keys: { p256dh: p256dh.slice(0, 200), auth: auth.slice(0, 100) } };
}

export function addSubscription(db: DatabaseSchema, raw: any, device?: string): PushSubscriptionRecord {
  const sub = { ...validateSubscription(raw), createdAt: new Date().toISOString(), device: device?.slice(0, 60) || undefined };
  db.pushSubscriptions = [...(db.pushSubscriptions ?? []).filter(s => s.endpoint !== sub.endpoint), sub].slice(-MAX_DEVICES);
  return sub;
}

export function removeSubscription(db: DatabaseSchema, endpoint: string) {
  db.pushSubscriptions = (db.pushSubscriptions ?? []).filter(s => s.endpoint !== endpoint);
}

export interface PushMessage {
  title: string;
  body: string;
  url: string; // page to open in the app, e.g. "/?workout=w-12"
  tag: string; // a newer notification with the same tag replaces the older one
}

// Sends to every device of the athlete; devices whose subscription has expired are removed
export async function sendPush(db: DatabaseSchema, message: PushMessage): Promise<{ sent: number; removed: number }> {
  if (!vapidKeys()) return { sent: 0, removed: 0 };
  let sent = 0;
  const expired: string[] = [];
  await Promise.all(
    (db.pushSubscriptions ?? []).map(async sub => {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(message), { TTL: 6 * 3600, urgency: 'normal' });
        sent++;
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.statusCode === 410) expired.push(sub.endpoint);
        else console.warn('Push notification failed:', err?.statusCode, err?.body || err?.message);
      }
    })
  );
  for (const endpoint of expired) removeSubscription(db, endpoint);
  return { sent, removed: expired.length };
}
