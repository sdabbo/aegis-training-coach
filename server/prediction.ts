// Race-time prediction with Jack Daniels' VDOT model. Every steady run with heart rate gives an estimate of
// aerobic fitness: the oxygen cost of its pace divided by how hard the heart worked (share of heart-rate
// reserve, which tracks the share of VO2 reserve). Races tagged on Strava count directly. The current value is
// taken over the last 6 weeks; the same calculation for earlier weeks gives the trend.
import { AthleteProfile, DatabaseSchema, Goal, StravaActivity } from './types.js';

const DAY_MS = 86400000;
const WINDOW_DAYS = 42;
const TREND_WEEKS = 26;
const ROAD_RUNS = new Set(['Run', 'VirtualRun']);

export const RACE_METERS: Partial<Record<Goal['eventType'], number>> = {
  '5k': 5000,
  '10k': 10000,
  half_marathon: 21097.5,
  marathon: 42195,
};

// Oxygen cost of running at a speed (ml/kg/min, speed in m/min) and the share of VO2max sustainable for a duration
const oxygenCost = (metersPerMin: number) => -4.6 + 0.182258 * metersPerMin + 0.000104 * metersPerMin ** 2;
const sustainableShare = (minutes: number) =>
  0.8 + 0.1894393 * Math.exp(-0.012778 * minutes) + 0.2989558 * Math.exp(-0.1932605 * minutes);

export function vdotFromRace(meters: number, seconds: number): number {
  const minutes = seconds / 60;
  return oxygenCost(meters / minutes) / sustainableShare(minutes);
}

// Finish time in seconds for a distance at a VDOT
export function raceTimeFor(vdot: number, meters: number): number {
  let fast = (meters / 1000) * 1.5; // minutes
  let slow = (meters / 1000) * 20;
  for (let i = 0; i < 60; i++) {
    const mid = (fast + slow) / 2;
    if (vdotFromRace(meters, mid * 60) > vdot) fast = mid;
    else slow = mid;
  }
  return Math.round(((fast + slow) / 2) * 60);
}

export interface FitnessEstimate {
  date: string;
  activityId: number;
  name: string;
  vdot: number;
  kind: 'race' | 'heart_rate';
}

// One run's estimate, or null when the run says little about fitness (short, hilly, easy, no heart rate)
export function estimateFromRun(run: StravaActivity, athlete: AthleteProfile): FitnessEstimate | null {
  const km = run.distance / 1000;
  const sport = run.sport_type || run.type;
  if (!ROAD_RUNS.has(sport) || km < 3 || run.moving_time < 12 * 60 || run.average_speed <= 0) return null;
  if (run.total_elevation_gain / km > 15) return null;
  const secPerKm = 1000 / run.average_speed;
  // GPS glitches and rides saved as runs
  if (secPerKm < 150 || secPerKm > 540) return null;
  const base = { date: run.start_date_local.slice(0, 10), activityId: run.id, name: run.name };

  if (run.workout_type === 1) {
    return { ...base, vdot: round1(vdotFromRace(run.distance, run.moving_time)), kind: 'race' };
  }

  const rest = athlete.restingHeartRate;
  const max = athlete.maxHeartRate;
  if (!run.average_heartrate || !(rest >= 30 && max - rest >= 40)) return null;
  const reserve = (run.average_heartrate - rest) / (max - rest);
  // Low in the reserve, heart rate says too little about the effort (and errs high); above 95% it isn't steady
  if (reserve < 0.65 || reserve > 0.95) return null;
  const vdot = 3.5 + (oxygenCost(run.average_speed * 60) - 3.5) / reserve;
  return vdot >= 25 && vdot <= 85 ? { ...base, vdot: round1(vdot), kind: 'heart_rate' } : null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export interface CurrentFitness {
  vdot: number;
  basis: 'race' | 'heart_rate';
  confidence: 'low' | 'medium' | 'high';
  runsUsed: number;
  race?: { name: string; date: string; activityId: number };
}

// Fitness over the 6 weeks up to a day: the best recent race, else the median of the heart-rate estimates
export function currentFitness(db: DatabaseSchema, asOf = new Date()): CurrentFitness | null {
  const end = asOf.getTime();
  const from = new Date(end - WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);
  const to = new Date(end).toISOString().slice(0, 10);
  const estimates = db.activities
    .filter(a => {
      const date = a.start_date_local.slice(0, 10);
      return date > from && date <= to;
    })
    .map(a => estimateFromRun(a, db.athlete))
    .filter((e): e is FitnessEstimate => e !== null);

  const races = estimates.filter(e => e.kind === 'race').sort((a, b) => b.vdot - a.vdot);
  if (races.length > 0) {
    const best = races[0];
    return { vdot: best.vdot, basis: 'race', confidence: 'high', runsUsed: estimates.length, race: { name: best.name, date: best.date, activityId: best.activityId } };
  }
  const values = estimates.map(e => e.vdot).sort((a, b) => a - b);
  if (values.length < 2) return null;
  const mid = Math.floor(values.length / 2);
  return {
    vdot: round1(values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2),
    basis: 'heart_rate',
    confidence: values.length >= 6 ? 'medium' : 'low',
    runsUsed: values.length,
  };
}

function parseTargetSeconds(text: string | undefined): number | null {
  const parts = text?.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!parts) return null;
  const seconds = parts[3] !== undefined ? Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3]) : Number(parts[1]) * 60 + Number(parts[2]);
  return seconds > 0 ? seconds : null;
}

// Prediction from speed alone assumes the endurance for the distance; say when recent training doesn't show it yet
function enduranceNote(db: DatabaseSchema, eventType: Goal['eventType'], asOf: Date): string | undefined {
  const needs = eventType === 'marathon' ? { longest: 26, weekly: 40 } : eventType === 'half_marathon' ? { longest: 15, weekly: 25 } : null;
  if (!needs) return undefined;
  const since = (days: number) => new Date(asOf.getTime() - days * DAY_MS).toISOString().slice(0, 10);
  const runs = db.activities.filter(a => (a.sport_type || a.type).includes('Run'));
  const longest = Math.max(0, ...runs.filter(a => a.start_date_local.slice(0, 10) >= since(WINDOW_DAYS)).map(a => a.distance / 1000));
  const weekly = runs.filter(a => a.start_date_local.slice(0, 10) >= since(28)).reduce((sum, a) => sum + a.distance / 1000, 0) / 4;
  if (longest >= needs.longest && weekly >= needs.weekly) return undefined;
  return `Assumes the endurance for the distance: your longest run in the last 6 weeks is ${Math.round(longest)} km and you run ${Math.round(weekly)} km a week. The plan's long runs build the rest.`;
}

export interface GoalPrediction {
  goalId: string;
  title: string;
  distanceKm: number;
  predictedSeconds: number;
  targetSeconds?: number;
  goalVdot?: number;
  // ahead: faster than the target by 2% or more; on_track: within 2%; behind: slower
  status?: 'ahead' | 'on_track' | 'behind';
  enduranceNote?: string;
}

// Threshold pace (seconds per km) at a VDOT: the pace you could race for about an hour
export function thresholdPaceFor(vdot: number): number {
  let short = 5000;
  let long = 30000;
  for (let i = 0; i < 40; i++) {
    const mid = (short + long) / 2;
    if (raceTimeFor(vdot, mid) < 3600) short = mid;
    else long = mid;
  }
  return Math.round(3600 / ((short + long) / 2 / 1000));
}

export interface PredictionReport {
  current: CurrentFitness | null;
  // Threshold pace implied by current fitness, to compare with the athlete's setting
  thresholdPace?: string;
  // Equivalent times at today's fitness
  equivalents: { label: string; seconds: number }[];
  goals: GoalPrediction[];
  // Fitness at the end of each of the last weeks, oldest first
  trend: { weekEnd: string; vdot: number | null }[];
}

export function predictRaces(db: DatabaseSchema, asOf = new Date()): PredictionReport {
  const current = currentFitness(db, asOf);
  const trend: PredictionReport['trend'] = [];
  const sunday = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate() + ((7 - asOf.getDay()) % 7), 12);
  for (let w = TREND_WEEKS - 1; w >= 0; w--) {
    const weekEnd = new Date(sunday.getTime() - w * 7 * DAY_MS);
    const at = weekEnd > asOf ? asOf : weekEnd;
    trend.push({ weekEnd: weekEnd.toISOString().slice(0, 10), vdot: currentFitness(db, at)?.vdot ?? null });
  }

  const today = asOf.toISOString().slice(0, 10);
  const goals: GoalPrediction[] = [];
  if (current) {
    for (const goal of db.goals) {
      const meters = RACE_METERS[goal.eventType];
      if (!meters || goal.targetDate < today) continue;
      const predictedSeconds = raceTimeFor(current.vdot, meters);
      const targetSeconds = parseTargetSeconds(goal.targetTime) ?? undefined;
      const ratio = targetSeconds ? predictedSeconds / targetSeconds : undefined;
      goals.push({
        goalId: goal.id,
        title: goal.title,
        distanceKm: Math.round(meters / 100) / 10,
        predictedSeconds,
        targetSeconds,
        goalVdot: targetSeconds ? round1(vdotFromRace(meters, targetSeconds)) : undefined,
        status: ratio === undefined ? undefined : ratio <= 0.98 ? 'ahead' : ratio <= 1.02 ? 'on_track' : 'behind',
        enduranceNote: enduranceNote(db, goal.eventType, asOf),
      });
    }
  }

  const threshold = current ? thresholdPaceFor(current.vdot) : undefined;
  return {
    current,
    thresholdPace: threshold ? `${Math.floor(threshold / 60)}:${String(threshold % 60).padStart(2, '0')}` : undefined,
    equivalents: current
      ? [
          { label: '5K', seconds: raceTimeFor(current.vdot, 5000) },
          { label: '10K', seconds: raceTimeFor(current.vdot, 10000) },
          { label: 'Half marathon', seconds: raceTimeFor(current.vdot, 21097.5) },
          { label: 'Marathon', seconds: raceTimeFor(current.vdot, 42195) },
        ]
      : [],
    goals,
    trend,
  };
}

export function formatRaceTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.round(seconds % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
