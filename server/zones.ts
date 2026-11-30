// Heart-rate and pace zones derived from the athlete profile, plus profile estimates from Strava history.
import { AthleteProfile, StepIntensity, StravaActivity, TrainingPlan, WorkoutStep } from './types.js';

// "4:45" or "4:45 /km" → seconds per km
export function parsePace(text: string | undefined): number | null {
  const match = text?.match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const seconds = Number(match[1]) * 60 + Number(match[2]);
  return seconds > 0 ? seconds : null;
}

export function formatPaceSec(secPerKm: number): string {
  const rounded = Math.round(secPerKm);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, '0')}`;
}

// Karvonen zones: percentages of heart-rate reserve on top of resting heart rate
const HR_ZONES: [string, number, number][] = [
  ['Zone 1 (recovery)', 0.5, 0.6],
  ['Zone 2 (easy)', 0.6, 0.7],
  ['Zone 3 (steady)', 0.7, 0.8],
  ['Zone 4 (threshold)', 0.8, 0.9],
  ['Zone 5 (VO2max)', 0.9, 1.0],
];

export function heartRateZones(athlete: AthleteProfile): string[] {
  const reserve = athlete.maxHeartRate - athlete.restingHeartRate;
  return HR_ZONES.map(
    ([name, low, high]) =>
      `${name}: ${Math.round(athlete.restingHeartRate + reserve * low)}-${Math.round(athlete.restingHeartRate + reserve * high)} bpm`
  );
}

// Training paces as offsets from threshold pace (seconds per km), following the usual Daniels-style spacing
const PACE_OFFSETS: [string, number, number][] = [
  ['Recovery', 75, 105],
  ['Easy', 50, 80],
  ['Long run', 40, 70],
  ['Marathon pace', 12, 22],
  ['Threshold / tempo', -5, 5],
  ['Intervals (VO2max)', -25, -15],
  ['Repetitions / strides', -40, -30],
];

export function paceZones(athlete: AthleteProfile): string[] {
  const threshold = parsePace(athlete.thresholdPaceMinKm);
  if (!threshold) return [];
  return PACE_OFFSETS.map(
    ([name, fast, slow]) => `${name}: ${formatPaceSec(threshold + fast)}-${formatPaceSec(threshold + slow)} min/km`
  );
}

// ---------- Workout steps ----------

// Each step intensity maps to a pace zone (offsets from threshold, as above) and a heart-rate zone
const STEP_ZONES: Record<StepIntensity, { pace: [number, number]; hr?: [number, number] }> = {
  recovery: { pace: [75, 105], hr: [0.5, 0.6] },
  easy: { pace: [50, 80], hr: [0.6, 0.7] },
  marathon: { pace: [12, 22], hr: [0.7, 0.8] },
  threshold: { pace: [-5, 5], hr: [0.8, 0.9] },
  interval: { pace: [-25, -15], hr: [0.9, 1.0] },
  // Short and fast: heart rate lags too much to be a useful target
  repetition: { pace: [-40, -30] },
};

export const STEP_INTENSITIES = Object.keys(STEP_ZONES) as StepIntensity[];

export function stepTargets(intensity: StepIntensity, athlete: AthleteProfile): { targetPace?: string; targetHr?: string } {
  const zone = STEP_ZONES[intensity];
  const threshold = parsePace(athlete.thresholdPaceMinKm);
  const reserve = athlete.maxHeartRate - athlete.restingHeartRate;
  return {
    targetPace: threshold ? `${formatPaceSec(threshold + zone.pace[0])}-${formatPaceSec(threshold + zone.pace[1])}` : undefined,
    targetHr: zone.hr
      ? `${Math.round(athlete.restingHeartRate + reserve * zone.hr[0])}-${Math.round(athlete.restingHeartRate + reserve * zone.hr[1])} bpm`
      : undefined,
  };
}

// Targets for a step. Hill reps go by effort: a flat-road pace means nothing on a climb, and heart rate lags
// behind a minute-long rep, so steps on a hill get none.
export function targetsForStep(step: Pick<WorkoutStep, 'intensity' | 'terrain'>, athlete: AthleteProfile): { targetPace?: string; targetHr?: string } {
  return step.terrain ? {} : stepTargets(step.intensity, athlete);
}

export const hasTerrainSteps = (steps: WorkoutStep[] | undefined): boolean =>
  Boolean(steps?.some(s => s.terrain || hasTerrainSteps(s.steps)));

// Hill sessions from before steps had a terrain: their reps and jogs down lose the flat-road targets, and the
// session its heart-rate zone
export function markHillSessions(plan: TrainingPlan | null): number {
  let changed = 0;
  for (const workout of plan?.weeks.flatMap(w => w.workouts) ?? []) {
    if (workout.sport !== 'Run' || !/^Hills \d+ × \d+ s$/.test(workout.title) || hasTerrainSteps(workout.steps)) continue;
    for (const set of workout.steps?.filter(s => s.repeat && s.steps) ?? []) {
      for (const step of set.steps!) {
        if (step.kind !== 'work' && step.kind !== 'recovery') continue;
        step.terrain = step.kind === 'work' ? 'uphill' : 'downhill';
        delete step.targetPace;
        delete step.targetHr;
      }
    }
    if (hasTerrainSteps(workout.steps)) {
      workout.targetPace = '';
      workout.targetHrZone = '';
      changed++;
    }
  }
  return changed;
}

// Middle of the step's pace zone in seconds per km, for turning distances into durations
export function stepPaceSec(intensity: StepIntensity, athlete: AthleteProfile): number {
  const threshold = parsePace(athlete.thresholdPaceMinKm) ?? 300;
  const [fast, slow] = STEP_ZONES[intensity].pace;
  return threshold + (fast + slow) / 2;
}

const KINDS = new Set(['warmup', 'work', 'recovery', 'cooldown', 'steady']);
const MAX_REPEAT = 30;

// Checks steps from the model and adds targets from the athlete's zones. Invalid steps are dropped;
// returns undefined when nothing usable is left.
export function normalizeSteps(raw: unknown, athlete: AthleteProfile, depth = 0): WorkoutStep[] | undefined {
  if (!Array.isArray(raw) || depth > 1) return undefined;
  const steps: WorkoutStep[] = [];
  for (const item of raw as any[]) {
    if (!item || typeof item !== 'object') continue;
    const repeat = Number(item.repeat);
    if (Number.isInteger(repeat) && repeat > 1 && Array.isArray(item.steps)) {
      const inner = normalizeSteps(item.steps, athlete, depth + 1);
      if (inner) steps.push({ kind: 'work', intensity: inner[0].intensity, repeat: Math.min(repeat, MAX_REPEAT), steps: inner });
      continue;
    }
    const intensity = STEP_INTENSITIES.includes(item.intensity) ? (item.intensity as StepIntensity) : undefined;
    const durationMin = Number(item.durationMin) > 0 ? Math.round(Number(item.durationMin) * 10) / 10 : undefined;
    const distanceKm = Number(item.distanceKm) > 0 ? Math.round(Number(item.distanceKm) * 100) / 100 : undefined;
    if (!intensity || (!durationMin && !distanceKm)) continue;
    steps.push({
      kind: KINDS.has(item.kind) ? item.kind : 'work',
      intensity,
      ...(distanceKm ? { distanceKm } : { durationMin }),
      ...stepTargets(intensity, athlete),
    });
  }
  return steps.length ? steps : undefined;
}

// Total minutes and kilometers of a session's steps
export function stepTotals(steps: WorkoutStep[], athlete: AthleteProfile): { minutes: number; km: number; hardMinutes: number } {
  let minutes = 0;
  let km = 0;
  let hardMinutes = 0;
  for (const step of steps) {
    if (step.repeat && step.steps) {
      const inner = stepTotals(step.steps, athlete);
      minutes += inner.minutes * step.repeat;
      km += inner.km * step.repeat;
      hardMinutes += inner.hardMinutes * step.repeat;
      continue;
    }
    const pace = stepPaceSec(step.intensity, athlete);
    const stepMinutes = step.durationMin ?? ((step.distanceKm ?? 0) * pace) / 60;
    const stepKm = step.distanceKm ?? ((step.durationMin ?? 0) * 60) / pace;
    minutes += stepMinutes;
    km += stepKm;
    if (['threshold', 'interval', 'repetition', 'marathon'].includes(step.intensity)) hardMinutes += stepMinutes;
  }
  return { minutes, km, hardMinutes };
}

const RUN_TYPES = new Set(['Run', 'VirtualRun']);
const DAY_MS = 86400000;

export interface ProfileEstimate {
  maxHeartRate?: number;
  thresholdPaceMinKm?: string;
  basis: string[];
}

// Estimates from recent Strava activities. Resting heart rate can't be derived from activities.
export function estimateProfileFromActivities(activities: StravaActivity[], now = new Date()): ProfileEstimate {
  const estimate: ProfileEstimate = { basis: [] };
  const since = (days: number) => activities.filter(a => now.getTime() - new Date(a.start_date).getTime() <= days * DAY_MS);

  // Second-highest max HR of the last year, so a single sensor spike doesn't set the value
  const maxRates = since(365)
    .map(a => a.max_heartrate)
    .filter((hr): hr is number => typeof hr === 'number' && hr >= 140 && hr <= 225)
    .sort((a, b) => b - a);
  if (maxRates.length >= 5) {
    estimate.maxHeartRate = Math.round(maxRates[1]);
    estimate.basis.push(`max heart rate from ${maxRates.length} activities in the last year`);
  }

  // Threshold pace ≈ pace you could hold for about an hour. Project each flat road run of the last
  // six months to a one-hour effort with Riegel's formula and take the fastest.
  let bestThreshold: number | null = null;
  let runsUsed = 0;
  for (const run of since(180)) {
    const km = run.distance / 1000;
    const isRoadRun = RUN_TYPES.has(run.sport_type || run.type);
    if (!isRoadRun || km < 3 || km > 25 || run.moving_time < 12 * 60) continue;
    if (run.total_elevation_gain / km > 15) continue;
    runsUsed++;
    const oneHourKm = km * Math.pow(3600 / run.moving_time, 1 / 1.06);
    const pace = 3600 / oneHourKm;
    if (bestThreshold === null || pace < bestThreshold) bestThreshold = pace;
  }
  if (bestThreshold !== null && bestThreshold >= 170 && bestThreshold <= 480) {
    estimate.thresholdPaceMinKm = formatPaceSec(bestThreshold);
    estimate.basis.push(`threshold pace from your fastest of ${runsUsed} flat runs in the last 6 months`);
  }
  return estimate;
}
