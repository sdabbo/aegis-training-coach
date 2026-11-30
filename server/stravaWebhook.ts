// Strava's webhook: within seconds of an athlete uploading, changing or deleting an activity, or revoking the
// app's access, Strava posts an event here. One subscription covers every athlete of the Strava app
// (STRAVA_CLIENT_ID); the server sets it up at startup when it has a public address (APP_URL).
// Events carry only ids and aren't signed, so each is checked against the subscription and acted on with
// data fetched from Strava with the athlete's own token: a forged event can at most cause a refetch.
// A new run or day in the mountains gets a check-in notification: a new personal best, how it went against the
// plan, the summits reached (with a request for a selfie from each), how it felt.
import crypto from 'crypto';
import { DatabaseSchema, StravaActivity } from './types.js';
import { getUserDatabase, listUserIds, saveUserDatabase } from './db.js';
import { fetchActivity, fetchMissingDetails, isSyncRunning, stravaAccessWorks, syncStravaActivities } from './strava.js';
import { runMatchingAndSwapEngine } from './engine.js';
import { isRun } from './runAnalysis.js';
import { sendCheckIn } from './checkIns.js';
import { nameNewActivity } from './autoName.js';
import { garminForNewActivity } from './garmin.js';

const PUSH_SUBSCRIPTIONS_URL = 'https://www.strava.com/api/v3/push_subscriptions';
export const WEBHOOK_PATH = '/strava/webhook';


export interface WebhookEvent {
  object_type: 'activity' | 'athlete';
  object_id: number;
  aspect_type: 'create' | 'update' | 'delete';
  owner_id: number;
  subscription_id: number;
  event_time: number;
  updates?: Record<string, string>;
}

// The token Strava echoes while the subscription is created. Derived from the client secret, so it needs no
// configuration of its own and nobody without the secret can create a subscription that passes the check.
export function webhookVerifyToken(): string | null {
  const secret = process.env.STRAVA_CLIENT_SECRET;
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update('aegis-strava-webhook').digest('hex').slice(0, 32);
}

// Strava's check of the callback while the subscription is being created: echo its challenge
export function answerValidation(query: Record<string, unknown>): string | null {
  const token = webhookVerifyToken();
  const challenge = query['hub.challenge'];
  if (query['hub.mode'] !== 'subscribe' || !token || query['hub.verify_token'] !== token || typeof challenge !== 'string') return null;
  return challenge;
}

// ---------- Subscription ----------

let subscription: Promise<number | null> = Promise.resolve(null);

// Whether Strava sends this server its events, for the app's settings
export type WebhookState = 'active' | 'off' | 'elsewhere' | 'failed';
let state: WebhookState = 'off';
export const webhookState = () => state;

// Makes sure the Strava app sends its events to this server. A subscription to another address (another
// deployment of the same Strava app) is left alone: Strava allows one per app.
export function ensureWebhookSubscription(appUrl: string): Promise<number | null> {
  subscription = (async () => {
    const clientId = process.env.STRAVA_CLIENT_ID;
    const clientSecret = process.env.STRAVA_CLIENT_SECRET;
    const verifyToken = webhookVerifyToken();
    if (!clientId || !clientSecret || !verifyToken) {
      state = 'off';
      return null;
    }
    const callbackUrl = new URL(WEBHOOK_PATH, appUrl).href;
    const credentials = { client_id: clientId, client_secret: clientSecret };

    const res = await fetch(`${PUSH_SUBSCRIPTIONS_URL}?${new URLSearchParams(credentials)}`);
    if (!res.ok) throw new Error(`listing subscriptions failed (${res.status}): ${await res.text()}`);
    const existing: { id: number; callback_url: string }[] = await res.json();
    const ours = existing.find(s => s.callback_url === callbackUrl);
    if (ours) {
      state = 'active';
      return ours.id;
    }
    if (existing.length > 0) {
      console.warn(`Strava webhook not set up: the Strava app already sends its events to ${existing[0].callback_url}.`);
      state = 'elsewhere';
      return null;
    }

    // Strava calls the callback (answerValidation) before this request returns
    const created = await fetch(PUSH_SUBSCRIPTIONS_URL, {
      method: 'POST',
      body: new URLSearchParams({ ...credentials, callback_url: callbackUrl, verify_token: verifyToken }),
    });
    if (!created.ok) throw new Error(`creating the subscription failed (${created.status}): ${await created.text()}`);
    const { id } = await created.json();
    console.log(`Strava webhook set up: events go to ${callbackUrl} (subscription ${id}).`);
    state = 'active';
    return Number(id);
  })().catch(err => {
    console.error('Strava webhook:', err.message);
    state = 'failed';
    return null;
  });
  return subscription;
}

// ---------- Events ----------

export function parseEvent(body: any): WebhookEvent | null {
  if (!body || typeof body !== 'object') return null;
  const { object_type, aspect_type } = body;
  const ids = [body.object_id, body.owner_id, body.subscription_id].map(Number);
  if (!['activity', 'athlete'].includes(object_type) || !['create', 'update', 'delete'].includes(aspect_type)) return null;
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) return null;
  const updates = body.updates && typeof body.updates === 'object' ? body.updates : undefined;
  return {
    object_type,
    aspect_type,
    object_id: ids[0],
    owner_id: ids[1],
    subscription_id: ids[2],
    event_time: Number(body.event_time) || 0,
    updates,
  };
}

// The app's user for a Strava athlete
const userByAthlete = new Map<number, string>();

async function findUser(athleteId: number): Promise<{ userId: string; db: DatabaseSchema } | null> {
  const owns = (db: DatabaseSchema) => db.stravaAuth.isConnected && Number(db.athlete.stravaAthleteId) === athleteId;
  const cached = userByAthlete.get(athleteId);
  if (cached) {
    const db = await getUserDatabase(cached);
    if (owns(db)) return { userId: cached, db };
    userByAthlete.delete(athleteId);
  }
  for (const userId of await listUserIds()) {
    const db = await getUserDatabase(userId);
    if (owns(db)) {
      userByAthlete.set(athleteId, userId);
      return { userId, db };
    }
  }
  return null;
}

// Events for one athlete are handled one after the other
const queues = new Map<number, Promise<void>>();

// Called after Strava got its answer, which it wants within 2 seconds
export function handleEvent(event: WebhookEvent) {
  const previous = queues.get(event.owner_id) ?? Promise.resolve();
  const next = previous
    .then(() => processEvent(event))
    .catch(err => console.error(`Strava webhook event ${event.aspect_type} ${event.object_type} ${event.object_id}:`, err?.message));
  queues.set(event.owner_id, next);
  next.finally(() => {
    if (queues.get(event.owner_id) === next) queues.delete(event.owner_id);
  });
}

export async function processEvent(event: WebhookEvent, now = new Date()) {
  const subscriptionId = await subscription;
  if (subscriptionId !== null && event.subscription_id !== subscriptionId) return;
  const found = await findUser(event.owner_id);
  if (!found) return;
  const { userId, db } = found;
  db.lastStravaEventAt = now.toISOString();

  if (event.object_type === 'athlete') {
    // Revoked in Strava's settings. Checked with Strava first, so a forged event can't disconnect anyone.
    if (event.updates?.authorized === 'false' && !(await stravaAccessWorks(db))) {
      db.stravaAuth.isConnected = false;
      db.stravaAuth.accessToken = undefined;
      db.stravaAuth.refreshToken = undefined;
      db.stravaAuth.expiresAt = undefined;
      userByAthlete.delete(event.owner_id);
      await saveUserDatabase(userId, db);
    }
    return;
  }

  // A running sync replaces the activity list when it finishes; let it finish first
  if (isSyncRunning(db)) await syncStravaActivities(db).catch(() => undefined);

  if (event.aspect_type === 'delete') {
    if (removeActivity(db, event.object_id)) {
      runMatchingAndSwapEngine(db);
      await saveUserDatabase(userId, db);
    }
    return;
  }

  const fetched = await fetchActivity(db, event.object_id);
  if (!fetched) return;
  const { activity } = upsertActivity(db, fetched);
  // What the watch recorded, first: a run counts toward the session the watch ran (see garmin.ts)
  if (event.aspect_type === 'create' && db.garmin) {
    await garminForNewActivity(db, activity, now).catch(err => console.warn(`Garmin data for activity ${activity.id} failed:`, err?.message));
  }
  runMatchingAndSwapEngine(db);
  if (isRun(activity)) await fetchMissingDetails(db, { activities: [activity] });
  if (event.aspect_type === 'create') {
    // Only new uploads get a name, never activities already on Strava (see autoName.ts)
    await nameNewActivity(db, activity, now);
    // Once per activity (see checkIns.ts), also when a sync added it before this event arrived
    await sendCheckIn(db, activity, now);
  }
  await saveUserDatabase(userId, db);
}

// Adds a new activity or refreshes a known one, keeping what the app added to it
export function upsertActivity(db: DatabaseSchema, fetched: StravaActivity): { activity: StravaActivity; isNew: boolean } {
  const existing = db.activities.find(a => a.id === fetched.id);
  if (!existing) {
    db.activities = [fetched, ...db.activities].sort((a, b) => b.start_date_local.localeCompare(a.start_date_local));
    return { activity: fetched, isNew: true };
  }
  const { feedback, detail, matchedWorkoutId, matchLocked, checkInSentAt, autoNamedAt, nameBefore } = existing;
  // A changed sport type can make the stored recording the wrong kind
  const sameSport = (existing.sport_type || existing.type) === (fetched.sport_type || fetched.type);
  Object.assign(existing, fetched, { feedback, matchedWorkoutId, matchLocked, checkInSentAt, autoNamedAt, nameBefore, detail: sameSport ? detail : undefined });
  return { activity: existing, isNew: false };
}

// Removes a deleted activity and frees the workouts and suggestions that counted it
export function removeActivity(db: DatabaseSchema, id: number): boolean {
  if (!db.activities.some(a => a.id === id)) return false;
  db.activities = db.activities.filter(a => a.id !== id);
  for (const workout of db.trainingPlan?.weeks.flatMap(w => w.workouts) ?? []) {
    const linked = workout.matchedActivityIds ?? (workout.matchedActivityId != null ? [workout.matchedActivityId] : []);
    if (!linked.includes(id)) continue;
    // The other activities it counted are matched again from scratch
    for (const other of db.activities) {
      if (other.matchedWorkoutId !== workout.id) continue;
      other.matchedWorkoutId = undefined;
      other.matchLocked = undefined;
    }
    workout.status = 'planned';
    workout.matchedActivityId = undefined;
    workout.matchedActivityIds = undefined;
    workout.compliance = undefined;
  }
  for (const swap of db.swapRecommendations) {
    if (swap.completedActivityId === id && swap.status === 'pending') swap.status = 'dismissed';
  }
  return true;
}
