// The athlete's starting point for a plan, worked out in code from Strava history: running background
// (foundation), how much of it is there now (current form), habits such as the long-run day, and fitness.
import { AthleteAssessment, DatabaseSchema, StravaActivity } from './types.js';
import { loadSummary } from './load.js';

const DAY_MS = 86400000;
const RUNS = new Set(['Run', 'TrailRun', 'VirtualRun']);
// Endurance sports that build the aerobic base alongside running
const CROSS_TRAINING = new Set(['Ride', 'GravelRide', 'MountainBikeRide', 'VirtualRide', 'Swim', 'Hike', 'NordicSki', 'BackcountrySki', 'Snowshoe', 'Rowing']);
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const sportOf = (a: StravaActivity) => a.sport_type || a.type;
const localDate = (a: StravaActivity) => new Date(a.start_date_local.replace(/Z$/, ''));
const round1 = (n: number) => Math.round(n * 10) / 10;

function mondayOf(d: Date): Date {
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday;
}

// Running km per Monday-to-Sunday week, oldest first, for the `weeks` full weeks before this one
function weeklyRunKm(runs: StravaActivity[], weeks: number, today: Date): number[] {
  const thisMonday = mondayOf(today).getTime();
  const totals = new Array(weeks).fill(0);
  for (const run of runs) {
    const index = weeks - Math.ceil((thisMonday - mondayOf(localDate(run)).getTime()) / (7 * DAY_MS));
    if (index >= 0 && index < weeks) totals[index] += run.distance / 1000;
  }
  return totals;
}

// The weekday with most long runs in the last half year, if there is a clear habit
function inferLongRunDay(runs: StravaActivity[], today: Date): string | undefined {
  const recent = runs.filter(r => today.getTime() - localDate(r).getTime() <= 182 * DAY_MS);
  if (recent.length < 6) return undefined;
  const distances = recent.map(r => r.distance).sort((a, b) => a - b);
  const median = distances[Math.floor(distances.length / 2)];
  const long = recent.filter(r => r.distance >= Math.max(12000, median * 1.4));
  if (long.length < 4) return undefined;
  const counts = new Array(7).fill(0);
  for (const r of long) counts[localDate(r).getDay()]++;
  const best = counts.indexOf(Math.max(...counts));
  return counts[best] >= Math.max(3, long.length * 0.4) ? WEEKDAYS[best] : undefined;
}

export function assessAthlete(db: DatabaseSchema, today = new Date()): AthleteAssessment {
  const runs = db.activities.filter(a => RUNS.has(sportOf(a)));
  const twoYears = weeklyRunKm(runs, 104, today);
  const recent4 = twoYears.slice(-4);
  const recentWeeklyRunKm = round1(recent4.reduce((sum, km) => sum + km, 0) / 4);
  const peakWeeklyRunKm = Math.round(Math.max(0, ...twoYears));
  const within = (a: StravaActivity, days: number) => today.getTime() - localDate(a).getTime() <= days * DAY_MS;
  const longestRunKm = round1(Math.max(0, ...runs.filter(r => within(r, 730)).map(r => r.distance / 1000)));
  const longestRecentRunKm = round1(Math.max(0, ...runs.filter(r => within(r, 42)).map(r => r.distance / 1000)));

  const runDays = new Set(runs.filter(r => within(r, 56)).map(r => r.start_date_local.slice(0, 10)));
  const runDaysPerWeek = round1(runDays.size / 8);
  const crossHours = db.activities.filter(a => CROSS_TRAINING.has(sportOf(a)) && within(a, 28)).reduce((sum, a) => sum + a.moving_time / 3600, 0);
  const crossTrainingHoursPerWeek = round1(crossHours / 4);

  const foundation: AthleteAssessment['foundation'] =
    peakWeeklyRunKm >= 60 || longestRunKm >= 30
      ? 'experienced'
      : peakWeeklyRunKm >= 35 || longestRunKm >= 18
        ? 'established'
        : peakWeeklyRunKm >= 15 || longestRunKm >= 10
          ? 'developing'
          : 'beginner';
  // Current running against the athlete's own best weeks
  const share = peakWeeklyRunKm > 0 ? recentWeeklyRunKm / peakWeeklyRunKm : 0;
  const currentForm: AthleteAssessment['currentForm'] =
    share >= 0.7 ? 'high' : share >= 0.45 ? 'moderate' : share >= 0.2 ? 'low' : 'detrained';
  const longRunDay = inferLongRunDay(runs, today);
  const fitness = loadSummary(db, today).fitness;

  const summary = [
    `${foundation[0].toUpperCase()}${foundation.slice(1)} runner: up to ${peakWeeklyRunKm} km a week and a longest run of ${longestRunKm} km in the last two years.`,
    `Current form is ${currentForm}: ${recentWeeklyRunKm} km a week over the last 4 weeks on about ${runDaysPerWeek} run days a week, longest recent run ${longestRecentRunKm} km.`,
    crossTrainingHoursPerWeek >= 1 ? `Also ${crossTrainingHoursPerWeek} h a week of other endurance sports.` : '',
    longRunDay ? `Long runs are usually on ${longRunDay}.` : '',
    `Fitness (CTL) ${fitness}.`,
  ]
    .filter(Boolean)
    .join(' ');

  return {
    foundation,
    currentForm,
    recentWeeklyRunKm,
    peakWeeklyRunKm,
    longestRunKm,
    longestRecentRunKm,
    runDaysPerWeek,
    crossTrainingHoursPerWeek,
    longRunDay,
    fitness,
    summary,
  };
}
