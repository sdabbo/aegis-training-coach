import { DatabaseSchema, StravaActivity, AthleteProfile, RunDetail } from './types.js';
import { runMatchingAndSwapEngine } from './engine.js';
import { DETAIL_VERSION, buildRunDetail, isRun } from './runAnalysis.js';
import { needsBestEfforts, toBestEfforts, toShoes } from './records.js';

const STRAVA_AUTH_URL = 'https://www.strava.com/oauth/authorize';
const STRAVA_TOKEN_URL = 'https://www.strava.com/oauth/token';
const STRAVA_API_BASE = 'https://www.strava.com/api/v3';

export const STRAVA_SCOPE = 'read,activity:read_all,activity:write,profile:read_all';

export function getStravaAuthUrl(clientId: string, redirectUri: string, state?: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    approval_prompt: 'auto',
    // profile:read_all: the athlete's shoes and their mileage; activity:write: naming new activities (see autoName.ts)
    scope: STRAVA_SCOPE,
  });
  if (state) {
    params.set('state', state);
  }
  return `${STRAVA_AUTH_URL}?${params.toString()}`;
}


export async function exchangeStravaCode(
  clientId: string,
  clientSecret: string,
  code: string
): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  athlete: any;
}> {
  const res = await fetch(STRAVA_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
    }),
  });

  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`Strava token exchange failed (${res.status}): ${errorBody}`);
  }

  const data = await res.json();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: data.expires_at,
    athlete: data.athlete,
  };
}

export async function getValidAccessToken(
  db: DatabaseSchema,
  clientId?: string,
  clientSecret?: string
): Promise<string> {
  const auth = db.stravaAuth;
  if (!auth.accessToken) {
    throw new Error('Not connected to Strava. Please authenticate first.');
  }

  const nowEpoch = Math.floor(Date.now() / 1000);
  // If token expires in less than 3 minutes and we have refresh token
  if (auth.expiresAt && auth.expiresAt - nowEpoch < 180 && auth.refreshToken) {
    // Same precedence as the OAuth flow: environment first, then per-user overrides
    const cId = clientId || process.env.STRAVA_CLIENT_ID || auth.clientId;
    const cSec = clientSecret || process.env.STRAVA_CLIENT_SECRET || auth.clientSecret;

    if (!cId || !cSec) {
      throw new Error('Client ID and secret required to refresh Strava access token.');
    }

    const res = await fetch(STRAVA_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: cId,
        client_secret: cSec,
        refresh_token: auth.refreshToken,
        grant_type: 'refresh_token',
      }),
    });

    if (!res.ok) {
      throw new Error(`Failed to refresh Strava token: ${res.statusText}`);
    }

    const refreshData = await res.json();
    auth.accessToken = refreshData.access_token;
    auth.refreshToken = refreshData.refresh_token;
    auth.expiresAt = refreshData.expires_at;
  }

  if (!auth.accessToken) {
    throw new Error('Not connected to Strava. Please authenticate first.');
  }

  return auth.accessToken;
}

// Strava's activity (summary or detailed) in the app's shape
export function toStravaActivity(item: any): StravaActivity {
  return {
    id: Number(item.id),
    name: item.name,
    type: item.type,
    sport_type: item.sport_type || item.type,
    distance: item.distance,
    moving_time: item.moving_time,
    elapsed_time: item.elapsed_time,
    total_elevation_gain: item.total_elevation_gain || 0,
    start_date: item.start_date,
    start_date_local: item.start_date_local,
    timezone: item.timezone,
    average_speed: item.average_speed || 0,
    max_speed: item.max_speed || 0,
    average_heartrate: item.average_heartrate,
    max_heartrate: item.max_heartrate,
    average_cadence: item.average_cadence,
    suffer_score: item.suffer_score,
    description: item.description,
    summary_polyline: item.map?.summary_polyline || '',
    workout_type: item.workout_type ?? null,
    gear_id: item.gear_id ?? null,
    // Only the detailed activity has them
    ...(Array.isArray(item.best_efforts) ? { bestEfforts: toBestEfforts(item.best_efforts) } : {}),
  };
}

// One activity by its id, or null when the athlete's token can't see it (deleted, or not theirs)
export async function fetchActivity(db: DatabaseSchema, id: number): Promise<StravaActivity | null> {
  const token = await getValidAccessToken(db);
  const res = await fetch(`${STRAVA_API_BASE}/activities/${id}?include_all_efforts=false`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  noteRateLimit(res);
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Strava activity ${id} (${res.status}): ${await res.text()}`);
  return toStravaActivity(await res.json());
}

// Renames an activity on Strava. 'forbidden' when the connection may not change activities (connected before
// the app asked for activity:write).
export async function renameStravaActivity(db: DatabaseSchema, id: number, name: string): Promise<'ok' | 'forbidden'> {
  const token = await getValidAccessToken(db);
  const res = await fetch(`${STRAVA_API_BASE}/activities/${id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (res.status === 401 || res.status === 403) return 'forbidden';
  if (!res.ok) throw new Error(`Strava API error (${res.status}): ${await res.text()}`);
  return 'ok';
}

// The athlete's shoes, or null when the connection lacks the permission (connected before it was asked for)
export async function fetchShoes(db: DatabaseSchema) {
  const token = await getValidAccessToken(db);
  const res = await fetch(`${STRAVA_API_BASE}/athlete`, { headers: { Authorization: `Bearer ${token}` } });
  noteRateLimit(res);
  if (!res.ok) throw new Error(`Strava athlete (${res.status})`);
  return toShoes(await res.json());
}

// Whether the athlete's Strava access still works (false once they revoked it in Strava's settings)
export async function stravaAccessWorks(db: DatabaseSchema): Promise<boolean> {
  let token: string;
  try {
    token = await getValidAccessToken(db);
  } catch {
    return false;
  }
  const res = await fetch(`${STRAVA_API_BASE}/athlete`, { headers: { Authorization: `Bearer ${token}` } });
  return res.status !== 401;
}

type SyncResult = { totalFetched: number; newAdded: number; message: string };

// Running sync per user database, so a second request joins it instead of returning nothing
const activeSyncs = new WeakMap<DatabaseSchema, { fullSync: boolean; promise: Promise<SyncResult> }>();

export function isSyncRunning(db: DatabaseSchema): boolean {
  return activeSyncs.has(db);
}

// Fetch activities from Strava API with pagination (supporting past years & incremental sync)
// Told about activities an incremental sync added, e.g. to send their check-ins (see checkIns.ts)
type AddedListener = (db: DatabaseSchema, added: StravaActivity[]) => void;
const addedListeners: AddedListener[] = [];

export function onActivitiesAdded(listener: AddedListener) {
  addedListeners.push(listener);
}

export async function syncStravaActivities(
  db: DatabaseSchema,
  options: { fullSync?: boolean } = {}
): Promise<SyncResult> {
  const fullSync = Boolean(options.fullSync);
  const running = activeSyncs.get(db);
  if (running) {
    const result = await running.promise;
    // A running full sync covers any request; an incremental one does not cover a full-history request
    if (running.fullSync || !fullSync) return result;
    return syncStravaActivities(db, options);
  }

  const promise = runSync(db, fullSync);
  activeSyncs.set(db, { fullSync, promise });
  try {
    return await promise;
  } finally {
    activeSyncs.delete(db);
  }
}

async function runSync(db: DatabaseSchema, fullSync: boolean): Promise<SyncResult> {
  const token = await getValidAccessToken(db);

  let newAdded = 0;
  let totalFetched = 0;
  const added: StravaActivity[] = [];

  // Build deduplication map keyed by String(id)
  const activityMap = new Map<string, StravaActivity>();
  for (const a of db.activities) {
    if (a && a.id) {
      activityMap.set(String(a.id), a);
    }
  }

  // Determine 'after' epoch if incremental sync and not full sync
  let afterEpoch: number | undefined;
  if (!fullSync && activityMap.size > 0) {
    const dates = Array.from(activityMap.values()).map(a => new Date(a.start_date).getTime());
    const newestDate = Math.max(...dates);
    afterEpoch = Math.floor(newestDate / 1000) - 86400; // 1 day buffer
  }

  // Page through activities
  let page = 1;
  const perPage = 100;
  const maxPages = fullSync ? 20 : 5;

  while (page <= maxPages) {
    const url = new URL(`${STRAVA_API_BASE}/athlete/activities`);
    url.searchParams.set('page', page.toString());
    url.searchParams.set('per_page', perPage.toString());
    if (afterEpoch) {
      url.searchParams.set('after', afterEpoch.toString());
    }

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Strava API error (${res.status}): ${errText}`);
    }

    const rawActivities: any[] = await res.json();
    if (!Array.isArray(rawActivities) || rawActivities.length === 0) {
      break;
    }

    totalFetched += rawActivities.length;

    for (const item of rawActivities) {
      const idKey = String(item.id);
      const existing = activityMap.get(idKey);
      // Activities imported before routes and tags were stored get them now
      if (existing && existing.summary_polyline === undefined) {
        existing.summary_polyline = item.map?.summary_polyline || '';
      }
      if (existing && existing.workout_type === undefined) {
        existing.workout_type = item.workout_type ?? null;
      }
      if (existing && existing.gear_id === undefined) {
        existing.gear_id = item.gear_id ?? null;
      }
      if (!existing) {
        const activity = toStravaActivity(item);
        activityMap.set(idKey, activity);
        added.push(activity);
        newAdded++;
      }
    }

    // If fewer items returned than perPage, we reached the end of history
    if (rawActivities.length < perPage) {
      break;
    }

    page++;
  }

  // Set deduplicated array sorted by start_date descending
  db.activities = Array.from(activityMap.values()).sort(
    (a, b) => new Date(b.start_date_local).getTime() - new Date(a.start_date_local).getTime()
  );

  // Update athlete's last synced timestamp
  db.athlete.lastSyncedAt = new Date().toISOString();

  // Run matching and recommendation engine
  const { matchedCount, newRecommendationsCount } = runMatchingAndSwapEngine(db);

  // Recordings of new runs, for comparing them with the plan, and best efforts for personal bests; a
  // failure here never fails the sync
  try {
    await fetchMissingDetails(db);
    await fetchMissingBestEfforts(db);
  } catch (err: any) {
    console.warn('Fetching run recordings failed:', err?.message);
  }

  const message = `Synced ${totalFetched} activities from Strava (${newAdded} newly added). Total saved: ${db.activities.length} activities.`;

  db.lastSyncResult = {
    timestamp: new Date().toISOString(),
    activitiesFetched: totalFetched,
    newActivitiesAdded: newAdded,
    message,
  };

  // A full sync brings in history (first connection, backfills), not activities just done
  if (!fullSync && added.length > 0) for (const listener of addedListeners) listener(db, added);

  return { totalFetched, newAdded, message };
}

// ---------- Run recordings ----------

// Strava's request limits apply to the whole app (every user), per 15 minutes and per day. Recordings are
// a nice-to-have, so fetching stops well before the limits and leaves room for syncs.
const rateLimit = { shortUsed: 0, shortLimit: 100, dailyUsed: 0, dailyLimit: 1000, seenAt: 0 };

function noteRateLimit(res: Response) {
  const usage = (res.headers.get('x-readratelimit-usage') ?? res.headers.get('x-ratelimit-usage'))?.split(',').map(Number);
  const limit = (res.headers.get('x-readratelimit-limit') ?? res.headers.get('x-ratelimit-limit'))?.split(',').map(Number);
  if (usage?.length === 2 && limit?.length === 2 && usage.every(Number.isFinite) && limit.every(Number.isFinite)) {
    Object.assign(rateLimit, { shortUsed: usage[0], dailyUsed: usage[1], shortLimit: limit[0], dailyLimit: limit[1], seenAt: Date.now() });
  }
}

function recordingBudgetLeft(): boolean {
  // The 15-minute window has passed since the last reading
  if (Date.now() - rateLimit.seenAt > 15 * 60 * 1000) rateLimit.shortUsed = 0;
  return rateLimit.shortUsed < rateLimit.shortLimit * 0.7 && rateLimit.dailyUsed < rateLimit.dailyLimit * 0.7;
}

export class RecordingUnavailable extends Error {}

// Laps and the recording of one activity (2 requests)
export async function fetchRunDetail(db: DatabaseSchema, activity: StravaActivity): Promise<RunDetail> {
  if (!recordingBudgetLeft()) throw new RecordingUnavailable('Strava’s request limit is nearly used up. Try again in 15 minutes.');
  const token = await getValidAccessToken(db);
  const headers = { Authorization: `Bearer ${token}` };
  const [lapsRes, streamsRes] = await Promise.all([
    fetch(`${STRAVA_API_BASE}/activities/${activity.id}/laps`, { headers }),
    fetch(`${STRAVA_API_BASE}/activities/${activity.id}/streams?keys=time,distance,heartrate,velocity_smooth,moving,altitude&key_by_type=true`, { headers }),
  ]);
  noteRateLimit(lapsRes);
  noteRateLimit(streamsRes);
  // Manual entries have no recording
  if (streamsRes.status === 404) return buildRunDetail([], {});
  if (streamsRes.status === 429 || lapsRes.status === 429) throw new RecordingUnavailable('Strava’s request limit is reached. Try again in 15 minutes.');
  if (!streamsRes.ok) throw new Error(`Strava streams (${streamsRes.status})`);
  const streams = await streamsRes.json();
  const laps = lapsRes.ok ? await lapsRes.json() : [];
  return buildRunDetail(laps, streams);
}

export const needsDetail = (a: StravaActivity) => isRun(a) && (!a.detail || a.detail.version < DETAIL_VERSION);

// Fetches recordings for recent runs that don't have one yet: runs counted toward the plan first
export async function fetchMissingDetails(
  db: DatabaseSchema,
  { max = 6, sinceDays = 21, activities }: { max?: number; sinceDays?: number; activities?: StravaActivity[] } = {}
): Promise<number> {
  if (!db.stravaAuth.accessToken) return 0;
  const since = new Date(Date.now() - sinceDays * 86400000).toISOString().slice(0, 10);
  const wanted = (activities ?? db.activities.filter(a => a.start_date_local.slice(0, 10) >= since))
    .filter(needsDetail)
    .sort((a, b) => Number(Boolean(b.matchedWorkoutId)) - Number(Boolean(a.matchedWorkoutId)) || b.start_date_local.localeCompare(a.start_date_local))
    .slice(0, max);
  let fetched = 0;
  for (const activity of wanted) {
    try {
      activity.detail = await fetchRunDetail(db, activity);
      fetched++;
    } catch (err) {
      if (err instanceof RecordingUnavailable) break;
      console.warn(`Recording of activity ${activity.id} could not be fetched:`, (err as Error).message);
    }
  }
  return fetched;
}

// Best efforts come one run at a time, so a long history fills in over several syncs. Races and the fastest
// runs go first: they hold the personal bests.
export async function fetchMissingBestEfforts(db: DatabaseSchema, { max = 40 } = {}): Promise<number> {
  if (!db.stravaAuth.accessToken) return 0;
  const wanted = db.activities
    .filter(needsBestEfforts)
    .sort((a, b) => Number(b.workout_type === 1) - Number(a.workout_type === 1) || b.average_speed - a.average_speed)
    .slice(0, max);
  let fetched = 0;
  for (const activity of wanted) {
    if (!recordingBudgetLeft()) break;
    try {
      const detailed = await fetchActivity(db, activity.id);
      activity.bestEfforts = detailed?.bestEfforts ?? [];
      if (detailed) activity.gear_id = detailed.gear_id;
      fetched++;
    } catch (err) {
      console.warn(`Best efforts of activity ${activity.id} could not be fetched:`, (err as Error).message);
      break;
    }
  }
  return fetched;
}

// Generate realistic multi-year Strava dataset for instant testing
export function seedDemoStravaData(db: DatabaseSchema): { totalAdded: number; message: string } {
  const today = new Date();
  const existingIds = new Set(db.activities.map(a => a.id));
  let count = 0;

  // Generate activities spanning past 18 months
  const monthsBack = 18;
  const activitiesToCreate = [];

  for (let m = 0; m < monthsBack; m++) {
    // 12 to 18 runs per month
    const runsThisMonth = 14 + Math.floor(Math.random() * 5);
    for (let r = 0; r < runsThisMonth; r++) {
      const dayOffset = (m * 30) + Math.floor((r / runsThisMonth) * 28);
      const actDate = new Date(today);
      actDate.setDate(today.getDate() - dayOffset);
      actDate.setHours(7 + Math.floor(Math.random() * 3), Math.floor(Math.random() * 59));

      const isLongRun = r % 4 === 0;
      const isInterval = r % 4 === 1;
      const isTempo = r % 4 === 2;

      let distMeters = 8000;
      let durationSec = 2700;
      let avgHr = 138;
      let title = 'Aerobic Morning Run';

      if (isLongRun) {
        distMeters = Math.round((18 + Math.random() * 12) * 1000);
        durationSec = Math.round(distMeters / 3.3); // ~5:03 min/km
        avgHr = 144 + Math.floor(Math.random() * 6);
        title = distMeters > 25000 ? 'Sunday Marathon Prep Long Run' : 'Weekend Steady Long Run';
      } else if (isInterval) {
        distMeters = Math.round((9 + Math.random() * 4) * 1000);
        durationSec = Math.round(distMeters / 3.7); // ~4:30 min/km
        avgHr = 162 + Math.floor(Math.random() * 10);
        title = 'Threshold Intervals & Reps';
      } else if (isTempo) {
        distMeters = Math.round((11 + Math.random() * 4) * 1000);
        durationSec = Math.round(distMeters / 3.45); // ~4:50 min/km
        avgHr = 154 + Math.floor(Math.random() * 8);
        title = 'Tempo Run at Half Marathon / MP';
      } else {
        distMeters = Math.round((6 + Math.random() * 3) * 1000);
        durationSec = Math.round(distMeters / 2.9); // ~5:45 min/km
        avgHr = 128 + Math.floor(Math.random() * 6);
        title = 'Easy Recovery Shakeout';
      }

      const id = 10000000 + dayOffset * 10 + r;
      if (!existingIds.has(id)) {
        activitiesToCreate.push({
          id,
          name: title,
          type: 'Run',
          sport_type: 'Run',
          distance: distMeters,
          moving_time: durationSec,
          elapsed_time: durationSec + Math.round(Math.random() * 300),
          total_elevation_gain: Math.round(30 + Math.random() * 95),
          start_date: actDate.toISOString(),
          start_date_local: actDate.toISOString().replace('Z', ''),
          average_speed: Number((distMeters / durationSec).toFixed(2)),
          max_speed: Number(((distMeters / durationSec) * 1.3).toFixed(2)),
          average_heartrate: avgHr,
          max_heartrate: avgHr + 22,
          average_cadence: 86 + Math.floor(Math.random() * 3), // Strava reports running cadence per leg
          suffer_score: Math.round((distMeters / 250) * (avgHr / 130)),
          description: 'Simulated high-fidelity Strava GPS activity data.',
        });
        existingIds.add(id);
        count++;
      }
    }
  }

  // Add a specific mismatch activity on a recent day to demonstrate the swap recommendation immediately!
  // E.g. 2 days ago, scheduled was a 7km recovery run, but athlete ran a 24.5 km Long Run!
  const swapDemoDate = new Date(today);
  swapDemoDate.setDate(today.getDate() - 2);
  swapDemoDate.setHours(8, 15, 0);

  const swapDemoId = 9999999; // 99999999 is stripped as legacy mock data in db.ts
  if (!existingIds.has(swapDemoId)) {
    activitiesToCreate.unshift({
      id: swapDemoId,
      name: 'Unplanned Big Weekend Long Run',
      type: 'Run',
      sport_type: 'Run',
      distance: 24200,
      moving_time: 7350,
      elapsed_time: 7600,
      total_elevation_gain: 110,
      start_date: swapDemoDate.toISOString(),
      start_date_local: swapDemoDate.toISOString().replace('Z', ''),
      average_speed: Number((24200 / 7350).toFixed(2)),
      max_speed: 4.5,
      average_heartrate: 146,
      max_heartrate: 168,
      average_cadence: 88,
      suffer_score: 95,
      description: 'Swapped schedule on a whim: ran long instead of recovery!',
    });
    count++;
  }

  db.activities.push(...activitiesToCreate);
  db.athlete.lastSyncedAt = new Date().toISOString();

  // Re-run matching and swap engine
  const { matchedCount, newRecommendationsCount } = runMatchingAndSwapEngine(db);

  return {
    totalAdded: count,
    message: `Generated ${count} realistic Strava endurance activities spanning past 18 months. Matched ${matchedCount} workouts with ${newRecommendationsCount} workout day swap recommendations.`,
  };
}
