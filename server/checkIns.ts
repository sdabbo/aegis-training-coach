// The check-in after a run or a day in the mountains: a push notification with a new personal best, how it
// went against the plan and the summits reached (with a request for a selfie from each), asking how it felt.
// It goes out once per activity, however the activity arrived: Strava's webhook, a sync when the app opens,
// or the scheduled sync.
import { DatabaseSchema, Peak, StravaActivity } from './types.js';
import { analyzeRun, isRun, workoutFor } from './runAnalysis.js';
import { notificationSettings, sendPush, type PushMessage } from './push.js';
import { formatTime, newBests } from './records.js';
import { activitySummits } from './photos.js';
import { SUMMIT_SPORTS } from './peaks.js';
import { onActivitiesAdded } from './strava.js';
import { saveUserDatabase, userIdOf } from './db.js';

// A check-in only makes sense right after the session, not for an old activity uploaded late
const CHECK_IN_WITHIN_MS = 12 * 3600 * 1000;
// Skip warm-ups and accidental recordings
const CHECK_IN_MIN_MOVING_SEC = 5 * 60;

const kmLabel = (meters: number) => `${Number((meters / 1000).toFixed(1))} km`;

function durationLabel(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h > 0 ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}

// Days out in the mountains get a check-in like runs do
const MOUNTAIN_SPORTS = ['Hike', 'BackcountrySki', 'Snowshoe', 'RockClimbing'];

// The summits a new activity reached, for its check-in. Without them the check-in still goes out.
async function summitsOf(db: DatabaseSchema, activity: StravaActivity): Promise<Peak[]> {
  if (!activity.summary_polyline || !SUMMIT_SPORTS.includes(activity.sport_type || activity.type)) return [];
  try {
    return (await activitySummits(db, activity.id)).summits;
  } catch (err: any) {
    console.warn(`Summits of activity ${activity.id} could not be found:`, err?.message);
    return [];
  }
}

export function shouldSendCheckIn(db: DatabaseSchema, activity: StravaActivity, now = new Date(), summits: Peak[] = []): boolean {
  if (!notificationSettings(db).checkIn || !db.pushSubscriptions?.length) return false;
  if (activity.feedback || activity.checkInSentAt) return false;
  const mountains = MOUNTAIN_SPORTS.includes(activity.sport_type || activity.type) || summits.length > 0;
  if (!isRun(activity) && !activity.matchedWorkoutId && !mountains) return false;
  if (activity.moving_time < CHECK_IN_MIN_MOVING_SEC) return false;
  const endedAt = Date.parse(activity.start_date) + activity.elapsed_time * 1000;
  return now.getTime() - endedAt < CHECK_IN_WITHIN_MS;
}

const peakLabel = (peak: Peak) => (peak.ele !== undefined ? `${peak.name} (${peak.ele.toLocaleString('en-US')} m)` : peak.name);

function namesList(names: string[]): string {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function checkInMessage(db: DatabaseSchema, activity: StravaActivity, summits: Peak[] = []): PushMessage {
  const workout = workoutFor(db.trainingPlan, activity);
  const analysis = isRun(activity) && activity.detail?.hasStream ? analyzeRun(activity, workout, db.athlete) : null;
  const result = analysis?.headline || workout?.compliance?.summary || `${kmLabel(activity.distance)} in ${durationLabel(activity.moving_time)}`;
  // The longest distance it was the fastest ever on
  const best = newBests(activity).at(-1);
  const record = best ? `New ${best.label} personal best: ${formatTime(best.seconds)}. ` : '';
  const shown = summits.slice(0, 4).map(p => p.name);
  if (summits.length > 4) shown.push(`${summits.length - 4} more`);
  const reached =
    summits.length === 0 ? '' : summits.length === 1 ? `On top of ${peakLabel(summits[0])}. ` : `${summits.length} summits: ${namesList(shown)}. `;
  const ask =
    summits.length === 0 ? 'How did it feel?' : summits.length === 1 ? 'Add your summit selfie and say how it felt.' : 'Add a selfie from each summit and say how it felt.';
  return {
    title: workout ? `${workout.title} done · ${kmLabel(activity.distance)}` : `${activity.name} · ${kmLabel(activity.distance)}`,
    body: `${record}${reached}${result}. ${ask}`,
    url: `/?activity=${activity.id}#checkin`,
    tag: `check-in-${activity.id}`,
  };
}

export async function sendCheckIn(db: DatabaseSchema, activity: StravaActivity, now: Date) {
  // Looking up summits can wait on OpenStreetMap, so only when a check-in can go out at all
  if (!notificationSettings(db).checkIn || !db.pushSubscriptions?.length || activity.feedback || activity.checkInSentAt) return;
  const summits = await summitsOf(db, activity);
  if (!shouldSendCheckIn(db, activity, now, summits)) return;
  activity.checkInSentAt = now.toISOString();
  await sendPush(db, checkInMessage(db, activity, summits));
}

// Activities a sync found before the webhook did (the app was opened first) or that the webhook missed
export function watchNewActivities() {
  onActivitiesAdded((db, added) => {
    void (async () => {
      const before = added.filter(a => a.checkInSentAt).length;
      for (const activity of added) await sendCheckIn(db, activity, new Date());
      const userId = userIdOf(db);
      if (userId && added.filter(a => a.checkInSentAt).length > before) await saveUserDatabase(userId, db);
    })().catch(err => console.error('Check-in after a sync failed:', err?.message));
  });
}
