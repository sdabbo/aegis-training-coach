// Training plans for road races from 5 km to the marathon, built in code. The structure follows established
// periodisation (Pfitzinger, Daniels):
// - weekly running builds from what the athlete runs now to a peak that suits the race, the goal time and
//   their history, at most 8-10% a week, with a lighter week after every 3 build weeks (2 for beginners)
// - phases: base (easy volume, hills, strides, steady running), build (lactate threshold and a growing long
//   run), peak (race-specific: marathon pace in long runs and midweek, VO2max to stay sharp), taper
// - the long run grows by about 2 km a week to the race's peak length (32-35 km for a marathon), with
//   several runs of 30 km or more, a medium-long run midweek from 5 runs a week, and at most two quality
//   sessions a week, 48 hours apart, never next to the long run
// - a taper of 3 weeks for the marathon (2 for the half, 1 for 10 km and 5 km) that keeps some pace
// Every session has steps with paces from the athlete's zones (marathon pace from the goal time). The plan
// keeps what each week is meant to be (its blueprint), so a single week can be planned again when days get
// blocked, the athlete wants a lighter week or changes how many days they run, without touching the rest.
import {
  AthleteAssessment,
  DatabaseSchema,
  FixedPeriod,
  Goal,
  PlanBlueprint,
  PlanCheck,
  PlanPreferences,
  PlanSettings,
  PlannedWorkout,
  Session,
  SportType,
  StepIntensity,
  TrainingPlan,
  TrainingWeek,
  WeekSpec,
  WorkoutIntensity,
  WorkoutStep,
} from './types.js';
import { assessAthlete } from './assessment.js';
import { RACE_DISTANCE_KM, fixedDaysInPlan, fixedWorkout, parseDuration, planWindow } from './planGenerator.js';
import { numberedWeeks, weekOneStart } from './planWeeks.js';
import { formatPaceSec, hasTerrainSteps, heartRateZones, stepPaceSec, stepTargets, stepTotals, targetsForStep } from './zones.js';
import { projectPlanLoad } from './load.js';

type Athlete = DatabaseSchema['athlete'];
type RoadEvent = '5k' | '10k' | 'half_marathon' | 'marathon';

const ROAD_EVENTS: RoadEvent[] = ['5k', '10k', 'half_marathon', 'marathon'];
export const engineSupports = (goal: Goal) => (ROAD_EVENTS as string[]).includes(goal.eventType);

const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));

// ---------- Dates ----------

function toYMD(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDays(d: Date, days: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + days);
  return next;
}

// ---------- Event profiles ----------

interface EventProfile {
  distanceKm: number;
  peakLongRunKm: [number, number, number]; // for low, moderate and high peak volume
  longRunShare: number; // the long run's most of the week's running
  mediumLongCapKm: number;
  taper: number[]; // volume of each taper week as a share of the peak, the last being race week
  phaseShares: [number, number]; // base and build shares of the weeks before the taper; the rest is peak
  minStartKm: number;
}

const PROFILES: Record<RoadEvent, EventProfile> = {
  marathon: { distanceKm: 42.195, peakLongRunKm: [30, 32, 34], longRunShare: 0.5, mediumLongCapKm: 22, taper: [0.8, 0.6, 0.4], phaseShares: [0.4, 0.3], minStartKm: 20 },
  half_marathon: { distanceKm: 21.0975, peakLongRunKm: [18, 21, 24], longRunShare: 0.42, mediumLongCapKm: 16, taper: [0.75, 0.5], phaseShares: [0.35, 0.35], minStartKm: 15 },
  '10k': { distanceKm: 10, peakLongRunKm: [14, 16, 18], longRunShare: 0.35, mediumLongCapKm: 13, taper: [0.8, 0.6], phaseShares: [0.35, 0.35], minStartKm: 12 },
  '5k': { distanceKm: 5, peakLongRunKm: [12, 14, 16], longRunShare: 0.33, mediumLongCapKm: 12, taper: [0.65], phaseShares: [0.35, 0.35], minStartKm: 10 },
};

// Peak weekly volume that suits a goal time (km), as in the usual plans for each level
const PEAK_BY_TIME: Record<RoadEvent, [number, number][]> = {
  marathon: [[2.83, 105], [3.0, 95], [3.25, 85], [3.5, 75], [3.75, 68], [4.0, 62], [4.5, 55], [Infinity, 48]],
  half_marathon: [[1.33, 85], [1.42, 75], [1.58, 65], [1.75, 55], [2.0, 45], [Infinity, 38]],
  '10k': [[0.6, 75], [0.67, 65], [0.75, 55], [0.83, 47], [Infinity, 38]],
  '5k': [[0.3, 70], [0.33, 60], [0.37, 50], [0.43, 42], [Infinity, 32]],
};

const PEAK_BY_FOUNDATION: Record<RoadEvent, Record<AthleteAssessment['foundation'], number>> = {
  marathon: { beginner: 48, developing: 55, established: 65, experienced: 80 },
  half_marathon: { beginner: 35, developing: 42, established: 52, experienced: 65 },
  '10k': { beginner: 30, developing: 38, established: 48, experienced: 60 },
  '5k': { beginner: 25, developing: 32, established: 42, experienced: 55 },
};

function goalSeconds(goal: Goal): number | null {
  return goal.targetTime ? parseDuration(goal.targetTime) : null;
}

// Race pace in seconds per km, from the goal time
function goalPaceSec(goal: Goal): number | null {
  const seconds = goalSeconds(goal);
  const km = RACE_DISTANCE_KM[goal.eventType];
  return seconds && km ? seconds / km : null;
}

// ---------- Settings ----------

export interface PlanSuggestion {
  settings: PlanSettings;
  suggestedPeakKm: number;
  recentWeeklyKm: number;
  startWeeklyKm: number;
  totalWeeks: number;
  startDate: string;
  raceDate: string;
  reachable: boolean; // whether the chosen peak can be reached from the current volume in time
}

const LONG_RUN_DAY_BY_NAME: Record<string, number> = Object.fromEntries(WEEKDAY_NAMES.map((name, i) => [name, i]));

function buildRate(assessment: AthleteAssessment): number {
  const rebuilding =
    (assessment.foundation === 'established' || assessment.foundation === 'experienced') &&
    (assessment.currentForm === 'low' || assessment.currentForm === 'detrained');
  return assessment.foundation === 'beginner' ? 0.06 : rebuilding ? 0.12 : 0.09;
}

function startVolume(event: RoadEvent, assessment: AthleteAssessment, peak: number): number {
  const recent = assessment.recentWeeklyRunKm;
  // A strong foundation that has lapsed comes back faster than fitness built from scratch
  const dormantFloor =
    assessment.foundation === 'experienced' || assessment.foundation === 'established' ? 0.45 * assessment.peakWeeklyRunKm : 0;
  const floor = assessment.foundation === 'beginner' ? Math.min(PROFILES[event].minStartKm, 15) : PROFILES[event].minStartKm;
  return Math.round(Math.min(peak, Math.max(recent * 1.05, recent + 2, dormantFloor, floor)));
}

// The peak a progression from `start` reaches by the last week before the taper
function reachablePeak(start: number, buildWeeks: number, rate: number, cycle: number): number {
  let level = start;
  for (let i = 1; i < buildWeeks; i++) {
    if ((i + 1) % cycle === 0) continue;
    level = Math.min(level + 8, Math.max(level * (1 + rate), level + 3));
  }
  return Math.round(level);
}

// From Friday on, the plan starts next Monday; earlier in the week it starts this Monday, from today
function planReference(today: Date): Date {
  const weekday = (today.getDay() + 6) % 7;
  return weekday >= 4 ? addDays(today, 7 - weekday) : today;
}

export function suggestPlan(db: DatabaseSchema, goal: Goal, preferences: PlanPreferences = {}, today = new Date()): PlanSuggestion {
  const event = goal.eventType as RoadEvent;
  const assessment = assessAthlete(db, today);
  const { planStart, totalWeeks } = planWindow(goal, undefined, planReference(today));
  const profile = PROFILES[event];
  const taperWeeks = taperLength(event, totalWeeks);
  const cycle = assessment.foundation === 'beginner' ? 3 : 4;
  const rate = buildRate(assessment);

  const seconds = goalSeconds(goal);
  const byTime = seconds ? PEAK_BY_TIME[event].find(([hours]) => seconds / 3600 <= hours)?.[1] : undefined;
  const byHistory = PEAK_BY_FOUNDATION[event][assessment.foundation];
  // A goal time asks for a certain volume; history says what the athlete's body knows
  let desired = byTime ?? byHistory;
  if (assessment.peakWeeklyRunKm > desired) desired = Math.min(assessment.peakWeeklyRunKm, desired * 1.2);
  if (!byTime && assessment.foundation === 'beginner') desired = Math.min(desired, byHistory);
  const chosen = preferences.settings ?? {};
  const historyRunDays = Math.round(assessment.runDaysPerWeek);
  const defaultRunDays = clamp(historyRunDays || (event === 'marathon' ? 5 : 4), event === 'marathon' ? 4 : 3, 6);
  const runDays = clamp(Math.round(Number(chosen.runDays) || defaultRunDays), 3, 7);
  // More volume needs more days: about 16 km a run at most for marathoners
  const perRunCap = runDays * (EASY_MAX_KM[event] + 1);
  const start0 = startVolume(event, assessment, Infinity);
  const reachableKm = reachablePeak(start0, totalWeeks - taperWeeks, rate, cycle);
  const suggestedPeakKm = Math.max(Math.round(start0), Math.min(Math.round(desired / 5) * 5, Math.floor(reachableKm / 5) * 5, Math.floor(perRunCap / 5) * 5));

  // Only a peak chosen for the plan counts: the goal's old "weekly volume" field was a form default most never set
  const peakWeeklyKm = Math.round(clamp(Number(chosen.peakWeeklyKm) || suggestedPeakKm, 10, 250));
  const longRunDay =
    Number.isInteger(chosen.longRunDay) && chosen.longRunDay! >= 0 && chosen.longRunDay! <= 6
      ? chosen.longRunDay!
      : LONG_RUN_DAY_BY_NAME[assessment.longRunDay ?? 'Sunday'] ?? 6;
  const noRunDays = [...new Set((chosen.noRunDays ?? []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6 && d !== longRunDay))].sort();
  const startWeeklyKm = startVolume(event, assessment, peakWeeklyKm);

  return {
    settings: { runDays: Math.min(runDays, 7 - noRunDays.length), longRunDay, noRunDays, peakWeeklyKm },
    suggestedPeakKm,
    recentWeeklyKm: assessment.recentWeeklyRunKm,
    startWeeklyKm,
    totalWeeks,
    startDate: toYMD(planStart),
    raceDate: goal.targetDate,
    reachable: reachablePeak(startWeeklyKm, totalWeeks - taperWeeks, rate, cycle) >= peakWeeklyKm * 0.95,
  };
}

function taperLength(event: RoadEvent, totalWeeks: number): number {
  const full = PROFILES[event].taper.length;
  return totalWeeks < 6 ? 1 : totalWeeks < 10 ? Math.min(2, full) : full;
}

// ---------- Blueprint ----------

const THRESHOLD_STEPS: [number, number][] = [[3, 8], [4, 8], [3, 10], [2, 15], [4, 10], [1, 25], [3, 12], [1, 30], [2, 20]];
const VO2_STEPS: [number, number][] = [[5, 1], [6, 1], [5, 1.2], [6, 1.2], [4, 1.6]];
const SHORT_VO2_STEPS: [number, number][] = [[6, 0.8], [5, 1], [8, 0.8], [6, 1], [5, 1.2]];

function thresholdSession(index: number, weekMinutes: number): Session {
  // Threshold running at most about 10% of the week's running time
  const cap = clamp(weekMinutes * 0.1, 18, 40);
  for (let i = Math.min(index, THRESHOLD_STEPS.length - 1); i >= 0; i--) {
    const [reps, repMin] = THRESHOLD_STEPS[i];
    if (reps * repMin <= cap) return { type: 'threshold', reps, repMin, recoveryMin: reps > 1 ? 2 : undefined };
  }
  return { type: 'threshold', reps: 3, repMin: 6, recoveryMin: 2 };
}

function vo2Session(steps: [number, number][], index: number, weekKm: number): Session {
  // VO2max running at most about 8% of the week's volume (Daniels), at least a 5 km session's worth
  const cap = Math.max(5, weekKm * 0.08);
  for (let i = Math.min(index, steps.length - 1); i >= 0; i--) {
    const [reps, repKm] = steps[i];
    if (reps * repKm <= cap) return { type: 'intervals', reps, repKm, recoveryMin: repKm >= 1.2 ? 3 : 2.5 };
  }
  return { type: 'intervals', reps: 4, repKm: 0.8, recoveryMin: 2.5 };
}

interface BlueprintInput {
  event: RoadEvent;
  assessment: AthleteAssessment;
  settings: PlanSettings;
  totalWeeks: number;
  raceDayOffset: number | null;
  athlete: Athlete;
  // Re-planning from a week of an existing plan: progress continues from these levels
  continueFrom?: { weekIndex: number; volumeKm: number; longRunKm: number };
}

export function buildBlueprint(input: BlueprintInput): WeekSpec[] {
  const { event, assessment, settings, totalWeeks, raceDayOffset, athlete } = input;
  const profile = PROFILES[event];
  const peak = settings.peakWeeklyKm;
  const taperWeeks = raceDayOffset === null ? 0 : taperLength(event, totalWeeks);
  const buildWeeks = totalWeeks - taperWeeks;
  const cycle = assessment.foundation === 'beginner' ? 3 : 4;
  const rate = buildRate(assessment);
  const [baseShare, buildShare] = profile.phaseShares;
  const baseWeeks = buildWeeks >= 8 ? Math.round(buildWeeks * baseShare) : buildWeeks >= 5 ? 1 : 0;
  const midWeeks = buildWeeks >= 5 ? Math.round(buildWeeks * buildShare) : Math.ceil(buildWeeks / 2);
  const peakLongRun = Math.round(
    Math.min(
      profile.peakLongRunKm[peak < (event === 'marathon' ? 60 : 40) ? 0 : peak < (event === 'marathon' ? 80 : 55) ? 1 : 2],
      // At most about 3 hours (marathon) or 2 hours at easy pace
      ((event === 'marathon' ? 190 : 130) * 60) / stepPaceSec('easy', athlete)
    )
  );
  const easyPace = stepPaceSec('easy', athlete);
  const goalHasMp = event === 'marathon';

  const from = input.continueFrom;
  let level = from ? from.volumeKm : startVolume(event, assessment, peak);
  let longLevel = from
    ? from.longRunKm
    : clamp(Math.round(Math.max(assessment.longestRecentRunKm + 1, level * 0.3)), longFloor(event, level), Math.max(longFloor(event, level), level * profile.longRunShare));
  let maxLevel = level;
  let maxLong = longLevel;
  const longStart = longLevel;
  const rampWeeks = Math.max(3, Math.round(buildWeeks * 0.7));
  let lastWasPeak = false;

  const weeks: WeekSpec[] = [];
  for (let i = 0; i < totalWeeks; i++) {
    if (from && i < from.weekIndex) {
      weeks.push(placeholderWeek());
      continue;
    }
    const phase: WeekSpec['phase'] = i < baseWeeks ? 'Base' : i < baseWeeks + midWeeks ? 'Build' : 'Peak';
    const taperIndex = i - buildWeeks;

    // ---- Taper and race week ----
    if (taperIndex >= 0) {
      const factor = profile.taper[profile.taper.length - taperWeeks + taperIndex];
      const raceWeek = i === totalWeeks - 1;
      const volumeKm = Math.round(maxLevel * factor);
      const quality: Session[] = [];
      let longRun: WeekSpec['longRun'] = null;
      if (raceWeek) {
        quality.push(event === 'marathon' || event === 'half_marathon' ? { type: 'tuneup', reps: event === 'marathon' ? 2 : 3, repKm: event === 'marathon' ? 2 : 1 } : { type: 'tuneup', reps: 4, repKm: event === '10k' ? 1 : 0.4 });
      } else {
        const weeksOut = taperWeeks - 1 - taperIndex; // weeks between this one and race week
        quality.push(weeksOut >= 2 ? vo2Session(event === 'marathon' ? VO2_STEPS : SHORT_VO2_STEPS, 0, volumeKm) : { type: 'threshold', reps: 3, repMin: 8, recoveryMin: 2 });
        if (settings.runDays >= 5) quality.push(goalHasMp ? { type: 'marathon_pace', km: weeksOut >= 2 ? 10 : 8 } : { type: 'race_pace', km: event === 'half_marathon' ? 6 : 4 });
        longRun = { type: 'long', km: Math.round(maxLong * (weeksOut >= 2 ? 0.8 : 0.6)) };
      }
      weeks.push({
        phase: raceWeek ? 'Race Week' : 'Taper',
        focus: raceWeek ? 'Race week: short runs, plenty of rest, then race.' : 'Taper: less running, a little pace to keep the legs sharp.',
        volumeKm,
        longRun,
        mediumLongKm: !raceWeek && settings.runDays >= 5 ? Math.round(Math.min(profile.mediumLongCapKm, maxLong * 0.5)) : 0,
        quality,
        ...(raceWeek && raceDayOffset !== null ? { raceDayOffset } : {}),
      });
      continue;
    }

    // ---- Recovery weeks ----
    const recovery = i > 0 && (i + 1) % cycle === 0 && i < buildWeeks - 1;
    if (recovery) {
      const volumeKm = Math.round(maxLevel * 0.75);
      weeks.push({
        phase: 'Recovery',
        focus: 'Lighter week so the last weeks of training can sink in.',
        volumeKm,
        longRun: { type: 'long', km: Math.round(maxLong * 0.7) },
        mediumLongKm: 0,
        quality: [],
      });
      continue;
    }

    // ---- Build weeks ----
    if (i > 0) level = Math.min(peak, level + 8, Math.max(level * (1 + rate), level + 3));
    level = Math.round(level);
    maxLevel = Math.max(maxLevel, level);
    if (i > 0) {
      // A steady ramp that reaches the peak long run about two thirds of the way to the taper; 3 km steps
      // only to win back distances the athlete has run before
      const ramp = longStart + (peakLongRun - longStart) * Math.min(1, i / rampWeeks);
      const step = longLevel < assessment.longestRunKm - 3 && assessment.foundation !== 'beginner' ? 3 : 2;
      longLevel = Math.min(peakLongRun, longLevel + step, Math.max(longLevel, Math.round(ramp)));
    }
    longLevel = Math.round(Math.min(longLevel, Math.max(longFloor(event, level), level * profile.longRunShare)));
    maxLong = Math.max(maxLong, longLevel);
    // At the peak, every other long run is shorter, so there are a handful of the longest ones, not a dozen
    const fullPeak = longLevel >= peakLongRun - 1;
    const longToday = fullPeak && lastWasPeak ? Math.round(longLevel * 0.85) : longLevel;
    lastWasPeak = fullPeak && !lastWasPeak;

    const weekMinutes = (level * easyPace) / 60;
    const phaseIndex = phase === 'Base' ? i : phase === 'Build' ? i - baseWeeks : i - baseWeeks - midWeeks;
    const quality: Session[] = [];
    let longRun: WeekSpec['longRun'] = { type: 'long', km: longToday };
    const twoQuality = settings.runDays >= 5 || (settings.runDays === 4 && phase === 'Peak');

    if (phase === 'Base') {
      const late = phaseIndex >= baseWeeks / 2;
      if (event === 'marathon' || event === 'half_marathon') {
        quality.push(late ? { type: 'steady', minutes: clamp(20 + phaseIndex * 3, 20, 40) } : { type: 'hills', reps: clamp(6 + phaseIndex, 6, 10), repSec: 60 });
      } else {
        quality.push(late ? { type: 'reps', reps: clamp(8 + phaseIndex, 8, 12), repKm: 0.2, recoveryMin: 1.5 } : { type: 'hills', reps: clamp(6 + phaseIndex, 6, 10), repSec: 60 });
      }
    } else if (phase === 'Build') {
      if (event === '5k') {
        quality.push(vo2Session(SHORT_VO2_STEPS, phaseIndex, level));
        if (twoQuality) quality.push(thresholdSession(phaseIndex, weekMinutes));
      } else {
        quality.push(thresholdSession(phaseIndex, weekMinutes));
        if (twoQuality && phaseIndex % 2 === 1) {
          quality.push(
            event === 'marathon'
              ? { type: 'marathon_pace', km: clamp(8 + phaseIndex, 8, 13) }
              : event === 'half_marathon'
                ? { type: 'steady', minutes: clamp(30 + phaseIndex * 3, 30, 45) }
                : { type: 'hills', reps: 10, repSec: 60 }
          );
        }
      }
      // Marathoners finish every other long run at marathon effort, in the weeks without a marathon-pace run
      const hasPaceRun = quality.some(q => q.type === 'marathon_pace');
      if (event === 'marathon' && phaseIndex % 2 === 0 && phaseIndex > 0 && !hasPaceRun && longToday >= 18) {
        longRun = { type: 'long', km: longToday, finishKm: Math.round(longToday * 0.2) };
      }
    } else {
      // Peak: race-specific work
      const vo2Week = phaseIndex % 2 === 0;
      quality.push(
        vo2Week ? vo2Session(event === 'marathon' || event === 'half_marathon' ? VO2_STEPS : SHORT_VO2_STEPS, phaseIndex, level) : thresholdSession(phaseIndex + 4, weekMinutes)
      );
      if (event === 'marathon') {
        const mpLongRun = phaseIndex % 2 === 1 && longLevel >= 20;
        if (mpLongRun) {
          const km = Math.max(20, Math.round(longLevel * 0.85));
          longRun = { type: 'long', km, mpKm: clamp(Math.round(10 + phaseIndex * 1.5), 10, Math.min(19, km - 6)) };
        } else if (twoQuality) {
          quality.push({ type: 'marathon_pace', km: clamp(Math.round(10 + phaseIndex), 10, 16) });
        }
      } else if (twoQuality) {
        // Race pace at most about 15% of the week
        const cap = Math.max(3, Math.floor(level * 0.15));
        quality.push({ type: 'race_pace', km: Math.min(cap, event === 'half_marathon' ? clamp(6 + phaseIndex, 6, 10) : event === '10k' ? clamp(4 + phaseIndex, 4, 7) : 3) });
        if (event === 'half_marathon' && longToday >= 14 && phaseIndex % 2 === 1) longRun = { type: 'long', km: longToday, finishKm: clamp(Math.round(longToday * 0.25), 3, 6) };
      }
    }

    // A medium-long run midweek from 5 runs a week, about two thirds of the long run
    const mediumLongShare = phase === 'Base' ? (i >= Math.max(1, baseWeeks - 2) ? 0.55 : 0) : 0.65;
    const mediumLongKm = settings.runDays >= 5 && level >= 40 && mediumLongShare ? Math.round(clamp(longLevel * mediumLongShare, 10, profile.mediumLongCapKm)) : 0;
    weeks.push({
      phase,
      focus:
        phase === 'Base'
          ? 'Base: easy volume, hills and strides for strength and form.'
          : phase === 'Build'
            ? event === '5k'
              ? 'Build: VO2max and threshold work, a growing long run.'
              : 'Build: lactate threshold work and a growing long run.'
            : event === 'marathon'
              ? 'Race-specific: marathon pace in long runs and midweek, VO2max to stay sharp.'
              : 'Race-specific: race pace and VO2max, volume at its peak.',
      volumeKm: level,
      longRun,
      mediumLongKm,
      quality,
    });
  }
  return weeks;
}

// The shortest long run worth the name: 12 km for marathoners, less at low volume
function longFloor(event: RoadEvent, weekKm: number): number {
  return Math.min(event === 'marathon' ? 12 : 8, Math.max(6, Math.round(weekKm * 0.4)));
}

// Weeks before the one a re-plan starts from keep their workouts; their spec is never used
function placeholderWeek(): WeekSpec {
  return { phase: 'Build', focus: '', volumeKm: 0, longRun: null, mediumLongKm: 0, quality: [] };
}

// ---------- Sessions ----------

const STRIDE_STEPS = (count: number): WorkoutStep => ({
  repeat: count,
  kind: 'work',
  intensity: 'repetition',
  steps: [
    { kind: 'work', intensity: 'repetition', durationMin: 1 / 3 },
    { kind: 'recovery', intensity: 'recovery', durationMin: 1 },
  ],
});

function step(kind: WorkoutStep['kind'], intensity: StepIntensity, amount: { km?: number; min?: number }, athlete: Athlete, pace?: string): WorkoutStep {
  return {
    kind,
    intensity,
    ...(amount.km ? { distanceKm: round1(amount.km) } : { durationMin: Math.round((amount.min ?? 0) * 10) / 10 }),
    ...stepTargets(intensity, athlete),
    ...(pace ? { targetPace: pace } : {}),
  };
}

// Steps get their targets from the athlete's zones; marathon and race pace come from the goal time
function withTargets(steps: WorkoutStep[], athlete: Athlete): WorkoutStep[] {
  return steps.map(s => (s.repeat && s.steps ? { ...s, steps: withTargets(s.steps, athlete) } : { ...targetsForStep(s, athlete), ...s }));
}

const HR_ZONE_INDEX: Record<StepIntensity, number> = { recovery: 0, easy: 1, marathon: 2, threshold: 3, interval: 4, repetition: 4 };

export interface SessionWorkout {
  title: string;
  workoutType: WorkoutIntensity;
  targetDistanceKm: number;
  targetDurationMin: number;
  targetPace: string;
  targetHrZone: string;
  description: string;
  steps: WorkoutStep[];
  ifTired: string;
  coachNotes?: string;
}

const kmText = (km: number) => `${Number.isInteger(km) ? km : round1(km)} km`;
const repText = (km: number) => (km < 1 ? `${Math.round(km * 1000)} m` : kmText(km));

// A session in full: steps with targets, distance, duration and the text the athlete reads
export function buildSession(session: Session, athlete: Athlete, goal?: Goal, { compact = false } = {}): SessionWorkout {
  const mp = goal?.eventType === 'marathon' ? goalPaceSec(goal) : null;
  const racePace = goal ? goalPaceSec(goal) : null;
  const paceRange = (sec: number | null) => (sec ? `${formatPaceSec(sec - 3)}-${formatPaceSec(sec + 3)}` : undefined);
  const mpPace = paceRange(mp);
  const raceRange = paceRange(racePace);
  // Low-volume weeks get shorter warm-ups and cool-downs, so the session doesn't take the whole week
  const wu = (min = compact ? 10 : 15) => step('warmup', 'easy', { min }, athlete);
  const cd = (min = compact ? 5 : 10) => step('cooldown', 'easy', { min }, athlete);
  let title = '';
  let workoutType: WorkoutIntensity = 'easy';
  let main: StepIntensity = 'easy';
  let description = '';
  let ifTired = '';
  let coachNotes: string | undefined;
  let steps: WorkoutStep[] = [];

  switch (session.type) {
    case 'easy': {
      const strides = session.strides ?? 0;
      const stridesKm = strides ? (strides * 80) / 1000 + (strides * 60) / stepPaceSec('recovery', athlete) : 0;
      steps = [step('steady', 'easy', { km: Math.max(3, session.km - stridesKm) }, athlete), ...(strides ? [STRIDE_STEPS(strides)] : [])];
      title = strides ? 'Easy run with strides' : 'Easy run';
      description = strides
        ? `Relaxed, conversational running, then ${strides} strides: 20 s quick and smooth, not a sprint, with a minute of easy jogging.`
        : 'Relaxed, conversational running. Easy days make the hard days work.';
      ifTired = 'Shorten it to 30 minutes, or rest.';
      break;
    }
    case 'recovery':
      steps = [step('steady', 'recovery', { km: session.km }, athlete)];
      title = 'Recovery run';
      workoutType = 'recovery';
      main = 'recovery';
      description = 'Very easy, slower than feels natural. It only loosens the legs after a hard day.';
      ifTired = 'Rest instead.';
      break;
    case 'long': {
      workoutType = 'long_run';
      if (session.mpKm) {
        const easyStart = Math.max(3, session.km - session.mpKm - 2);
        steps = [step('steady', 'easy', { km: easyStart }, athlete), step('work', 'marathon', { km: session.mpKm }, athlete, mpPace), step('cooldown', 'easy', { km: 2 }, athlete)];
        title = `Long run with ${kmText(session.mpKm)} at marathon pace`;
        main = 'marathon';
        description = `The key marathon session: ${kmText(easyStart)} easy, then ${kmText(session.mpKm)} at marathon pace, then 2 km easy. Practise race fuelling and kit.`;
      } else if (session.finishKm) {
        const effort = goal && goal.eventType !== 'marathon' ? 'steady effort' : 'marathon effort';
        steps = [step('steady', 'easy', { km: session.km - session.finishKm }, athlete), step('work', 'marathon', { km: session.finishKm }, athlete, mpPace)];
        title = `Long run, last ${kmText(session.finishKm)} at ${effort}`;
        description = `Easy for ${kmText(session.km - session.finishKm)}, then pick it up to ${effort} for the last ${kmText(session.finishKm)}, finishing strong but controlled.`;
      } else {
        steps = [step('steady', 'easy', { km: session.km }, athlete)];
        title = 'Long run';
        description = 'Easy and steady. Time on your feet builds the endurance everything else rests on.';
      }
      if (session.km >= 20) coachNotes = 'Take a gel or sports drink every 40-45 minutes, as you plan to on race day.';
      ifTired = `Cut it to ${kmText(Math.round(session.km * 0.7))} easy.`;
      break;
    }
    case 'medium_long':
      steps = [step('steady', 'easy', { km: session.km }, athlete)];
      title = 'Medium-long run';
      workoutType = 'aerobic';
      description = 'A second, shorter long run midweek at easy to steady effort. It builds endurance without the fatigue of another long run.';
      ifTired = `Run ${kmText(Math.round(session.km * 0.6))} easy instead.`;
      break;
    case 'threshold': {
      const recovery = session.recoveryMin ?? 2;
      steps =
        session.reps > 1
          ? [wu(), { repeat: session.reps, kind: 'work', intensity: 'threshold', steps: [step('work', 'threshold', { min: session.repMin }, athlete), step('recovery', 'recovery', { min: recovery }, athlete)] }, cd()]
          : [wu(), step('work', 'threshold', { min: session.repMin }, athlete), cd()];
      title = session.reps > 1 ? `Threshold ${session.reps} × ${session.repMin} min` : `Tempo ${session.repMin} min`;
      workoutType = 'threshold';
      main = 'threshold';
      description = `At threshold: comfortably hard, the pace you could hold for about an hour. ${session.reps > 1 ? `${recovery} min easy jog between.` : 'One steady block.'}`;
      ifTired = 'Run 40 minutes easy instead.';
      break;
    }
    case 'intervals': {
      const recovery = session.recoveryMin ?? 2.5;
      steps = [wu(), STRIDE_STEPS(4), { repeat: session.reps, kind: 'work', intensity: 'interval', steps: [step('work', 'interval', { km: session.repKm }, athlete), step('recovery', 'recovery', { min: recovery }, athlete)] }, cd()];
      title = `Intervals ${session.reps} × ${repText(session.repKm)}`;
      workoutType = 'intervals';
      main = 'interval';
      description = `VO2max work: hard but even, about 5 km race effort. ${recovery} min easy jog between, start the next one when you're breathing calmly.`;
      ifTired = 'Run 40 minutes easy with 6 strides instead.';
      break;
    }
    case 'reps': {
      const recovery = session.recoveryMin ?? 1.5;
      steps = [wu(), { repeat: session.reps, kind: 'work', intensity: 'repetition', steps: [step('work', 'repetition', { km: session.repKm }, athlete), step('recovery', 'recovery', { min: recovery }, athlete)] }, cd()];
      title = `Reps ${session.reps} × ${repText(session.repKm)}`;
      workoutType = 'intervals';
      main = 'repetition';
      description = 'Fast and relaxed for speed and running form, with full recovery between.';
      ifTired = 'Run 40 minutes easy instead.';
      break;
    }
    case 'hills':
      steps = [
        wu(),
        {
          repeat: session.reps,
          kind: 'work',
          intensity: 'repetition',
          steps: [
            { kind: 'work', intensity: 'repetition', durationMin: Math.round((session.repSec / 60) * 10) / 10, terrain: 'uphill' },
            { kind: 'recovery', intensity: 'recovery', durationMin: 2, terrain: 'downhill' },
          ],
        },
        cd(),
      ];
      title = `Hills ${session.reps} × ${session.repSec} s`;
      workoutType = 'intervals';
      main = 'repetition';
      description = `On a steady hill: ${session.reps} × ${session.repSec} s strong uphill with good form, jog back down. Strength for running, with little impact.`;
      ifTired = 'Run 40 minutes easy instead.';
      break;
    case 'steady':
      steps = [wu(), step('work', 'marathon', { min: session.minutes }, athlete, mpPace), cd()];
      title = `Steady ${session.minutes} min`;
      workoutType = 'tempo';
      main = 'marathon';
      description = `${session.minutes} min at steady, marathon effort: faster than easy, still controlled and talkable in short sentences.`;
      ifTired = 'Run 40 minutes easy instead.';
      break;
    case 'marathon_pace':
      steps = [step('warmup', 'easy', { km: 3 }, athlete), step('work', 'marathon', { km: session.km }, athlete, mpPace), step('cooldown', 'easy', { km: 2 }, athlete)];
      title = `Marathon pace ${kmText(session.km)}`;
      workoutType = 'tempo';
      main = 'marathon';
      description = `${kmText(session.km)} at marathon pace${mpPace ? ` (${mpPace} min/km)` : ''}, so the race pace feels familiar and economical.`;
      ifTired = 'Run 45 minutes easy instead.';
      break;
    case 'race_pace':
      steps = [step('warmup', 'easy', { km: 3 }, athlete), step('work', 'threshold', { km: session.km }, athlete, raceRange), step('cooldown', 'easy', { km: 2 }, athlete)];
      title = `Race pace ${kmText(session.km)}`;
      workoutType = 'tempo';
      main = 'threshold';
      description = `${kmText(session.km)} at goal race pace${raceRange ? ` (${raceRange} min/km)` : ''}: learn the rhythm you want on race day.`;
      ifTired = 'Run 40 minutes easy instead.';
      break;
    case 'tuneup': {
      const pace = goal?.eventType === 'marathon' ? mpPace : raceRange;
      const intensity: StepIntensity = goal?.eventType === 'marathon' ? 'marathon' : 'threshold';
      steps = [
        step('warmup', 'easy', { km: 3 }, athlete),
        { repeat: session.reps, kind: 'work', intensity, steps: [step('work', intensity, { km: session.repKm }, athlete, pace), step('recovery', 'recovery', { min: 3 }, athlete)] },
        step('cooldown', 'easy', { km: 2 }, athlete),
      ];
      title = `Race-week tune-up ${session.reps} × ${repText(session.repKm)}`;
      workoutType = 'tempo';
      main = intensity;
      description = 'A few short blocks at race pace to stay sharp. It should feel easy; the work is done.';
      ifTired = 'Run 30 minutes easy instead.';
      break;
    }
    case 'shakeout':
      steps = [step('steady', 'easy', { min: session.minutes }, athlete), STRIDE_STEPS(4)];
      title = 'Shakeout';
      workoutType = 'recovery';
      description = 'A short, easy jog with a few strides to loosen up before race day.';
      ifTired = 'Rest instead.';
      break;
  }

  steps = withTargets(steps, athlete);
  const totals = stepTotals(steps, athlete);
  const targets = stepTargets(main, athlete);
  // Hill sessions go by effort (see targetsForStep)
  const mainPace = hasTerrainSteps(steps) ? undefined : main === 'marathon' && mpPace ? mpPace : targets.targetPace;
  return {
    title,
    workoutType,
    targetDistanceKm: round1(totals.km),
    targetDurationMin: Math.round(totals.minutes),
    targetPace: mainPace ? `${mainPace} min/km` : '',
    targetHrZone: hasTerrainSteps(steps) ? '' : heartRateZones(athlete)[HR_ZONE_INDEX[main]] ?? '',
    description,
    steps,
    ifTired,
    ...(coachNotes ? { coachNotes } : {}),
  };
}

// ---------- Rendering a week ----------

type Role = 'long' | 'q1' | 'q2' | 'medium_long' | 'easy' | 'recovery';

// Preferred days for each role, as days after the long run (0 = long-run day). Hard days never sit next to
// each other or to the long run.
const ROLE_OFFSETS: Record<Exclude<Role, 'long'>, number[]> = {
  q1: [2, 3],
  q2: [4, 5],
  medium_long: [3, 4, 5, 2],
  recovery: [1],
  // Spread out: with 4 runs Sunday, Tuesday, Thursday and Saturday rather than three days in a row
  easy: [4, 6, 3, 5, 1, 2],
};

export interface DayContext {
  date: string;
  blocked?: FixedPeriod;
  keep?: PlannedWorkout; // a past or completed day that stays as it is
  beforePlan?: boolean; // the plan's first week starts mid-week
}

interface RenderInput {
  spec: WeekSpec;
  settings: PlanSettings;
  days: DayContext[]; // Monday to Sunday
  weekNumber: number;
  athlete: Athlete;
  goal: Goal;
  db: DatabaseSchema;
  volumeFactor?: number;
}

const EASY_MAX_KM: Record<RoadEvent, number> = { marathon: 16, half_marathon: 13, '10k': 12, '5k': 10 };

export function renderWeek(input: RenderInput): PlannedWorkout[] {
  const { spec, settings, days, weekNumber, athlete, goal, db } = input;
  const event = goal.eventType as RoadEvent;
  // Days away or in another sport take their share of the week's running with them (the athlete's usual
  // days without running don't: the plan is built around those)
  const daysOff = input.days.filter(d => d.beforePlan || d.blocked).length;
  const factor = (input.volumeFactor ?? 1) * ((7 - daysOff) / 7);
  const free = (d: number) => !days[d].keep && !days[d].blocked && !days[d].beforePlan && !settings.noRunDays.includes(d);
  // A first week that starts mid-week gets its share of the volume, and no hard session in the first days
  const openDays = days.filter(d => !d.beforePlan).length;
  const partialFactor = openDays / 7;
  const roles: (Role | null)[] = new Array(7).fill(null);
  const hard = new Set<number>();
  const neighbours = (d: number) => [d - 1, d + 1].filter(x => x >= 0 && x <= 6);
  const nextToHard = (d: number) => neighbours(d).some(x => hard.has(x));
  const keptRuns = days.filter(d => d.keep && d.keep.sport === 'Run').length;
  // Fewer free days than run days: fewer runs, and the ones left are the most important
  const runCount = Math.max(0, Math.min(settings.runDays - keptRuns, [0, 1, 2, 3, 4, 5, 6].filter(free).length));

  const workouts: (PlannedWorkout | null)[] = new Array(7).fill(null);
  const make = (d: number, w: Omit<PlannedWorkout, 'id' | 'date' | 'status'>): PlannedWorkout => ({ id: `wkt-${weekNumber}-${d + 1}`, date: days[d].date, status: 'planned', ...w });
  const compact = spec.volumeKm * factor < 35;
  const sessionAt = (d: number, session: Session) => {
    const built = buildSession(session, athlete, goal, { compact });
    workouts[d] = make(d, { sport: 'Run', ...built });
  };

  // ---- Race week: the days are planned back from race day ----
  if (spec.raceDayOffset !== undefined) {
    const race = spec.raceDayOffset;
    const raceKm = RACE_DISTANCE_KM[goal.eventType] ?? PROFILES[event].distanceKm;
    const seconds = goalSeconds(goal);
    const pace = seconds ? formatPaceSec(seconds / raceKm) : undefined;
    const raceIntensity: StepIntensity = event === 'marathon' ? 'marathon' : event === 'half_marathon' ? 'threshold' : 'interval';
    workouts[race] = make(race, {
      title: goal.title,
      sport: 'Run',
      workoutType: 'race_pace',
      targetDistanceKm: round1(raceKm),
      targetDurationMin: seconds ? Math.round(seconds / 60) : Math.round((raceKm * stepPaceSec(raceIntensity, athlete)) / 60),
      targetPace: pace ? `${pace} min/km` : '',
      targetHrZone: '',
      description: raceDescription(event),
      coachNotes: event === 'marathon' || event === 'half_marathon' ? 'Carbohydrate: 60-90 g an hour, a gel every 30-45 minutes from minute 30. Nothing new on race day.' : 'Warm up 10-15 minutes with a few strides. Nothing new on race day.',
      steps: [{ kind: 'steady', intensity: raceIntensity, distanceKm: round1(raceKm), ...(pace ? { targetPace: pace } : stepTargets(raceIntensity, athlete)) }],
    });
    const plan: [number, Session | 'rest'][] = [
      [race - 5, spec.quality[0] ?? { type: 'easy', km: 8 }],
      [race - 3, { type: 'easy', km: event === 'marathon' ? 8 : 6, strides: 4 }],
      [race - 1, { type: 'shakeout', minutes: 20 }],
      [race - 6, { type: 'easy', km: event === 'marathon' ? 10 : 7 }],
      [race - 4, { type: 'easy', km: 6 }],
    ];
    let left = Math.max(0, runCount - 1);
    for (const [d, session] of plan) {
      if (d < 0 || left <= 0 || !free(d) || session === 'rest') continue;
      sessionAt(d, session);
      left--;
    }
  } else {
    // ---- The long run first, then the key sessions, then the easy days ----
    const longDay = [0, -1, 1, -2, 2].map(o => settings.longRunDay + o).find(d => d >= 0 && d <= 6 && free(d));
    const longKm = spec.longRun ? spec.longRun.km * Math.sqrt(factor) : 0;
    const assigned: { d: number; role: Role; session?: Session }[] = [];
    const place = (role: Role, offsets: number[], session?: Session, avoidHard = false) => {
      if (assigned.length >= runCount) return false;
      const anchor = longDay ?? settings.longRunDay;
      for (const o of offsets) {
        const d = anchor + o <= 6 ? anchor + o : anchor + o - 7;
        if (d < 0 || d > 6 || roles[d] || !free(d)) continue;
        // Also across the week boundary: a Sunday long run is next to Monday
        if (avoidHard && (nextToHard(d) || (longDay !== undefined && ((d - longDay + 7) % 7 === 1 || (longDay - d + 7) % 7 === 1)))) continue;
        roles[d] = role;
        if (role === 'long' || role === 'q1' || role === 'q2') hard.add(d);
        assigned.push({ d, role, session });
        return true;
      }
      return false;
    };
    if (longDay !== undefined && spec.longRun && runCount > 0) {
      roles[longDay] = 'long';
      hard.add(longDay);
      assigned.push({ d: longDay, role: 'long', session: { ...spec.longRun, km: Math.round(longKm) } });
    }
    const freeDays = [0, 1, 2, 3, 4, 5, 6].filter(free).length;
    const [q1, q2] = spec.quality;
    if (q1 && freeDays >= 3 && partialFactor > 0.5) place('q1', [...ROLE_OFFSETS.q1, 1, 4, 5], q1, true);
    if (q2 && freeDays >= 4 && runCount >= 4 && partialFactor === 1) place('q2', [...ROLE_OFFSETS.q2, 3], q2, true);
    const mediumLongKm = Math.round(spec.mediumLongKm * factor);
    if (mediumLongKm >= 8) place('medium_long', ROLE_OFFSETS.medium_long, { type: 'medium_long', km: mediumLongKm }, false);
    // The day after the long run is a recovery day when the athlete runs 6 or 7 days
    if (runCount >= 6) place('recovery', ROLE_OFFSETS.recovery);
    while (assigned.length < runCount && place('easy', ROLE_OFFSETS.easy)) {
      /* fills the remaining run days */
    }

    // ---- Easy days share what's left of the week's volume ----
    const kmOf = (a: { session?: Session }) => (a.session ? buildSession(a.session, athlete, goal, { compact }).targetDistanceKm : 0);
    const keptKm = days.reduce((sum, d) => sum + (d.keep?.sport === 'Run' ? d.keep.targetDistanceKm : 0), 0);
    const target = spec.volumeKm * factor - keptKm;
    const minEasy = clamp(Math.round(spec.volumeKm * factor * 0.12), 4, event === 'marathon' ? 6 : 5);
    const fillers = () => assigned.filter(a => !a.session);
    const fixedKm = () => assigned.reduce((sum, a) => sum + kmOf(a), 0);
    const toEasy = (a: { role: Role; session?: Session }) => {
      a.role = 'easy';
      a.session = undefined;
    };
    // The key sessions must leave room for the easy days: the medium-long run gives way first, then the
    // second quality session
    const ml = assigned.find(a => a.role === 'medium_long');
    if (ml?.session?.type === 'medium_long' && fixedKm() + fillers().length * minEasy > target) {
      const room = Math.floor(target - (fixedKm() - kmOf(ml)) - fillers().length * minEasy);
      if (room >= 10) ml.session = { type: 'medium_long', km: Math.min(ml.session.km, room) };
      else toEasy(ml);
    }
    // In the taper the second session stays (marathon pace keeps the legs sharp); an easy day goes instead
    const second = assigned.find(a => a.role === 'q2');
    if (second && spec.phase !== 'Taper' && fixedKm() + fillers().length * minEasy > target + 2) toEasy(second);
    // Still too little left for every easy day: the least important ones become rest days
    while (fillers().length > 0 && (target - fixedKm()) / fillers().length < minEasy - 0.5) {
      const drop = fillers()[fillers().length - 1];
      roles[drop.d] = null;
      assigned.splice(assigned.indexOf(drop), 1);
    }
    const easyDays = fillers();
    const stridesDays = new Set(
      easyDays
        .filter(f => f.role === 'easy')
        .slice(0, spec.phase === 'Base' && easyDays.length >= 3 ? 2 : 1)
        .map(f => f.d)
    );
    // Whole kilometres that add up to what's left
    const easyMax = EASY_MAX_KM[event];
    const left = Math.max(0, target - fixedKm());
    const share = easyDays.length ? left / easyDays.length : 0;
    const base = Math.floor(share);
    let extra = Math.round(left - base * easyDays.length);
    for (const a of assigned) {
      if (a.session) {
        sessionAt(a.d, a.session);
        continue;
      }
      const cap = a.role === 'recovery' ? 8 : easyMax;
      let km = base;
      if (extra > 0 && km < cap) {
        km++;
        extra--;
      }
      km = clamp(km, minEasy, cap);
      sessionAt(a.d, a.role === 'recovery' ? { type: 'recovery', km } : { type: 'easy', km, strides: stridesDays.has(a.d) ? 6 : undefined });
    }
  }

  // ---- Everything else: kept days, blocked days, rest ----
  return days.map((day, d) => {
    if (day.keep) return day.keep;
    if (day.beforePlan) {
      return make(d, { title: 'Before the plan', sport: 'Rest', workoutType: 'rest', targetDistanceKm: 0, targetDurationMin: 0, targetPace: '-', targetHrZone: 'Rest', description: 'The plan starts later this week. Run as you like.' });
    }
    if (day.blocked) {
      const planned = fixedWorkout(db, day.blocked);
      return make(d, {
        title: planned.title,
        sport: planned.sport as SportType,
        workoutType: planned.workoutType as WorkoutIntensity,
        targetDistanceKm: planned.targetDistanceKm,
        targetDurationMin: planned.targetDurationMin,
        targetPace: planned.sport === 'Rest' ? '-' : '',
        targetHrZone: planned.sport === 'Rest' ? 'Rest' : heartRateZones(athlete)[1] ?? '',
        description: planned.description,
        ...(planned.coachNotes ? { coachNotes: planned.coachNotes } : {}),
      });
    }
    if (workouts[d]) return workouts[d]!;
    const afterRace = spec.raceDayOffset !== undefined && d > spec.raceDayOffset;
    return make(d, {
      title: afterRace ? 'Recover' : 'Rest',
      sport: 'Rest',
      workoutType: 'rest',
      targetDistanceKm: 0,
      targetDurationMin: 0,
      targetPace: '-',
      targetHrZone: 'Rest',
      description: afterRace ? 'Recover from the race: rest, walk, eat and sleep well. Easy running again after a few days.' : 'Rest day. Light mobility or a walk is fine.',
    });
  });
}

function raceDescription(event: RoadEvent): string {
  if (event === 'marathon') return 'Race day. Start 5-10 s/km slower than goal pace for the first 5 km, settle into goal pace, and run the last 10 km with what you have left.';
  if (event === 'half_marathon') return 'Race day. Even pace from the start, controlled for the first 5 km, then hold and push the last 5 km.';
  return 'Race day. Warm up well, start controlled for the first kilometre, then race.';
}

// ---------- Plans ----------

function weekDays(plan: { startDate: string }, weekIndex: number, blocked: Map<string, FixedPeriod>, keep?: (date: string) => PlannedWorkout | undefined): DayContext[] {
  const start = new Date(`${plan.startDate}T12:00:00`);
  return Array.from({ length: 7 }, (_, d) => {
    const date = toYMD(addDays(start, weekIndex * 7 + d));
    return { date, blocked: blocked.get(date), keep: keep?.(date) };
  });
}

function toTrainingWeek(spec: WeekSpec, weekIndex: number, planStart: string, workouts: PlannedWorkout[]): TrainingWeek {
  const start = new Date(`${planStart}T12:00:00`);
  return {
    weekNumber: weekIndex + 1,
    startDate: toYMD(addDays(start, weekIndex * 7)),
    endDate: toYMD(addDays(start, weekIndex * 7 + 6)),
    phase: spec.phase,
    focus: spec.focus,
    targetVolumeKm: round1(workouts.filter(w => w.sport === 'Run' && w.workoutType !== 'race_pace').reduce((sum, w) => sum + w.targetDistanceKm, 0)),
    workouts,
  };
}

// 3:30 for a marathon, 48:00 for a 10 km
function goalTimeLabel(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const sec = Math.round(seconds % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}${sec ? `:${String(sec).padStart(2, '0')}` : ''}` : `${m}:${String(sec).padStart(2, '0')}`;
}

const EVENT_NAMES: Record<RoadEvent, string> = { marathon: 'marathon', half_marathon: 'half marathon', '10k': '10 km', '5k': '5 km' };

export function buildEnginePlan(db: DatabaseSchema, goal: Goal, preferences: PlanPreferences = {}, today = new Date()): TrainingPlan {
  if (!engineSupports(goal)) throw new Error(`Plans for ${goal.eventType} are not built by the plan engine.`);
  const event = goal.eventType as RoadEvent;
  const { planStart, totalWeeks, race } = planWindow(goal, undefined, planReference(today));
  if (!race) throw new Error('The race date has passed. Set a new race date for the goal first.');
  const todayStr = toYMD(today);
  const assessment = assessAthlete(db, today);
  const suggestion = suggestPlan(db, goal, preferences, today);
  const settings = suggestion.settings;
  const blueprintWeeks = buildBlueprint({ event, assessment, settings, totalWeeks, raceDayOffset: race.dayOffset, athlete: db.athlete });
  const startDate = toYMD(planStart);
  const blocked = fixedDaysInPlan(preferences.fixedPeriods, planStart, totalWeeks);

  const weeks = blueprintWeeks.map((spec, i) => {
    const days = weekDays({ startDate }, i, blocked).map(d => (d.date < todayStr ? { ...d, beforePlan: true, blocked: undefined } : d));
    return toTrainingWeek(spec, i, startDate, renderWeek({ spec, settings, days, weekNumber: i + 1, athlete: db.athlete, goal, db }));
  });
  const seconds = goalSeconds(goal);
  const plan: TrainingPlan = {
    id: `plan-${Date.now()}`,
    goalId: goal.id,
    goalTitle: goal.title,
    title: `${totalWeeks} weeks to ${seconds ? `a ${goalTimeLabel(seconds)} ` : 'the '}${EVENT_NAMES[event]}`,
    startDate,
    endDate: toYMD(addDays(planStart, totalWeeks * 7 - 1)),
    createdAt: new Date().toISOString(),
    weeks,
    preferences: { ...preferences, settings },
    assessment,
    blueprint: { version: 1, settings, weeks: blueprintWeeks },
  };
  plan.checks = planChecks(db, plan, goal, suggestion);
  return plan;
}

// ---------- Changing an engine plan ----------

const todayYMD = (now = new Date()) => toYMD(now);

// Past days and completed workouts stay as they are; a re-plan redoes the open days of the weeks it touches
function keepFn(plan: TrainingPlan, now: Date) {
  const today = todayYMD(now);
  const byDate = new Map(plan.weeks.flatMap(w => w.workouts).map(w => [w.date, w]));
  return (date: string) => {
    const w = byDate.get(date);
    return w && (date < today || w.status === 'completed') ? w : undefined;
  };
}

// Plans the given weeks again from their blueprint: blocked days, run days and the long-run day as they are
// now, optionally with less or more running. Past and completed days stay.
export function replanWeeks(
  db: DatabaseSchema,
  plan: TrainingPlan,
  goal: Goal,
  weekNumbers: number[],
  options: { volumeFactor?: number; settings?: PlanSettings } = {},
  now = new Date()
): number[] {
  if (!plan.blueprint) throw new Error('This plan was written by the AI, so single weeks cannot be re-planned in code.');
  const settings = options.settings ?? plan.blueprint.settings;
  // Dates count from week 1; a lead-in week before it (see planWeeks.ts) isn't part of the blueprint
  const anchor = { startDate: weekOneStart(plan) };
  const blocked = fixedDaysInPlan(plan.preferences?.fixedPeriods, new Date(`${anchor.startDate}T12:00:00`), numberedWeeks(plan).length);
  const keep = keepFn(plan, now);
  const changed: number[] = [];
  for (const n of [...new Set(weekNumbers)].sort((a, b) => a - b)) {
    const index = n - 1;
    const spec = plan.blueprint.weeks[index];
    const position = plan.weeks.findIndex(w => w.weekNumber === n);
    const week = plan.weeks[position];
    if (!spec || !week || week.endDate < todayYMD(now)) continue;
    const workouts = renderWeek({
      spec,
      settings,
      days: weekDays(anchor, index, blocked, keep),
      weekNumber: n,
      athlete: db.athlete,
      goal,
      db,
      volumeFactor: options.volumeFactor,
    });
    plan.weeks[position] = { ...toTrainingWeek(spec, index, anchor.startDate, workouts), focus: options.volumeFactor && options.volumeFactor < 1 ? `${spec.focus} Lighter than planned.` : spec.focus };
    changed.push(n);
  }
  return changed;
}

// New settings (run days, long-run day, days without running, peak volume) for the rest of the plan. The
// weeks from the current one are planned again; volume continues from where the plan is now.
export function changePlanSettings(db: DatabaseSchema, plan: TrainingPlan, goal: Goal, changes: Partial<PlanSettings>, now = new Date()): number[] {
  if (!plan.blueprint) throw new Error('This plan was written by the AI. Build a new plan to change its settings.');
  const event = goal.eventType as RoadEvent;
  const current = plan.blueprint.settings;
  const settings: PlanSettings = {
    runDays: clamp(Math.round(changes.runDays ?? current.runDays), 3, 7),
    longRunDay: changes.longRunDay !== undefined ? clamp(Math.round(changes.longRunDay), 0, 6) : current.longRunDay,
    noRunDays: changes.noRunDays ? [...new Set(changes.noRunDays.filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : current.noRunDays,
    peakWeeklyKm: changes.peakWeeklyKm ? clamp(Math.round(changes.peakWeeklyKm), 10, 250) : current.peakWeeklyKm,
  };
  settings.noRunDays = settings.noRunDays.filter(d => d !== settings.longRunDay);
  settings.runDays = Math.min(settings.runDays, 7 - settings.noRunDays.length);

  const today = todayYMD(now);
  const weeks = numberedWeeks(plan);
  const fromIndex = Math.max(0, weeks.findIndex(w => w.endDate >= today));
  // The peak only changes the weeks ahead: they build on the current week's level
  if (changes.peakWeeklyKm && changes.peakWeeklyKm !== current.peakWeeklyKm) {
    const previous = plan.blueprint.weeks.slice(0, fromIndex + 1).filter(w => w.phase !== 'Recovery' && w.volumeKm > 0);
    const base = previous[previous.length - 1] ?? plan.blueprint.weeks[fromIndex];
    const race = plan.blueprint.weeks[plan.blueprint.weeks.length - 1]?.raceDayOffset ?? null;
    const rebuilt = buildBlueprint({
      event,
      assessment: plan.assessment ?? assessAthlete(db, now),
      settings,
      totalWeeks: weeks.length,
      raceDayOffset: race,
      athlete: db.athlete,
      continueFrom: { weekIndex: fromIndex + 1, volumeKm: Math.min(base.volumeKm, settings.peakWeeklyKm), longRunKm: base.longRun?.km ?? 12 },
    });
    plan.blueprint.weeks = plan.blueprint.weeks.map((w, i) => (i > fromIndex ? rebuilt[i] : w));
  } else {
    // Run days change which sessions fit; the volumes stay
    const race = plan.blueprint.weeks[plan.blueprint.weeks.length - 1]?.raceDayOffset ?? null;
    const rebuilt = buildBlueprint({ event, assessment: plan.assessment ?? assessAthlete(db, now), settings, totalWeeks: weeks.length, raceDayOffset: race, athlete: db.athlete });
    plan.blueprint.weeks = plan.blueprint.weeks.map((w, i) => (i >= fromIndex ? { ...rebuilt[i], volumeKm: w.volumeKm, longRun: w.longRun && rebuilt[i].longRun ? { ...rebuilt[i].longRun!, km: w.longRun.km } : rebuilt[i].longRun } : w));
  }
  plan.blueprint.settings = settings;
  plan.preferences = { ...plan.preferences, settings };
  return replanWeeks(db, plan, goal, weeks.slice(fromIndex).map(w => w.weekNumber), { settings }, now);
}

// ---------- Checks ----------

function planChecks(db: DatabaseSchema, plan: TrainingPlan, goal: Goal, suggestion: PlanSuggestion): PlanCheck[] {
  const blueprint = plan.blueprint!;
  const settings = blueprint.settings;
  const event = goal.eventType as RoadEvent;
  const volumes = plan.weeks.map(w => w.targetVolumeKm);
  const peakWeek = volumes.indexOf(Math.max(...volumes));
  const longRuns = plan.weeks.map(w => Math.max(0, ...w.workouts.filter(x => x.workoutType === 'long_run').map(x => x.targetDistanceKm)));
  const peakLong = Math.max(...longRuns);
  const longOver30 = longRuns.filter(km => km >= 29.5).length;
  const mpLongRuns = plan.weeks.flatMap(w => w.workouts).filter(w => w.workoutType === 'long_run' && /marathon pace/.test(w.title)).length;
  const taper = plan.weeks.filter(w => w.phase === 'Taper' || w.phase === 'Race Week').length;
  const recoveryWeeks = plan.weeks.filter(w => w.phase === 'Recovery').length;
  const checks: PlanCheck[] = [
    {
      rule: `Builds from ${Math.round(suggestion.recentWeeklyKm)} km a week now to a peak of ${Math.round(volumes[peakWeek])} km in week ${peakWeek + 1}`,
      status: suggestion.reachable ? 'ok' : 'warning',
      detail: suggestion.reachable
        ? `At most 8-10% more each week, on ${settings.runDays} runs a week.`
        : `A peak of ${settings.peakWeeklyKm} km can't be reached safely from your current running in ${plan.weeks.length} weeks, so the plan stops lower.`,
    },
    {
      rule: `Long run up to ${Math.round(peakLong)} km${event === 'marathon' ? `, ${longOver30} of 30 km or more` : ''}`,
      status: 'ok',
      detail: `Grows about 2 km a week on ${WEEKDAY_NAMES[settings.longRunDay]}s${mpLongRuns ? `; ${mpLongRuns} long run${mpLongRuns === 1 ? '' : 's'} with a marathon-pace block` : ''}.`,
    },
    { rule: `${recoveryWeeks} lighter recovery weeks`, status: 'ok', detail: 'About 25% less running every 4th week (every 3rd for beginners).' },
    { rule: 'At most 2 quality sessions a week, 48 hours apart', status: 'ok', detail: 'Never the day before or after the long run.' },
    { rule: `${taper}-week taper into race day`, status: 'ok', detail: 'Volume drops, some race pace stays so the legs stay sharp.' },
  ];
  if (!goal.targetTime) checks.push({ rule: 'No target time', status: 'warning', detail: 'Marathon and race pace come from your threshold pace. Add a target time to the goal for race-pace targets.' });
  // Fitness ramp and race-day form from the training-load model
  const projection = projectPlanLoad(db, plan);
  const raceWeek = plan.weeks[plan.weeks.length - 1];
  const raceDate = raceWeek.workouts.find(w => w.workoutType === 'race_pace')?.date;
  const raceDay = raceDate ? projection.find(p => p.date === raceDate) : undefined;
  if (raceDay) {
    const value = Math.round(raceDay.tsb);
    checks.push({
      rule: 'Race-day form',
      status: value >= 0 ? 'ok' : 'warning',
      detail: `Projected ${value >= 0 ? '+' : ''}${value}${value >= 0 ? ': fresh for the race.' : ': you may start the race tired.'}`,
    });
  }
  return checks;
}
