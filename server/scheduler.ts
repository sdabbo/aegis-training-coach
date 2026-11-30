// Work that runs on a clock rather than on a request: Strava auto-sync and the morning notifications.
// Locally a timer runs it; on Cloud Run, Cloud Scheduler calls /internal/cron once an hour in the morning
// (see deploy/), since the server sleeps between requests.
import { DatabaseSchema, PlannedWorkout } from './types.js';
import { getUserDatabase, listUserIds, saveUserDatabase } from './db.js';
import { isSyncRunning, syncStravaActivities } from './strava.js';
import { latestReview } from './review.js';
import { notificationSettings, sendPush } from './push.js';
import { describeSteps } from './calendar.js';
import { LimitError } from './usage.js';
import { pushIfChanged } from './intervals.js';
import { readiness, syncGarmin } from './garmin.js';

const AUTO_SYNC_EVERY_MS = 6 * 3600 * 1000;
// The morning runs are an hour apart: each looks again, since the watch may only sync after waking up
const GARMIN_SYNC_EVERY_MS = 50 * 60 * 1000;
// Notifications go out in the athlete's chosen hour or up to 3 hours later, never later in the day
const SEND_WINDOW_HOURS = 3;
const DEFAULT_TIMEZONE = process.env.TZ || 'Europe/Berlin';

// Date, hour and weekday in a time zone
export function localTime(now: Date, timeZone: string): { date: string; hour: number; weekday: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    }).formatToParts(now);
  } catch {
    return localTime(now, 'UTC');
  }
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')),
  };
}

const HARD_TYPES = new Set(['tempo', 'threshold', 'intervals', 'race_pace', 'long_run']);

// Last night's recovery from Garmin, ahead of the workout: a warning before a hard session after a poor night
function recoveryLine(db: DatabaseSchema, workout: PlannedWorkout, now: Date): string {
  const r = readiness(db, now);
  if (!r) return '';
  const notes = r.notes.slice(0, 2).join(', ');
  if (r.level === 'low' && HARD_TYPES.has(workout.workoutType)) return `Recovery is low: ${notes}. Consider an easy run instead; the coach can swap it.`;
  if (r.level === 'low') return `Recovery is low: ${notes}. Keep it easy.`;
  if (r.level === 'fair') return `Recovery: ${notes}.`;
  return 'Well recovered.';
}

function workoutMessage(workout: PlannedWorkout, recovery = '') {
  const amount = workout.targetDistanceKm > 0 ? `${workout.targetDistanceKm} km` : workout.targetDurationMin > 0 ? `${workout.targetDurationMin} min` : '';
  const steps = workout.steps?.length ? describeSteps(workout.steps) : workout.description;
  const detail = recovery ? `${recovery} ${steps}` : steps;
  return {
    title: `Today: ${workout.title}${amount ? ` · ${amount}` : ''}`,
    body: detail.length > 160 ? `${detail.slice(0, 157)}…` : detail,
    url: `/?workout=${encodeURIComponent(workout.id)}`,
    tag: 'daily-workout',
  };
}

// Sends the notifications that are due for one athlete. Returns how many went out.
export async function sendDueNotifications(db: DatabaseSchema, userId: string, now = new Date()): Promise<number> {
  if (!db.pushSubscriptions?.length) return 0;
  const settings = notificationSettings(db);
  const local = localTime(now, db.athlete.timezone || DEFAULT_TIMEZONE);
  const inWindow = local.hour >= settings.hour && local.hour < settings.hour + SEND_WINDOW_HOURS;
  if (!inWindow) return 0;
  const log = (db.notificationLog ??= {});
  let sent = 0;

  // Monday: last week's review (written by Gemini now, unless it was already)
  if (settings.weeklyReview && local.weekday === 1 && log.weeklyReview !== local.date) {
    log.weeklyReview = local.date;
    try {
      const review = await latestReview(db, userId, now);
      if (review) {
        const result = await sendPush(db, { title: review.headline, body: review.nextWeek || review.summary, url: '/', tag: 'weekly-review' });
        sent += result.sent;
      }
    } catch (err) {
      if (!(err instanceof LimitError)) console.warn(`Weekly review notification failed for user ${userId}:`, (err as Error).message);
    }
  }

  // Every day with a workout: what's on today
  if (settings.dailyWorkout && log.dailyWorkout !== local.date) {
    log.dailyWorkout = local.date;
    const today = db.trainingPlan?.weeks
      .flatMap(w => w.workouts)
      .filter(w => w.date === local.date && w.workoutType !== 'rest' && w.sport !== 'Rest' && w.status !== 'completed');
    if (today?.length) {
      const result = await sendPush(db, workoutMessage(today[0], recoveryLine(db, today[0], now)));
      sent += result.sent;
    }
  }
  return sent;
}

let running: Promise<{ users: number; synced: number; notified: number }> | null = null;

// One pass over all athletes. Overlapping calls share the pass that is already running.
export function runScheduledWork(now = new Date()) {
  running ??= (async () => {
    let synced = 0;
    let notified = 0;
    const userIds = await listUserIds();
    for (const userId of userIds) {
      try {
        const db = await getUserDatabase(userId);
        let changed = false;
        const lastSync = db.lastSyncResult ? new Date(db.lastSyncResult.timestamp).getTime() : 0;
        if (db.stravaAuth.isConnected && db.athlete.autoSyncDaily && now.getTime() - lastSync >= AUTO_SYNC_EVERY_MS && !isSyncRunning(db)) {
          // A failed sync (e.g. revoked Strava access) must not hold back the notifications
          try {
            await syncStravaActivities(db, { fullSync: false });
            synced++;
            changed = true;
          } catch (err) {
            console.warn(`Automatic Strava sync failed for user ${userId}:`, (err as Error).message);
          }
        }
        // Last night's sleep and HRV, before the morning notification needs them
        if (db.garmin && !db.garmin.keyRejected && now.getTime() - Date.parse(db.garmin.lastSyncAt ?? '0') >= GARMIN_SYNC_EVERY_MS) {
          try {
            await syncGarmin(db, now);
            changed = true;
          } catch (err) {
            changed = true;
            console.warn(`Garmin sync failed for user ${userId}:`, (err as Error).message);
          }
        }
        if (db.pushSubscriptions?.length) {
          const before = JSON.stringify(db.notificationLog);
          notified += await sendDueNotifications(db, userId, now);
          changed ||= JSON.stringify(db.notificationLog) !== before;
        }
        if (changed) await saveUserDatabase(userId, db);
        // A new day moves the two weeks sent to intervals.icu along
        if (db.intervals) await pushIfChanged(userId, db, now);
      } catch (err) {
        console.error(`Scheduled work failed for user ${userId}:`, (err as Error).message);
      }
    }
    return { users: userIds.length, synced, notified };
  })().finally(() => {
    running = null;
  });
  return running;
}
