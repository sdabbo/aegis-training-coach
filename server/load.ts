// Training load computed in code from Strava activities: a load score per session, and from it fitness
// (CTL, 42-day average), fatigue (ATL, 7-day average) and form (TSB = fitness - fatigue).
//
// Session load is heart-rate based TSS: hours x intensity^2 x 100, so an hour at threshold scores 100.
// Intensity is the share of heart-rate reserve used, relative to threshold heart rate. Runs without heart rate
// use pace against threshold pace; other sessions without heart rate get a typical intensity for the sport.
import { AthleteProfile, DatabaseSchema, PlannedWorkout, StravaActivity, TrainingPlan, WorkoutIntensity } from './types.js';
import { parsePace } from './zones.js';

export const CTL_DAYS = 42;
export const ATL_DAYS = 7;
const DAY_MS = 86400000;
const MAX_SESSION_LOAD = 600;
// Long enough for a 42-day average to settle before the period that is shown
const WARMUP_DAYS = 180;

// Threshold heart rate as a share of heart-rate reserve (about 89-90% of max for most athletes)
const THRESHOLD_HRR = 0.88;

const TYPICAL_INTENSITY: Record<string, number> = {
  Run: 0.75,
  TrailRun: 0.75,
  VirtualRun: 0.75,
  Ride: 0.65,
  GravelRide: 0.65,
  MountainBikeRide: 0.7,
  VirtualRide: 0.7,
  EBikeRide: 0.45,
  Swim: 0.7,
  Hike: 0.6,
  Walk: 0.45,
  NordicSki: 0.72,
  BackcountrySki: 0.68,
  AlpineSki: 0.5,
  Snowshoe: 0.62,
  RockClimbing: 0.55,
  WeightTraining: 0.6,
  Workout: 0.6,
};

// Average intensity of a whole planned session (warm-up and recoveries included)
export const PLANNED_INTENSITY: Record<WorkoutIntensity, number> = {
  rest: 0,
  recovery: 0.6,
  easy: 0.68,
  aerobic: 0.75,
  long_run: 0.72,
  tempo: 0.84,
  threshold: 0.86,
  intervals: 0.86,
  race_pace: 0.82,
  cross: 0.62,
};

const toYMD = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 12);
const sportOf = (a: StravaActivity) => a.sport_type || a.type;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export function thresholdHeartRate(athlete: AthleteProfile): number {
  return Math.round(athlete.restingHeartRate + THRESHOLD_HRR * (athlete.maxHeartRate - athlete.restingHeartRate));
}

export function sessionIntensity(activity: StravaActivity, athlete: AthleteProfile): number {
  const reserveToThreshold = thresholdHeartRate(athlete) - athlete.restingHeartRate;
  if (activity.average_heartrate && reserveToThreshold > 0) {
    return clamp((activity.average_heartrate - athlete.restingHeartRate) / reserveToThreshold, 0.3, 1.15);
  }
  const threshold = parsePace(athlete.thresholdPaceMinKm);
  if (sportOf(activity).includes('Run') && threshold && activity.average_speed > 0) {
    const pace = 1000 / activity.average_speed;
    return clamp(threshold / pace, 0.4, 1.1);
  }
  return TYPICAL_INTENSITY[sportOf(activity)] ?? 0.6;
}

export function activityLoad(activity: StravaActivity, athlete: AthleteProfile): number {
  const hours = activity.moving_time / 3600;
  const intensity = sessionIntensity(activity, athlete);
  return Math.min(MAX_SESSION_LOAD, Math.round(hours * intensity * intensity * 100));
}

export function plannedLoad(workout: Pick<PlannedWorkout, 'workoutType' | 'targetDurationMin' | 'sport'>): number {
  if (workout.workoutType === 'rest' || workout.sport === 'Rest') return 0;
  const intensity = PLANNED_INTENSITY[workout.workoutType] ?? 0.68;
  return Math.round((workout.targetDurationMin / 60) * intensity * intensity * 100);
}

export function dailyLoads(activities: StravaActivity[], athlete: AthleteProfile): Map<string, number> {
  const byDay = new Map<string, number>();
  for (const a of activities) {
    const day = a.start_date_local.slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + activityLoad(a, athlete));
  }
  return byDay;
}

export interface LoadPoint {
  date: string;
  load: number; // that day's total
  ctl: number; // fitness after the day
  atl: number; // fatigue after the day
  tsb: number; // form going into the day: yesterday's fitness minus fatigue
  planned?: boolean; // projected from the plan rather than done
}

// Runs the 42- and 7-day averages over consecutive days, starting from a fitness and fatigue level
function runAverages(days: { date: string; load: number; planned?: boolean }[], start = { ctl: 0, atl: 0 }): LoadPoint[] {
  let { ctl, atl } = start;
  return days.map(({ date, load, planned }) => {
    const tsb = ctl - atl;
    ctl += (load - ctl) / CTL_DAYS;
    atl += (load - atl) / ATL_DAYS;
    return { date, load, ctl: round1(ctl), atl: round1(atl), tsb: round1(tsb), ...(planned ? { planned } : {}) };
  });
}

const round1 = (n: number) => Math.round(n * 10) / 10;

// Fitness, fatigue and form for every day up to and including today
export function loadHistory(db: DatabaseSchema, days = 120, today = new Date()): LoadPoint[] {
  const loads = dailyLoads(db.activities, db.athlete);
  const start = addDays(today, -(days + WARMUP_DAYS - 1));
  const series = Array.from({ length: days + WARMUP_DAYS }, (_, i) => {
    const date = toYMD(addDays(start, i));
    return { date, load: loads.get(date) ?? 0 };
  });
  return runAverages(series).slice(-days);
}

export interface LoadSummary {
  fitness: number; // CTL
  fatigue: number; // ATL
  form: number; // TSB
  fitnessChange7d: number; // ramp rate
  load7d: number;
  avgWeeklyLoad28d: number;
  heartRateCoverage: number; // share of the last 6 weeks' sessions with heart rate, 0-1
}

export function loadSummary(db: DatabaseSchema, today = new Date()): LoadSummary {
  const history = loadHistory(db, 29, today);
  const last = history[history.length - 1];
  const weekAgo = history[history.length - 8];
  const recent = db.activities.filter(a => today.getTime() - new Date(a.start_date).getTime() <= CTL_DAYS * DAY_MS);
  return {
    fitness: last.ctl,
    fatigue: last.atl,
    form: round1(last.ctl - last.atl),
    fitnessChange7d: round1(last.ctl - weekAgo.ctl),
    load7d: history.slice(-7).reduce((sum, p) => sum + p.load, 0),
    avgWeeklyLoad28d: Math.round(history.slice(-28).reduce((sum, p) => sum + p.load, 0) / 4),
    heartRateCoverage: recent.length ? round1(recent.filter(a => a.average_heartrate).length / recent.length) : 0,
  };
}

// The plan's expected effect: actual load until today, planned load after. Days already done keep their
// real load, so the projection updates as the athlete trains.
export function projectPlanLoad(db: DatabaseSchema, plan: TrainingPlan, today = new Date()): LoadPoint[] {
  const todayYMD = toYMD(today);
  const history = loadHistory(db, 1, addDays(today, -1));
  const start = history.length ? { ctl: history[0].ctl, atl: history[0].atl } : { ctl: 0, atl: 0 };
  const planned = new Map<string, number>();
  for (const week of plan.weeks) {
    for (const w of week.workouts) planned.set(w.date, (planned.get(w.date) ?? 0) + plannedLoad(w));
  }
  const actual = dailyLoads(db.activities, db.athlete);
  const end = plan.endDate;
  const days: { date: string; load: number; planned?: boolean }[] = [];
  for (let d = today; toYMD(d) <= end; d = addDays(d, 1)) {
    const date = toYMD(d);
    // Today counts what is done, or the plan if nothing is recorded yet
    const done = actual.get(date);
    if (date === todayYMD && done) days.push({ date, load: done });
    else days.push({ date, load: planned.get(date) ?? 0, planned: true });
  }
  return runAverages(days, start);
}
