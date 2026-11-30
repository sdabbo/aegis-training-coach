// The athlete's own Garmin Connect data, through Garmin's Personal API. The athlete creates a personal API key in
// Garmin Connect and pastes it in Settings; the key is exchanged for a bearer token that lasts about a day. The
// API is read-only and sends nothing by itself, so the app asks: when the app is opened, each morning, and when
// Strava reports a new upload.
//
// Strava stays the source of activities. A Garmin activity is never added to the app: it is matched to the
// Strava activity that started within a few minutes of it, and adds what Strava doesn't have, above all the
// workout the watch ran, so a run counts toward that planned session whatever day it was run. Activities on
// Strava from other devices simply have no Garmin data.
//
// Recovery comes only from Garmin: sleep, overnight HRV against the athlete's own baseline, resting heart rate
// and Body Battery, for the coach and the morning readiness note.
//
// Endpoints as in Garmin's Python client (github.com/garmin/connect-personal-api-python); the answers are read
// leniently, since Garmin nests the same values differently from endpoint to endpoint.
import { DatabaseSchema, GarminActivityData, GarminActivityRef, GarminLink, PlannedWorkout, RecoveryDay, StravaActivity } from './types.js';
import { linkActivity } from './actions.js';

const BASE_URL = (process.env.GARMIN_PERSONAL_API_BASE_URL || 'https://personal.connectapi.garmin.com').replace(/\/$/, '');
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
// A token is replaced an hour before it runs out
const TOKEN_MARGIN_MS = 3600_000;
const DEFAULT_TIMEZONE = process.env.TZ || 'Europe/Berlin';
// Garmin and Strava start times of the same activity differ by seconds; other activities are hours apart
const SAME_START_MS = 3 * 60_000;
const KEEP_DAYS = 60;
// Nights of sleep read back, for the sleep page
const SLEEP_DAYS = 30;
// Workouts looked up per sync, one request each
const WORKOUT_LOOKUPS = 10;
// A slow Garmin must not hold up a new Strava upload's check-in
const REQUEST_TIMEOUT_MS = 20_000;

export class GarminKeyRejected extends Error {}

// ---------- Requests ----------

// The exp claim of the token, in ms
function tokenExpiry(token: string): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

async function bearerToken(link: GarminLink, now = Date.now()): Promise<string> {
  if (link.token && (link.tokenExpiresAt ?? 0) - now > TOKEN_MARGIN_MS) return link.token;
  const res = await fetch(`${BASE_URL}${TOKEN_PATH}`, {
    method: 'POST',
    headers: { Accept: '*/*', Authorization: `ApiKey ${link.apiKey}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    link.keyRejected = true;
    link.token = undefined;
    throw new GarminKeyRejected('Garmin did not accept the personal API key.');
  }
  if (!res.ok) throw new Error(`Garmin token (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const token = (await res.text()).trim();
  link.token = token;
  link.tokenExpiresAt = tokenExpiry(token) ?? now + 23 * 3600_000;
  link.keyRejected = false;
  return token;
}

async function garminGet(link: GarminLink, path: string, params: Record<string, string | number> = {}): Promise<unknown> {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await bearerToken(link);
    res = await fetch(url, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    // A token Garmin dropped early: get a new one once
    if (res.status !== 401) break;
    link.token = undefined;
  }
  if (!res!.ok) throw new Error(`Garmin ${path} (${res!.status}): ${(await res!.text()).slice(0, 200)}`);
  const text = await res!.text();
  return text ? JSON.parse(text) : null;
}

// The structure of an answer with its first values, short enough to keep: for seeing what Garmin sent
export function shapeOf(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return value.length === 0 ? [] : [`${value.length} ×`, shapeOf(value[0], depth + 1)];
  if (value && typeof value === 'object') {
    if (depth >= 4) return '{…}';
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([k, v]) => [k, shapeOf(v, depth + 1)]));
  }
  return typeof value === 'string' && value.length > 40 ? `${value.slice(0, 40)}…` : value;
}

// Asks one endpoint; a failure is noted and leaves the rest of the sync going, except a refused key
async function tryGet(link: GarminLink, name: string, path: string, params?: Record<string, string | number>): Promise<unknown> {
  try {
    const json = await garminGet(link, path, params);
    (link.samples ??= {})[name] = JSON.stringify(shapeOf(json)).slice(0, 3000);
    return json;
  } catch (err) {
    if (err instanceof GarminKeyRejected) throw err;
    (link.samples ??= {})[name] = `error: ${(err as Error).message.slice(0, 300)}`;
    console.warn(`Garmin ${name} failed:`, (err as Error).message);
    return undefined;
  }
}

// ---------- Reading answers ----------

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

// The first value under one of the keys, searched breadth-first: Garmin nests the same value at different depths
export function findValue(value: unknown, keys: string[], maxDepth = 4): unknown {
  let level: unknown[] = [value];
  for (let depth = 0; depth <= maxDepth && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      if (Array.isArray(node)) {
        next.push(...node.slice(0, 50));
        continue;
      }
      if (!node || typeof node !== 'object') continue;
      const record = node as Record<string, unknown>;
      for (const key of keys) {
        if (record[key] !== undefined && record[key] !== null) return record[key];
      }
      next.push(...Object.values(record));
    }
    level = next;
  }
  return undefined;
}

const findNumber = (value: unknown, keys: string[]) => num(findValue(value, keys));

// A list of records in an answer: the answer itself, or the first array inside it
function listOf(value: unknown, keys: string[] = []): Record<string, any>[] {
  if (Array.isArray(value)) return value.filter(x => x && typeof x === 'object');
  if (!value || typeof value !== 'object') return [];
  for (const key of keys) {
    const inner = (value as Record<string, unknown>)[key];
    if (Array.isArray(inner)) return inner.filter(x => x && typeof x === 'object');
  }
  const firstArray = Object.values(value).find(Array.isArray) as unknown[] | undefined;
  return firstArray ? firstArray.filter(x => x && typeof x === 'object') as Record<string, any>[] : [];
}

// "2026-10-21 16:30:12" (UTC) → ISO
function gmtToIso(value: unknown): string | undefined {
  const text = str(value);
  if (!text) return undefined;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

export function parseActivity(raw: Record<string, any>): GarminActivityRef | null {
  const id = num(raw.activityId);
  const start = gmtToIso(raw.startTimeGMT) ?? gmtToIso(raw.beginTimestamp ? new Date(raw.beginTimestamp).toISOString() : undefined);
  if (!id || !start) return null;
  const data: GarminActivityData = {
    activityId: id,
    workoutName: str(raw.workoutName),
    aerobicEffect: num(raw.aerobicTrainingEffect),
    anaerobicEffect: num(raw.anaerobicTrainingEffect),
    effectLabel: str(raw.trainingEffectLabel),
    trainingLoad: num(raw.activityTrainingLoad),
    vo2Max: num(raw.vO2MaxValue),
    avgPower: num(raw.avgPower),
    normPower: num(raw.normPower),
    cadence: num(raw.averageRunningCadenceInStepsPerMinute),
    strideCm: num(raw.avgStrideLength),
    groundContactMs: num(raw.avgGroundContactTime),
    verticalOscillationCm: num(raw.avgVerticalOscillation),
    verticalRatio: num(raw.avgVerticalRatio),
    bodyBatteryChange: num(raw.differenceBodyBattery),
  };
  for (const key of Object.keys(data) as (keyof GarminActivityData)[]) if (data[key] === undefined) delete data[key];
  return { id, start, sport: str(raw.activityType?.typeKey), distance: num(raw.distance), data };
}

const clockTime = (localMs: number | undefined) => (localMs ? new Date(localMs).toISOString().slice(11, 16) : undefined);

// Daily summaries, HRV and sleep merged into one record per day
export function mergeRecovery(days: RecoveryDay[], answers: { summaries?: unknown; hrv?: unknown; sleep?: { date: string; json: unknown }[] }): RecoveryDay[] {
  const byDate = new Map(days.map(d => [d.date, { ...d }]));
  const day = (date: string) => {
    if (!byDate.has(date)) byDate.set(date, { date });
    return byDate.get(date)!;
  };
  const set = <K extends keyof RecoveryDay>(d: RecoveryDay, key: K, value: RecoveryDay[K] | undefined) => {
    if (value !== undefined) d[key] = value;
  };

  for (const s of listOf(answers.summaries, ['data', 'dailySummaries'])) {
    const date = str(s.calendarDate);
    if (!date) continue;
    const d = day(date);
    set(d, 'restingHr', findNumber(s, ['restingHeartRate']));
    set(d, 'restingHr7d', findNumber(s, ['lastSevenDaysAvgRestingHeartRate']));
    set(d, 'bodyBattery', findNumber(s, ['bodyBatteryAtWakeTime']) ?? findNumber(s, ['bodyBatteryHighestValue']));
    set(d, 'stress', findNumber(s, ['averageStressLevel']));
    if (d.sleepSeconds === undefined) set(d, 'sleepSeconds', findNumber(s, ['sleepingSeconds']));
  }

  for (const h of listOf(answers.hrv, ['hrvSummaries'])) {
    const date = str(h.calendarDate);
    if (!date) continue;
    const d = day(date);
    set(d, 'hrv', num(h.lastNightAvg));
    set(d, 'hrvWeekly', num(h.weeklyAvg));
    set(d, 'hrvStatus', str(h.status));
    const low = num(h.baseline?.balancedLow);
    const high = num(h.baseline?.balancedUpper);
    if (low !== undefined && high !== undefined) d.hrvBaseline = [low, high];
  }

  for (const { date, json } of answers.sleep ?? []) {
    // undefined: the request failed and is tried again; null: Garmin has no sleep for that night
    if (json === undefined) continue;
    const d = day(date);
    d.sleepFetched = true;
    if (!json) continue;
    set(d, 'sleepSeconds', findNumber(json, ['sleepTimeSeconds']));
    set(d, 'deepSeconds', findNumber(json, ['deepSleepSeconds']));
    set(d, 'lightSeconds', findNumber(json, ['lightSleepSeconds']));
    set(d, 'remSeconds', findNumber(json, ['remSleepSeconds']));
    set(d, 'awakeSeconds', findNumber(json, ['awakeSleepSeconds']));
    // Garmin's "local" timestamps are the local clock time written as UTC
    set(d, 'bedtime', clockTime(findNumber(json, ['sleepStartTimestampLocal'])));
    set(d, 'wakeTime', clockTime(findNumber(json, ['sleepEndTimestampLocal'])));
    const scores = findValue(json, ['sleepScores']) as Record<string, any> | undefined;
    set(d, 'sleepScore', num(scores?.overall?.value) ?? findNumber(json, ['overallSleepScore', 'sleepScore']));
    if (d.hrv === undefined) set(d, 'hrv', findNumber(json, ['avgOvernightHrv', 'avgSleepHRV']));
    if (d.restingHr === undefined) set(d, 'restingHr', findNumber(json, ['restingHeartRate']));
  }

  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, KEEP_DAYS);
}

// ---------- Activities ----------

// Each Garmin activity counts once: it adds to the Strava activity that started at the same time. Returns
// the Strava activities that got Garmin data.
export function matchGarminActivities(db: DatabaseSchema): StravaActivity[] {
  const link = db.garmin;
  if (!link) return [];
  const linked: StravaActivity[] = [];
  const taken = new Set(link.activities.map(r => r.stravaId).filter(Boolean));
  for (const ref of link.activities) {
    const existing = ref.stravaId !== undefined ? db.activities.find(a => a.id === ref.stravaId) : undefined;
    if (existing) {
      existing.garmin = { ...existing.garmin, ...ref.data };
      continue;
    }
    ref.stravaId = undefined;
    const start = Date.parse(ref.start);
    const match = db.activities.find(a => {
      if (taken.has(a.id) || Math.abs(Date.parse(a.start_date) - start) > SAME_START_MS) return false;
      // Two activities started at once (e.g. a ride and its recording on a bike computer) differ in distance
      return !ref.distance || !a.distance || Math.abs(a.distance - ref.distance) <= Math.max(500, ref.distance * 0.25);
    });
    if (!match) continue;
    ref.stravaId = match.id;
    taken.add(match.id);
    match.garmin = { ...ref.data };
    linked.push(match);
  }
  return linked;
}

const normalizeTitle = (text: string) =>
  text
    .toLowerCase()
    .replace(/×/g, 'x')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// The planned workout a watch workout name stands for: the same title in the activity's plan week, on its day
// if there is one, else the nearest open one
export function plannedWorkoutFor(db: DatabaseSchema, activity: StravaActivity, workoutName: string): PlannedWorkout | undefined {
  const date = activity.start_date_local.slice(0, 10);
  const week = db.trainingPlan?.weeks.find(w => w.startDate <= date && w.endDate >= date);
  if (!week) return undefined;
  const name = normalizeTitle(workoutName);
  // Watches shorten long names
  const same = (title: string) => {
    const t = normalizeTitle(title);
    return t === name || (name.length >= 12 && t.startsWith(name)) || (t.length >= 12 && name.startsWith(t));
  };
  const days = (w: PlannedWorkout) => Math.abs(Date.parse(w.date) - Date.parse(date));
  return week.workouts
    .filter(w => same(w.title) && (w.status !== 'completed' || w.id === activity.matchedWorkoutId))
    .sort((a, b) => days(a) - days(b))[0];
}

// The run was the session the watch ran: it counts toward it, unless the athlete chose otherwise
export function linkByWatchWorkout(db: DatabaseSchema, activity: StravaActivity, now = new Date()): PlannedWorkout | undefined {
  const name = activity.garmin?.workoutName;
  if (!name || activity.matchLocked) return undefined;
  const workout = plannedWorkoutFor(db, activity, name);
  if (!workout) return undefined;
  try {
    return linkActivity(db, activity.id, workout.id, now).workout;
  } catch (err) {
    console.warn(`Linking activity ${activity.id} to ${workout.title} failed:`, (err as Error).message);
    return undefined;
  }
}

async function lookUpWorkouts(link: GarminLink, db: DatabaseSchema, now: Date) {
  const runs = link.activities.filter(r => r.stravaId !== undefined && !r.workoutChecked && /run/.test(r.sport ?? '')).slice(0, WORKOUT_LOOKUPS);
  for (const ref of runs) {
    const json = await tryGet(link, 'activityWorkouts', `/activity-service/activity/${ref.id}/workouts`);
    if (json === undefined) continue;
    ref.workoutChecked = true;
    const name = str(findValue(json, ['workoutName']));
    if (!name) continue;
    ref.data.workoutName = name;
    const activity = db.activities.find(a => a.id === ref.stravaId);
    if (!activity) continue;
    activity.garmin = { ...activity.garmin, ...ref.data };
    linkByWatchWorkout(db, activity, now);
  }
}

async function syncActivities(link: GarminLink, db: DatabaseSchema, from: string, to: string, now: Date) {
  const json = await tryGet(link, 'activities', '/activitylist-service/activities/search/activities', { start: 0, limit: 100, startDate: from, endDate: to });
  if (json === undefined) return;
  const refs = new Map(link.activities.map(r => [r.id, r]));
  for (const raw of listOf(json, ['activities', 'activityList'])) {
    const ref = parseActivity(raw);
    if (!ref) continue;
    const known = refs.get(ref.id);
    refs.set(ref.id, known ? { ...known, ...ref, stravaId: known.stravaId, workoutChecked: known.workoutChecked, data: { ...known.data, ...ref.data } } : ref);
  }
  const cutoff = Date.parse(addDays(to, -KEEP_DAYS));
  link.activities = [...refs.values()].filter(r => Date.parse(r.start) >= cutoff).sort((a, b) => b.start.localeCompare(a.start));
  matchGarminActivities(db);
  await lookUpWorkouts(link, db, now);
}

// ---------- Sync ----------

function localDate(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Reads the last days from Garmin: activities (matched to Strava, see above), recovery and the heart rates
// Garmin uses. Throws GarminKeyRejected when the key no longer works.
export async function syncGarmin(db: DatabaseSchema, now = new Date(), { days = 3 }: { days?: number } = {}): Promise<void> {
  const link = db.garmin;
  if (!link || link.keyRejected) return;
  const today = localDate(now, db.athlete.timezone || DEFAULT_TIMEZONE);
  const from = addDays(today, -(days - 1));
  try {
    await syncActivities(link, db, from, today, now);

    const summaries = await tryGet(link, 'dailySummaries', '/usersummary-service/v2/dailysummaries', { startDate: from, endDate: today });
    const hrv = await tryGet(link, 'hrv', `/hrv-service/hrv/daily/${from}/${today}`);
    // Sleep one night at a time: the last two nights again (the watch may have synced late), and older
    // nights of the last month not read yet, a week's worth per sync, for the sleep page
    const sleep: { date: string; json: unknown }[] = [];
    const fetched = new Set(link.days.filter(d => d.sleepFetched).map(d => d.date));
    const older = Array.from({ length: SLEEP_DAYS - 2 }, (_, i) => addDays(today, -(i + 2))).filter(date => !fetched.has(date));
    for (const date of [today, addDays(today, -1), ...older.slice(0, Math.max(7, days))]) {
      sleep.push({ date, json: await tryGet(link, 'sleep', '/sleep-service/sleep/dailySleep', { date }) });
    }
    link.days = mergeRecovery(link.days, { summaries, hrv, sleep });

    if (!link.heartRates || now.getTime() - Date.parse(link.heartRates.fetchedAt) > 86400_000) {
      const zones = await tryGet(link, 'heartRateZones', '/biometric-service/heartRateZones/v2');
      if (zones !== undefined) {
        // Running zones when Garmin has them, else the default ones
        const list = listOf(zones);
        const running = list.find(z => /run/i.test(String(z.sport ?? ''))) ?? list.find(z => /default/i.test(String(z.sport ?? ''))) ?? zones;
        link.heartRates = {
          max: findNumber(running, ['maxHeartRateUsed', 'maxHeartRate']),
          resting: findNumber(running, ['restingHeartRateUsed', 'restingHeartRate']),
          fetchedAt: now.toISOString(),
        };
      }
    }
    link.lastSyncAt = now.toISOString();
    link.lastError = undefined;
  } catch (err) {
    link.lastError = err instanceof GarminKeyRejected ? 'Garmin no longer accepts the API key.' : (err as Error).message.slice(0, 200);
    throw err;
  }
}

// What the watch recorded for an activity Strava just reported: fetched right away, so the run counts toward
// the session the watch ran before it is named and checked in
export async function garminForNewActivity(db: DatabaseSchema, activity: StravaActivity, now = new Date()): Promise<void> {
  const link = db.garmin;
  if (!link || link.keyRejected) return;
  const date = activity.start_date_local.slice(0, 10);
  await syncActivities(link, db, addDays(date, -1), addDays(date, 1), now);
}

export async function connectGarmin(db: DatabaseSchema, apiKey: string, now = new Date()): Promise<GarminLink> {
  const link: GarminLink = { apiKey, connectedAt: now.toISOString(), activities: [], days: [] };
  // Throws GarminKeyRejected for a key Garmin doesn't know
  await bearerToken(link, now.getTime());
  db.garmin = link;
  // Four weeks back, so the coach sees trends and recent runs get their Garmin data
  await syncGarmin(db, now, { days: 28 }).catch(err => console.warn('First Garmin sync failed:', (err as Error).message));
  return link;
}

export function disconnectGarmin(db: DatabaseSchema) {
  db.garmin = undefined;
  for (const activity of db.activities) activity.garmin = undefined;
}

// ---------- Readiness ----------

export interface Readiness {
  date: string;
  level: 'good' | 'fair' | 'low';
  // Plain sentences on what stands out, worst first
  notes: string[];
  sleepSeconds?: number;
  sleepScore?: number;
  hrv?: number;
  hrvBaseline?: [number, number];
  hrvStatus?: string;
  restingHr?: number;
  restingHrUsual?: number;
  bodyBattery?: number;
}

const hours = (seconds: number) => {
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')} h`;
};

// How recovered the athlete is this morning, from last night's sleep and HRV, resting heart rate against the
// usual and Body Battery. Null without data for today.
export function readiness(db: DatabaseSchema, now = new Date()): Readiness | null {
  const link = db.garmin;
  if (!link) return null;
  const today = localDate(now, db.athlete.timezone || DEFAULT_TIMEZONE);
  const day = link.days.find(d => d.date === today);
  if (!day || [day.sleepSeconds, day.hrv, day.restingHr, day.bodyBattery].every(v => v === undefined)) return null;

  const low: string[] = [];
  const fair: string[] = [];
  // HRV against the athlete's own balanced range
  if (day.hrv !== undefined) {
    const range = day.hrvBaseline;
    const usual = range ? ` (usual ${Math.round(range[0])}–${Math.round(range[1])})` : '';
    if (day.hrvStatus === 'LOW' || day.hrvStatus === 'POOR' || (range && day.hrv < range[0] * 0.9)) low.push(`HRV ${Math.round(day.hrv)} ms, below your usual range${usual}`);
    else if (day.hrvStatus === 'UNBALANCED' || (range && day.hrv < range[0])) fair.push(`HRV ${Math.round(day.hrv)} ms, a little low${usual}`);
  }
  if (day.sleepSeconds !== undefined) {
    const score = day.sleepScore !== undefined ? `, sleep score ${day.sleepScore}` : '';
    if (day.sleepSeconds < 5.5 * 3600 || (day.sleepScore !== undefined && day.sleepScore < 50)) low.push(`${hours(day.sleepSeconds)} of sleep${score}`);
    else if (day.sleepSeconds < 6.5 * 3600 || (day.sleepScore !== undefined && day.sleepScore < 65)) fair.push(`${hours(day.sleepSeconds)} of sleep${score}`);
  }
  // Usual resting heart rate: Garmin's 7-day average, else the median of the days before
  const before = link.days.filter(d => d.date < today && d.restingHr !== undefined).slice(0, 14).map(d => d.restingHr!).sort((a, b) => a - b);
  const usualRhr = day.restingHr7d ?? (before.length >= 4 ? before[Math.floor(before.length / 2)] : undefined);
  if (day.restingHr !== undefined && usualRhr !== undefined) {
    if (day.restingHr >= usualRhr + 6) low.push(`resting heart rate ${day.restingHr}, ${Math.round(day.restingHr - usualRhr)} above usual`);
    else if (day.restingHr >= usualRhr + 3) fair.push(`resting heart rate ${day.restingHr}, ${Math.round(day.restingHr - usualRhr)} above usual`);
  }
  if (day.bodyBattery !== undefined) {
    if (day.bodyBattery < 30) low.push(`Body Battery ${day.bodyBattery}`);
    else if (day.bodyBattery < 50) fair.push(`Body Battery ${day.bodyBattery}`);
  }

  return {
    date: today,
    level: low.length > 0 || fair.length >= 3 ? 'low' : fair.length > 0 ? 'fair' : 'good',
    notes: [...low, ...fair],
    sleepSeconds: day.sleepSeconds,
    sleepScore: day.sleepScore,
    hrv: day.hrv,
    hrvBaseline: day.hrvBaseline,
    hrvStatus: day.hrvStatus,
    restingHr: day.restingHr,
    restingHrUsual: usualRhr,
    bodyBattery: day.bodyBattery,
  };
}

// For the coach: this morning's readiness and the last week's nights
export function recoveryContext(db: DatabaseSchema, now = new Date()) {
  const link = db.garmin;
  if (!link || link.days.length === 0) return undefined;
  const r = readiness(db, now);
  return {
    source: 'Garmin',
    today: r ? { level: r.level, notes: r.notes } : 'no data for last night yet',
    lastNights: link.days.slice(0, 7).map(d => ({
      date: d.date,
      sleepH: d.sleepSeconds !== undefined ? Math.round((d.sleepSeconds / 3600) * 10) / 10 : undefined,
      sleepScore: d.sleepScore,
      hrv: d.hrv !== undefined ? Math.round(d.hrv) : undefined,
      hrvStatus: d.hrvStatus,
      hrvUsualRange: d.hrvBaseline?.map(Math.round),
      restingHr: d.restingHr,
      bodyBattery: d.bodyBattery,
    })),
  };
}
