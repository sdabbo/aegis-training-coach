import { AthleteProfile, DatabaseSchema, StravaActivity, PlannedWorkout, SwapRecommendation, TrainingWeek } from './types.js';
import { parsePace, formatPaceSec } from './zones.js';

// Format seconds to mm:ss min/km
export function formatSpeedToPace(speedMetersPerSec: number): string {
  if (!speedMetersPerSec || speedMetersPerSec <= 0) return '-';
  const secPerKm = 1000 / speedMetersPerSec;
  const mins = Math.floor(secPerKm / 60);
  const secs = Math.floor(secPerKm % 60);
  return `${mins}:${secs.toString().padStart(2, '0')} min/km`;
}

// ---------- Sports ----------

// Strava sport types that count as the sport a workout was planned for
const SPORT_FAMILIES: Record<string, string> = {
  run: 'run',
  trailrun: 'run',
  virtualrun: 'run',
  treadmill: 'run',
  treadmillrun: 'run',
  indoorrun: 'run',
  ride: 'ride',
  virtualride: 'ride',
  gravelride: 'ride',
  mountainbikeride: 'ride',
  ebikeride: 'ride',
  emountainbikeride: 'ride',
  swim: 'swim',
  walk: 'walk',
  hike: 'walk',
  // Plans call cross-country skiing "XC Ski", Strava calls it NordicSki
  nordicski: 'ski',
  xcski: 'ski',
  crosscountryski: 'ski',
  backcountryski: 'ski',
  rollerski: 'ski',
};

const sportKey = (name: string | undefined) => (name ?? '').toLowerCase().replace(/[^a-z]/g, '');

// Sport family of a workout, or null when nothing should match it
export function workoutSport(workout: PlannedWorkout): string | null {
  const key = sportKey(workout.sport);
  if (workout.workoutType === 'rest' || !key || key === 'rest') return null;
  return SPORT_FAMILIES[key] ?? key;
}

// sport_type is Strava's precise sport and wins; the coarse legacy type is the fallback, and both are kept
// for sports outside the known families so a planned "Workout" still matches a WeightTraining session
function activitySports(act: StravaActivity): string[] {
  const precise = sportKey(act.sport_type);
  const coarse = sportKey(act.type);
  const family = SPORT_FAMILIES[precise] ?? SPORT_FAMILIES[coarse];
  return family ? [family] : [precise, coarse].filter(Boolean);
}

export const isSameSport = (act: StravaActivity, sport: string | null) => sport !== null && activitySports(act).includes(sport);

// ---------- Effort ----------

// One activity, or several from the same day counted together
interface Effort {
  activities: StravaActivity[];
  distanceKm: number;
  movingMin: number;
  secPerKm?: number;
  avgHr?: number;
  sufferPerHour?: number;
  speedSpread?: number; // max speed / average speed
  paceReliable: boolean;
}

function toEffort(activities: StravaActivity[]): Effort {
  const sum = (list: StravaActivity[], value: (a: StravaActivity) => number) => list.reduce((s, a) => s + value(a), 0);
  const distance = sum(activities, a => a.distance || 0);
  const moving = sum(activities, a => a.moving_time || 0);
  const withHr = activities.filter(a => a.average_heartrate && a.moving_time > 0);
  const hrTime = sum(withHr, a => a.moving_time);
  const withSuffer = activities.filter(a => typeof a.suffer_score === 'number' && a.moving_time > 0);
  const sufferTime = sum(withSuffer, a => a.moving_time);
  const avgSpeed = moving > 0 ? distance / moving : 0;
  const maxSpeed = Math.max(0, ...activities.map(a => a.max_speed || 0));
  const climbPerKm = distance > 0 ? sum(activities, a => a.total_elevation_gain || 0) / (distance / 1000) : 0;

  return {
    activities,
    distanceKm: distance / 1000,
    movingMin: moving / 60,
    secPerKm: avgSpeed > 0 ? 1000 / avgSpeed : undefined,
    avgHr: hrTime > 0 ? sum(withHr, a => a.average_heartrate! * a.moving_time) / hrTime : undefined,
    sufferPerHour: sufferTime > 0 ? sum(withSuffer, a => a.suffer_score!) / (sufferTime / 3600) : undefined,
    speedSpread: avgSpeed > 0 && maxSpeed > 0 ? maxSpeed / avgSpeed : undefined,
    // Trails and hills slow the pace without making the run any easier
    paceReliable: !activities.some(a => sportKey(a.sport_type) === 'trailrun') && climbPerKm <= 15,
  };
}

// ---------- Intensity ----------

interface Physiology {
  restHr?: number;
  maxHr?: number;
  thresholdSecKm?: number;
}

function readPhysiology(athlete: AthleteProfile | undefined): Physiology {
  const rest = Number(athlete?.restingHeartRate);
  const max = Number(athlete?.maxHeartRate);
  const threshold = parsePace(athlete?.thresholdPaceMinKm);
  const hrUsable = rest >= 30 && max <= 230 && max - rest >= 40;
  return {
    restHr: hrUsable ? rest : undefined,
    maxHr: hrUsable ? max : undefined,
    thresholdSecKm: threshold && threshold >= 150 && threshold <= 600 ? threshold : undefined,
  };
}

// Karvonen: share of the heart-rate reserve above resting heart rate
function heartRateReserve(hr: number | undefined, physio: Physiology): number | undefined {
  if (!hr || physio.restHr === undefined || physio.maxHr === undefined) return undefined;
  return (hr - physio.restHr) / (physio.maxHr - physio.restHr);
}

// Same zone edges as zones.ts
const hrZone = (hrr: number) => (hrr < 0.6 ? 1 : hrr < 0.7 ? 2 : hrr < 0.8 ? 3 : hrr < 0.9 ? 4 : 5);

// What each workout type should look like as heart-rate reserve and as average pace in seconds per km slower
// than threshold pace. Averages cover the whole activity including warm-up and cool-down, so quality sessions
// reach further toward easy than their main set. Easier than planned is fine on easy days, so those have no
// lower limit. weight / paceWeight: the share of the score lost when intensity / target pace miss completely.
interface ExpectedEffort {
  hrr: [number, number];
  paceOffset?: [number, number];
  weight: number;
  paceWeight: number;
}

const EXPECTED_EFFORT: Record<string, ExpectedEffort> = {
  recovery: { hrr: [0, 0.68], paceOffset: [50, Infinity], weight: 0.5, paceWeight: 0.25 },
  easy: { hrr: [0, 0.74], paceOffset: [30, Infinity], weight: 0.5, paceWeight: 0.25 },
  aerobic: { hrr: [0, 0.78], paceOffset: [15, Infinity], weight: 0.5, paceWeight: 0.25 },
  // Long runs are mostly about the distance
  long_run: { hrr: [0, 0.8], paceOffset: [15, Infinity], weight: 0.25, paceWeight: 0.1 },
  race_pace: { hrr: [0.7, 0.9], paceOffset: [-15, 35], weight: 0.5, paceWeight: 0.25 },
  tempo: { hrr: [0.72, 0.9], paceOffset: [-10, 35], weight: 0.5, paceWeight: 0.25 },
  threshold: { hrr: [0.76, 0.93], paceOffset: [-15, 30], weight: 0.5, paceWeight: 0.25 },
  // Average pace mixes the reps with the recoveries, so it says nothing about an interval session
  intervals: { hrr: [0.68, 0.97], weight: 0.5, paceWeight: 0 },
  race: { hrr: [0.78, 1], paceOffset: [-45, 30], weight: 0.4, paceWeight: 0.25 },
};

const HRR_TOLERANCE = 0.1;
const PACE_TOLERANCE_SEC = 25;
// Pace reflects effort less reliably than heart rate (wind, heat, a stale threshold pace), as do relative
// effort and speed spread on their own
const PACE_INTENSITY_CONFIDENCE = 0.6;
const EFFORT_ONLY_CONFIDENCE = 0.6;
// Walking and swimming heart rate says little about the planned effort
const INTENSITY_SPORTS = new Set(['run', 'ride', 'ski']);

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

// 1 inside [low, high], falling linearly to 0 at `tolerance` outside
function bandFit(value: number, [low, high]: [number, number], tolerance: number): number {
  const miss = value < low ? low - value : value > high ? value - high : 0;
  return clamp01(1 - miss / tolerance);
}

const side = (value: number, [low, high]: [number, number]) => (value > high ? 'above' : value < low ? 'below' : undefined);

interface IntensityRead {
  fit: number; // 0-1, how well the effort suits the workout type
  confidence: number; // 0-1, how far the reading is trusted
  direction?: 'harder' | 'easier';
}

function readIntensity(effort: Effort, workout: PlannedWorkout, sport: string, physio: Physiology): IntensityRead | null {
  const expected: ExpectedEffort | undefined = EXPECTED_EFFORT[workout.workoutType];
  if (!expected || !INTENSITY_SPORTS.has(sport)) return null;
  const hrr = heartRateReserve(effort.avgHr, physio);

  if (workout.workoutType === 'intervals') {
    // Hard reps show in relative effort per hour and in top speed well above the average
    const signals: [fit: number, weight: number][] = [];
    if (hrr !== undefined) signals.push([bandFit(hrr, expected.hrr, HRR_TOLERANCE), 0.5]);
    if (effort.sufferPerHour !== undefined) signals.push([clamp01((effort.sufferPerHour - 35) / 40), 0.3]);
    if (effort.speedSpread !== undefined) signals.push([clamp01((effort.speedSpread - 1.3) / 0.4), 0.2]);
    if (!signals.length) return null;
    const fit = signals.reduce((s, [f, w]) => s + f * w, 0) / signals.reduce((s, [, w]) => s + w, 0);
    return {
      fit,
      confidence: hrr !== undefined ? 1 : EFFORT_ONLY_CONFIDENCE,
      direction: fit < 0.5 ? 'easier' : undefined,
    };
  }

  if (hrr !== undefined) {
    const where = side(hrr, expected.hrr);
    return {
      fit: bandFit(hrr, expected.hrr, HRR_TOLERANCE),
      confidence: 1,
      direction: where === 'above' ? 'harder' : where === 'below' ? 'easier' : undefined,
    };
  }

  if (sport === 'run' && expected.paceOffset && physio.thresholdSecKm && effort.secPerKm && effort.paceReliable) {
    const offset = effort.secPerKm - physio.thresholdSecKm;
    // A larger offset is a slower, easier run
    const where = side(offset, expected.paceOffset);
    return {
      fit: bandFit(offset, expected.paceOffset, PACE_TOLERANCE_SEC),
      confidence: PACE_INTENSITY_CONFIDENCE,
      direction: where === 'above' ? 'easier' : where === 'below' ? 'harder' : undefined,
    };
  }
  return null;
}

// "5:15 - 5:30 min/km", "4:20/km", "5:00-5:10" → [fastest, slowest] seconds per km. Descriptions listing
// several segments ("Warmup: 5:45-6:15, Tempo: 5:10") have no single range a whole-activity average could hit.
export function parseTargetPace(text: string | undefined): [number, number] | null {
  if (!text || /\/\s*100|km\/h|mph/i.test(text)) return null;
  const perMile = /\/\s*mi\b|\/\s*mile|per mile/i.test(text);
  const values = [...text.matchAll(/(\d{1,2}):(\d{2})/g)].map(
    m => (Number(m[1]) * 60 + Number(m[2])) / (perMile ? 1.609344 : 1)
  );
  if (values.length === 0 || values.length > 2 || values.some(v => v < 150 || v > 900)) return null;
  return [Math.min(...values), Math.max(...values)];
}

// Running faster than an easy target is the usual mistake; a slower average often just includes warm-up and hills
function targetPaceFit(secPerKm: number, [fastest, slowest]: [number, number]): number {
  if (secPerKm < fastest) return clamp01(1 - (fastest - secPerKm) / 30);
  if (secPerKm > slowest) return clamp01(1 - (secPerKm - slowest) / 60);
  return 1;
}

// ---------- Similarity ----------

interface MatchScore {
  score: number; // 0-1
  volume: number; // 0-1
  intensity: IntensityRead | null;
  targetPace: [number, number] | null;
}

const ratio = (a: number, b: number) => (a > 0 && b > 0 ? Math.min(a, b) / Math.max(a, b) : 0);

function scoreEffort(effort: Effort, workout: PlannedWorkout, physio: Physiology): MatchScore {
  const sport = workoutSport(workout);
  if (!sport || !effort.activities.length || !effort.activities.every(a => isSameSport(a, sport))) {
    return { score: 0, volume: 0, intensity: null, targetPace: null };
  }

  const volume =
    workout.targetDistanceKm > 0
      ? ratio(effort.distanceKm, workout.targetDistanceKm)
      : workout.targetDurationMin > 0
        ? ratio(effort.movingMin, workout.targetDurationMin)
        : 0;
  const expected: ExpectedEffort | undefined = EXPECTED_EFFORT[workout.workoutType];
  const intensity = readIntensity(effort, workout, sport, physio);
  const targetPace = sport === 'run' && workout.workoutType !== 'intervals' ? parseTargetPace(workout.targetPace) : null;

  // Volume is the base and intensity and pace only take away from it, so a short run never scores well on
  // effort alone, and missing data leaves the volume score as it is
  let score = volume;
  if (expected && intensity) {
    score *= 1 - expected.weight * intensity.confidence * (1 - intensity.fit);
  }
  if (expected && targetPace && effort.secPerKm && effort.paceReliable) {
    score *= 1 - expected.paceWeight * (1 - targetPaceFit(effort.secPerKm, targetPace));
  }
  return { score, volume, intensity, targetPace };
}

// Compute similarity score (0-1) between a completed Strava activity and a planned workout. Without an athlete
// profile, heart rate and pace can't be put in context and only volume and target pace count.
export function calculateWorkoutSimilarity(
  activity: StravaActivity,
  workout: PlannedWorkout,
  athlete?: AthleteProfile
): number {
  return scoreEffort(toEffort([activity]), workout, readPhysiology(athlete)).score;
}

// ---------- Compliance ----------

const SPORT_NOUNS: Record<string, string> = { run: 'runs', ride: 'rides', swim: 'swims', walk: 'walks', ski: 'ski sessions' };
const formatKm = (km: number) => String(Number(km.toFixed(1)));

function describeSpeed(effort: Effort, sport: string): string | null {
  if (!effort.secPerKm) return null;
  if (sport === 'ride') return `${(3600 / effort.secPerKm).toFixed(1)} km/h`;
  if (sport === 'swim') return `${formatPaceSec(effort.secPerKm / 10)} /100m`;
  return `${formatPaceSec(effort.secPerKm)} /km`;
}

function describeEffort(
  workout: PlannedWorkout,
  effort: Effort,
  result: MatchScore,
  physio: Physiology,
  sport: string
): string | undefined {
  const hrr = heartRateReserve(effort.avgHr, physio);
  const hr = effort.avgHr ? `avg HR ${Math.round(effort.avgHr)}${hrr !== undefined ? ` (Zone ${hrZone(hrr)})` : ''}` : null;
  const speed = describeSpeed(effort, sport);
  const parts: string[] = [];

  if (workout.workoutType === 'intervals') {
    if (hr) parts.push(hr);
    if (result.intensity) parts.push(result.intensity.fit >= 0.5 ? 'intervals effort' : 'easier than planned');
    else if (speed) parts.push(`${speed} average incl. recoveries`);
  } else {
    if (speed && result.targetPace) {
      const [fastest, slowest] = result.targetPace.map(formatPaceSec);
      parts.push(`${speed} vs target ${fastest === slowest ? fastest : `${fastest}–${slowest}`}`);
    } else if (speed) {
      parts.push(speed);
    }
    if (hr) parts.push(hr);
    if (result.intensity?.direction && result.intensity.fit < 0.5) parts.push(`${result.intensity.direction} than planned`);
  }

  const text = parts.join(' · ');
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : undefined;
}

function buildCompliance(
  workout: PlannedWorkout,
  effort: Effort,
  result: MatchScore,
  physio: Physiology
): NonNullable<PlannedWorkout['compliance']> {
  const sport = workoutSport(workout) ?? '';
  const volume =
    workout.targetDistanceKm > 0
      ? `${formatKm(effort.distanceKm)} of ${formatKm(workout.targetDistanceKm)} km`
      : workout.targetDurationMin > 0
        ? `${Math.round(effort.movingMin)} of ${workout.targetDurationMin} min`
        : effort.distanceKm > 0
          ? `${formatKm(effort.distanceKm)} km`
          : `${Math.round(effort.movingMin)} min`;
  const count = effort.activities.length;

  return {
    score: Math.round(result.score * 100),
    summary: count > 1 ? `${volume} · ${count} ${SPORT_NOUNS[sport] ?? 'activities'}` : volume,
    paceAnalysis: describeEffort(workout, effort, result, physio, sport),
    distanceAccuracyPercent:
      workout.targetDistanceKm > 0 ? Math.round((effort.distanceKm / workout.targetDistanceKm) * 100) : undefined,
  };
}

function linkActivities(workout: PlannedWorkout, effort: Effort, result: MatchScore, physio: Physiology) {
  // The longest activity stays the primary link for screens that show one activity per workout
  const ordered = [...effort.activities].sort((a, b) => b.distance - a.distance || b.moving_time - a.moving_time);
  workout.status = 'completed';
  workout.matchedActivityId = ordered[0].id;
  workout.matchedActivityIds = ordered.map(a => a.id);
  for (const act of ordered) act.matchedWorkoutId = workout.id;
  workout.compliance = buildCompliance(workout, effort, result, physio);
}

// Counts activities toward a workout, replacing what it counted before
export function countToward(db: DatabaseSchema, workout: PlannedWorkout, activities: StravaActivity[]) {
  const physio = readPhysiology(db.athlete);
  const effort = toEffort(activities);
  linkActivities(workout, effort, scoreEffort(effort, workout, physio), physio);
}

// The activity no longer counts toward its workout; the workout keeps any other activities of the day
export function releaseActivity(db: DatabaseSchema, activity: StravaActivity) {
  const workoutId = activity.matchedWorkoutId;
  activity.matchedWorkoutId = undefined;
  const workout = db.trainingPlan?.weeks.flatMap(w => w.workouts).find(w => w.id === workoutId);
  if (!workout) return;
  const rest = db.activities.filter(a => a.matchedWorkoutId === workout.id);
  if (rest.length > 0) {
    countToward(db, workout, rest);
    return;
  }
  workout.status = 'planned';
  workout.matchedActivityId = undefined;
  workout.matchedActivityIds = undefined;
  workout.compliance = undefined;
}

// ---------- Matching ----------

const SAME_DAY_MATCH = 0.65;
const SWAP_FROM_PLANNED_DAY = 0.7;
const SWAP_FROM_FREE_DAY = 0.75;
// The planned amount on the planned day still counts when the effort was off, unless a swap explains it better
const SAME_DAY_VOLUME_ONLY = 0.8;

const activityDate = (act: StravaActivity) => act.start_date_local.split('T')[0];

// Best way to count the day's activities toward a workout: each alone, or all of them together (a double run day)
function bestDayOption(singles: StravaActivity[], all: StravaActivity[], workout: PlannedWorkout, physio: Physiology) {
  const options = singles.map(a => [a]);
  if (all.length > 1) options.push(all);
  let best: { effort: Effort; result: MatchScore } | null = null;
  for (const acts of options) {
    const effort = toEffort(acts);
    const result = scoreEffort(effort, workout, physio);
    if (!best || result.score > best.result.score) best = { effort, result };
  }
  return best;
}

// Matches one day's workouts with that day's activities, best fit first, and returns how many workouts were
// newly completed. With `volumeOnly`, the planned amount is enough even when the effort didn't fit; workouts
// and activities with an open swap suggestion are left for the athlete to decide.
function matchDay(
  db: DatabaseSchema,
  workouts: PlannedWorkout[],
  activities: StravaActivity[],
  physio: Physiology,
  volumeOnly: boolean
): number {
  let newlyCompleted = 0;
  for (;;) {
    const pending = db.swapRecommendations.filter(r => r.status === 'pending');
    const pendingActivities = new Set(pending.map(r => r.completedActivityId));
    const pendingWorkouts = new Set(pending.flatMap(r => [r.scheduledWorkoutId, r.proposedSwapWorkoutId]));
    let best: { workout: PlannedWorkout; effort: Effort; result: MatchScore; isNew: boolean } | null = null;

    for (const workout of workouts) {
      const sport = workoutSport(workout);
      if (!sport || (volumeOnly && pendingWorkouts.has(workout.id))) continue;
      const pool = activities.filter(
        a => !a.matchedWorkoutId && !a.matchLocked && isSameSport(a, sport) && !(volumeOnly && pendingActivities.has(a.id))
      );
      if (!pool.length) continue;

      if (workout.status === 'completed' && workout.matchedActivityId) {
        // A run synced after the match, like the second half of a double day, can complete the picture
        const current = activities.filter(a => a.matchedWorkoutId === workout.id);
        if (!current.length) continue;
        const effort = toEffort([...current, ...pool]);
        const result = scoreEffort(effort, workout, physio);
        if (result.score > scoreEffort(toEffort(current), workout, physio).score && (!best || result.score > best.result.score)) {
          best = { workout, effort, result, isNew: false };
        }
        continue;
      }

      // An activity with an open suggestion only counts together with the day's other activities: a second
      // run that day is new information, the same run alone was already judged
      const option = bestDayOption(pool.filter(a => !pendingActivities.has(a.id)), pool, workout, physio);
      if (!option) continue;
      const accepted =
        option.result.score >= SAME_DAY_MATCH || (volumeOnly && option.result.volume >= SAME_DAY_VOLUME_ONLY);
      if (accepted && (!best || option.result.score > best.result.score)) best = { workout, ...option, isNew: true };
    }

    if (!best) return newlyCompleted;
    linkActivities(best.workout, best.effort, best.result, physio);
    if (best.isNew) newlyCompleted++;

    // Open suggestions on this workout or these activities could no longer be accepted
    const used = new Set(best.workout.matchedActivityIds);
    for (const r of db.swapRecommendations) {
      if (
        r.status === 'pending' &&
        (r.scheduledWorkoutId === best.workout.id || r.proposedSwapWorkoutId === best.workout.id || used.has(r.completedActivityId))
      ) {
        r.status = 'dismissed';
      }
    }
  }
}

// After a plan edit: activities on days that now have a fitting workout count toward it. Returns the
// activities newly counted, with their workouts.
export function rematchActivities(db: DatabaseSchema): { activity: StravaActivity; workout: PlannedWorkout }[] {
  const before = new Map(db.activities.map(a => [a.id, a.matchedWorkoutId]));
  runMatchingAndSwapEngine(db);
  const workouts = new Map((db.trainingPlan?.weeks ?? []).flatMap(w => w.workouts).map(w => [w.id, w]));
  return db.activities
    .filter(a => a.matchedWorkoutId && a.matchedWorkoutId !== before.get(a.id))
    .map(a => ({ activity: a, workout: workouts.get(a.matchedWorkoutId!)! }))
    .filter(x => x.workout);
}

// Run matching and recommendation engine over all activities & training plan
export function runMatchingAndSwapEngine(db: DatabaseSchema): {
  matchedCount: number;
  newRecommendationsCount: number;
} {
  if (!db.trainingPlan || !db.trainingPlan.weeks) {
    return { matchedCount: 0, newRecommendationsCount: 0 };
  }
  const plan = db.trainingPlan;
  const physio = readPhysiology(db.athlete);
  const dayFormatter = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });

  let matchedCount = 0;
  let newRecommendationsCount = 0;

  // Process activities sorted by date (newest first)
  const sortedActivities = [...db.activities].sort(
    (a, b) => new Date(b.start_date_local).getTime() - new Date(a.start_date_local).getTime()
  );
  // Only activities inside the plan are matched; swaps stay within the activity's plan week
  const weekOf = (date: string): TrainingWeek | undefined => plan.weeks.find(w => w.startDate <= date && w.endDate >= date);
  const days = new Map<string, StravaActivity[]>();
  for (const act of sortedActivities) {
    const date = activityDate(act);
    if (!weekOf(date)) continue;
    days.set(date, [...(days.get(date) ?? []), act]);
  }
  const matchAllDays = (volumeOnly: boolean) => {
    for (const [date, activities] of days) {
      const dayWorkouts = weekOf(date)!.workouts.filter(w => w.date === date);
      matchedCount += matchDay(db, dayWorkouts, activities, physio, volumeOnly);
    }
  };

  // 1. Same-day matches first, for every day, so a swap never proposes a workout that its own day's
  //    activity is about to complete
  matchAllDays(false);

  // 2. Activities left over may fit a different day's workout in the same week.
  // A workout or activity may be part of at most one open recommendation, otherwise
  // accepting one swap would silently undo another
  const workoutsInPendingSwaps = new Set<string>();
  for (const r of db.swapRecommendations) {
    if (r.status !== 'pending') continue;
    workoutsInPendingSwaps.add(r.proposedSwapWorkoutId);
    workoutsInPendingSwaps.add(r.scheduledWorkoutId);
  }
  // Activities that already had a recommendation (pending, accepted or dismissed) are not re-suggested
  const activitiesWithSwap = new Set(db.swapRecommendations.map(r => r.completedActivityId));

  for (const act of sortedActivities) {
    // Activities counted toward a workout are done with, and so are those the athlete linked themselves
    if (act.matchedWorkoutId || act.matchLocked || activitiesWithSwap.has(act.id)) continue;
    const actDateStr = activityDate(act);
    const week = weekOf(actDateStr);
    if (!week) continue;
    const actDistKm = Number((act.distance / 1000).toFixed(1));
    const actDurMin = Math.round(act.moving_time / 60);

    // The workout this activity replaced: the same sport if one was planned that day
    const dayWorkouts = week.workouts.filter(w => w.date === actDateStr);
    const sameDayWorkout = dayWorkouts.find(w => isSameSport(act, workoutSport(w))) ?? dayWorkouts[0];

    if (sameDayWorkout) {
      // Significant mismatch on the same day (e.g. scheduled 6km easy run, but user ran a 22km long run):
      // check if this activity matches another workout in the same plan week
      if (sameDayWorkout.status === 'completed' || workoutsInPendingSwaps.has(sameDayWorkout.id)) {
        continue;
      }
      const nearbyCandidates = week.workouts.filter(
        w => w.date !== actDateStr && w.status !== 'completed' && !workoutsInPendingSwaps.has(w.id)
      );

      let bestCandidate: PlannedWorkout | null = null;
      let highestCandidateScore = 0;

      for (const cand of nearbyCandidates) {
        const score = calculateWorkoutSimilarity(act, cand, db.athlete);
        if (score >= SWAP_FROM_PLANNED_DAY && score > highestCandidateScore) {
          highestCandidateScore = score;
          bestCandidate = cand;
        }
      }

      // If we found a candidate with strong match (e.g. Long run swapped with recovery)
      if (bestCandidate) {
        const actDateFormatted = dayFormatter.format(new Date(actDateStr));
        const candDateFormatted = dayFormatter.format(new Date(bestCandidate.date));

        const newSwap: SwapRecommendation = {
          id: `swap-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          dateDetected: new Date().toISOString(),
          completedActivityId: act.id,
          completedActivityName: act.name,
          activityDate: actDateStr,
          actualStats: {
            sport: act.type,
            distanceKm: actDistKm,
            durationMin: actDurMin,
            avgPace: formatSpeedToPace(act.average_speed),
            avgHr: act.average_heartrate,
          },
          scheduledDate: actDateStr,
          scheduledWorkoutId: sameDayWorkout.id,
          scheduledWorkoutTitle: sameDayWorkout.title,
          proposedSwapDate: bestCandidate.date,
          proposedSwapWorkoutId: bestCandidate.id,
          proposedSwapWorkoutTitle: bestCandidate.title,
          reason: `You completed a ${actDistKm} km ${act.type} on ${actDateFormatted}, which closely matches the planned "${bestCandidate.title}" (${bestCandidate.targetDistanceKm} km) scheduled for ${candDateFormatted}. On ${actDateFormatted}, you had "${sameDayWorkout.title}" (${sameDayWorkout.targetDistanceKm} km) planned. We recommend swapping these two workout days to protect your recovery and keep your training progression balanced.`,
          status: 'pending',
        };

        db.swapRecommendations.unshift(newSwap);
        workoutsInPendingSwaps.add(sameDayWorkout.id);
        workoutsInPendingSwaps.add(bestCandidate.id);
        activitiesWithSwap.add(act.id);
        newRecommendationsCount++;
      }
    } else {
      // Activity done on a date with no scheduled workout (or rest day)
      // Check if user did an off-day run that matches an upcoming planned workout
      const actDateTime = new Date(actDateStr).getTime();
      const nearbyCandidates = week.workouts.filter(w => {
        if (w.status === 'completed' || workoutsInPendingSwaps.has(w.id)) return false;
        const wTime = new Date(w.date).getTime();
        const dayDiff = Math.abs((wTime - actDateTime) / (1000 * 60 * 60 * 24));
        return dayDiff <= 4;
      });

      let bestCand: PlannedWorkout | null = null;
      let bestScore = 0;
      for (const cand of nearbyCandidates) {
        const score = calculateWorkoutSimilarity(act, cand, db.athlete);
        if (score >= SWAP_FROM_FREE_DAY && score > bestScore) {
          bestScore = score;
          bestCand = cand;
        }
      }

      if (bestCand) {
        const newSwap: SwapRecommendation = {
          id: `swap-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          dateDetected: new Date().toISOString(),
          completedActivityId: act.id,
          completedActivityName: act.name,
          activityDate: actDateStr,
          actualStats: {
            sport: act.type,
            distanceKm: actDistKm,
            durationMin: actDurMin,
            avgPace: formatSpeedToPace(act.average_speed),
            avgHr: act.average_heartrate,
          },
          scheduledDate: actDateStr,
          scheduledWorkoutId: 'none',
          scheduledWorkoutTitle: 'Rest / Unscheduled Day',
          proposedSwapDate: bestCand.date,
          proposedSwapWorkoutId: bestCand.id,
          proposedSwapWorkoutTitle: bestCand.title,
          reason: `You logged ${actDistKm} km on ${dayFormatter.format(new Date(actDateStr))}, matching your planned "${bestCand.title}" (${bestCand.targetDistanceKm} km) on ${dayFormatter.format(new Date(bestCand.date))}. We recommend moving that workout to today and taking rest on ${dayFormatter.format(new Date(bestCand.date))}.`,
          status: 'pending',
        };
        db.swapRecommendations.unshift(newSwap);
        workoutsInPendingSwaps.add(bestCand.id);
        activitiesWithSwap.add(act.id);
        newRecommendationsCount++;
      }
    }
  }

  // 3. The planned amount done on the planned day at a different effort still counts as that workout when
  //    no swap was suggested for it
  matchAllDays(true);

  return { matchedCount, newRecommendationsCount };
}

// Execute a swap in the plan
export function executeWorkoutSwap(db: DatabaseSchema, swapId: string): { success: boolean; message: string } {
  const swap = db.swapRecommendations.find(s => s.id === swapId);
  if (!swap) return { success: false, message: 'Swap recommendation not found' };
  if (swap.status !== 'pending') return { success: false, message: 'This swap recommendation is no longer open' };

  if (!db.trainingPlan) return { success: false, message: 'No active training plan' };

  let scheduledWorkout: PlannedWorkout | null = null;
  let proposedWorkout: PlannedWorkout | null = null;

  for (const week of db.trainingPlan.weeks) {
    for (const wkt of week.workouts) {
      if (wkt.id === swap.scheduledWorkoutId) scheduledWorkout = wkt;
      if (wkt.id === swap.proposedSwapWorkoutId) proposedWorkout = wkt;
    }
  }

  if (!proposedWorkout) {
    return { success: false, message: 'Proposed workout to swap could not be located in plan' };
  }
  if (proposedWorkout.status === 'completed' || scheduledWorkout?.status === 'completed') {
    return { success: false, message: 'One of these workouts is already completed, so they can no longer be swapped' };
  }

  const activity = db.activities.find(a => a.id === swap.completedActivityId);
  const physio = readPhysiology(db.athlete);
  const linkActivity = (workout: PlannedWorkout, act: StravaActivity) => {
    const effort = toEffort([act]);
    linkActivities(workout, effort, scoreEffort(effort, workout, physio), physio);
  };

  if (scheduledWorkout && scheduledWorkout.id !== 'none') {
    // Swap dates of the two workouts
    const tempDate = scheduledWorkout.date;
    scheduledWorkout.date = proposedWorkout.date;
    proposedWorkout.date = tempDate;

    // Proposed workout is now on the activity's date and completed!
    proposedWorkout.status = 'completed';
    if (activity) linkActivity(proposedWorkout, activity);

    // Scheduled workout is now planned for the future swap date
    scheduledWorkout.status = 'planned';
    scheduledWorkout.matchedActivityId = undefined;
    scheduledWorkout.matchedActivityIds = undefined;
    scheduledWorkout.compliance = undefined;
  } else {
    // Shift proposed workout to the activity date
    proposedWorkout.date = swap.activityDate;
    proposedWorkout.status = 'completed';
    if (activity) linkActivity(proposedWorkout, activity);
  }

  swap.status = 'accepted';

  // Close other open recommendations that touch the same workouts or activity
  const touched = new Set([proposedWorkout.id, swap.scheduledWorkoutId]);
  touched.delete('none'); // placeholder for swaps without a scheduled workout
  for (const other of db.swapRecommendations) {
    if (other === swap || other.status !== 'pending') continue;
    if (
      other.completedActivityId === swap.completedActivityId ||
      touched.has(other.proposedSwapWorkoutId) ||
      touched.has(other.scheduledWorkoutId)
    ) {
      other.status = 'dismissed';
    }
  }

  // Sort workouts in each week by date
  for (const week of db.trainingPlan.weeks) {
    week.workouts.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  }

  return {
    success: true,
    message: `Successfully swapped ${proposedWorkout.title} with ${scheduledWorkout?.title || 'Rest Day'}!`,
  };
}
