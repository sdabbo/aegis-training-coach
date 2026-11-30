// Training-plan rules, checked and enforced in code rather than trusted to the model. The numbers follow
// endurance-coaching practice as documented in endurance-coach-skill (MIT, (c) 2025 Felix Rieseberg,
// (c) 2025-2026 Shiva Prasad), reference/periodization.md and reference/load-management.md:
// - weekly volume +5-10% (beginners) to +10-15% (rebuilding a strong foundation)
// - a recovery week after 2-3 build weeks with 30-40% less volume and no threshold or interval work
// - the long run grows by at most 2-3 km a week; marathon peak long run 28-35 km
// - at least 48 h between quality sessions, VO2max intervals at most once a week, easy day after the long run
// - taper by event (marathon 14-21 days) to a race-day form (TSB) of about +10 to +20
import { AthleteAssessment, Goal, PlanCheck, StepIntensity, WorkoutStep } from './types.js';
import { stepPaceSec, stepTargets, stepTotals } from './zones.js';
import type { AthleteProfile } from './types.js';

export interface PlanRules {
  runFocused: boolean; // running event: volume and long-run rules apply
  maxWeeklyIncrease: number; // share of the previous highest week
  minWeeklyStepKm: number; // a rise always allowed, so very low volumes can grow
  buildWeeksBeforeRecovery: number; // 3 for 3:1, 2 for 2:1
  recoveryFactor: number; // recovery week volume and long run, as share of the build level
  firstWeekMaxKm: number;
  firstLongRunMaxKm: number;
  maxLongRunIncreaseKm: number;
  peakLongRunKm: number;
  maxLongRunMinutes: number;
  peakWeeklyKm: number;
  longRunMaxShare: number; // of the week's running
  taperFactors: number[]; // share of peak volume per taper week, the last one being race week
  maxQualityPerWeek: number; // tempo, threshold, intervals, race pace (not counting the long run)
  maxIntervalsPerWeek: number;
  raceDayForm: [number, number];
  maxFitnessRampPerWeek: number;
}

const RUN_EVENTS: Goal['eventType'][] = ['5k', '10k', 'half_marathon', 'marathon', 'ultra', 'custom'];

const PEAK_LONG_RUN_KM: Partial<Record<Goal['eventType'], number>> = {
  '5k': 14,
  '10k': 18,
  half_marathon: 22,
  marathon: 34,
  ultra: 42,
  triathlon_70_3: 21,
  custom: 24,
};

const DEFAULT_PEAK_WEEKLY_KM: Partial<Record<Goal['eventType'], number>> = {
  '5k': 40,
  '10k': 45,
  half_marathon: 50,
  marathon: 60,
  ultra: 70,
  custom: 45,
};

// Taper weeks including race week, and their volume as a share of the peak week
const TAPER: Record<Goal['eventType'], number[]> = {
  '5k': [0.6],
  '10k': [0.6],
  half_marathon: [0.7, 0.5],
  marathon: [0.75, 0.6, 0.45],
  ultra: [0.75, 0.6, 0.45],
  triathlon_70_3: [0.65, 0.5],
  gran_fondo: [0.65, 0.5],
  custom: [0.7, 0.5],
};

const RACE_DAY_FORM: Record<Goal['eventType'], [number, number]> = {
  '5k': [0, 10],
  '10k': [5, 15],
  half_marathon: [5, 15],
  marathon: [10, 20],
  ultra: [10, 25],
  triathlon_70_3: [10, 20],
  gran_fondo: [5, 20],
  custom: [5, 20],
};

export function planRules(goal: Goal, assessment: AthleteAssessment, totalWeeks: number, athlete: AthleteProfile): PlanRules {
  const { foundation, currentForm } = assessment;
  // A strong foundation that has lapsed comes back faster than fitness built from scratch
  const rebuilding = (foundation === 'established' || foundation === 'experienced') && (currentForm === 'low' || currentForm === 'detrained');
  const maxWeeklyIncrease = foundation === 'beginner' ? 0.07 : rebuilding ? 0.15 : 0.1;
  const dormantFloor = rebuilding ? 0.45 * assessment.peakWeeklyRunKm : foundation === 'developing' ? 0.3 * assessment.peakWeeklyRunKm : 0;

  const peakWeeklyKm = Math.round(
    goal.targetWeeklyVolumeKm ? goal.targetWeeklyVolumeKm * 1.05 : Math.max(assessment.peakWeeklyRunKm, DEFAULT_PEAK_WEEKLY_KM[goal.eventType] ?? 45)
  );
  const firstWeekMaxKm = Math.round(
    Math.min(peakWeeklyKm, Math.max(assessment.recentWeeklyRunKm * 1.25, assessment.recentWeeklyRunKm + 3, dormantFloor, 8))
  );
  const peakLongRunKm = PEAK_LONG_RUN_KM[goal.eventType] ?? 24;
  const firstLongRunMaxKm = Math.min(
    peakLongRunKm,
    Math.max(assessment.longestRecentRunKm + 2, foundation === 'established' || foundation === 'experienced' ? 12 : 8)
  );

  // Short plans get a shorter taper
  const fullTaper = TAPER[goal.eventType];
  const taperWeeks = totalWeeks < 6 ? 1 : totalWeeks < 10 ? Math.min(2, fullTaper.length) : fullTaper.length;
  const taperFactors = fullTaper.slice(fullTaper.length - taperWeeks);

  // Long runs are capped at 4 hours at easy pace
  const easyPace = stepPaceSec('easy', athlete);
  const maxLongRunMinutes = 240;

  return {
    runFocused: RUN_EVENTS.includes(goal.eventType),
    maxWeeklyIncrease,
    minWeeklyStepKm: foundation === 'beginner' ? 2 : 3,
    buildWeeksBeforeRecovery: foundation === 'beginner' ? 2 : 3,
    recoveryFactor: 0.7,
    firstWeekMaxKm,
    firstLongRunMaxKm: Math.round(Math.min(firstLongRunMaxKm, (maxLongRunMinutes * 60) / easyPace)),
    maxLongRunIncreaseKm: 3,
    peakLongRunKm: Math.round(Math.min(peakLongRunKm, (maxLongRunMinutes * 60) / easyPace)),
    maxLongRunMinutes,
    peakWeeklyKm,
    // Marathoners on moderate volume need long runs that are a big part of the week
    longRunMaxShare: goal.eventType === 'marathon' || goal.eventType === 'ultra' ? 0.55 : 0.5,
    taperFactors,
    maxQualityPerWeek: 2,
    maxIntervalsPerWeek: 1,
    raceDayForm: RACE_DAY_FORM[goal.eventType],
    maxFitnessRampPerWeek: foundation === 'beginner' ? 4 : foundation === 'developing' ? 6 : foundation === 'established' ? 7 : 8,
  };
}

// ---------- Outline ----------

export interface OutlineWeek {
  weekNumber: number;
  phase: string;
  focus: string;
  targetVolumeKm: number; // running km, not counting the race itself
  longRunKm: number;
  runDays: number;
  keySessions: string;
  events?: string;
}

const listWeeks = (weeks: number[]) => (weeks.length === 1 ? `week ${weeks[0]}` : `weeks ${weeks.join(', ')}`);

// Caps the outline's volumes so the plan builds steadily from where the athlete is now, includes recovery
// weeks and tapers into the race. Only lowers numbers; weeks the model planned lower (for example a ski
// holiday) stay as they are and don't reset the progression.
export function enforceOutline(outline: OutlineWeek[], rules: PlanRules, hasRace: boolean): { outline: OutlineWeek[]; checks: PlanCheck[] } {
  const weeks = outline.map(w => ({ ...w }));
  const fixed = { volume: [] as number[], recovery: [] as number[], long: [] as number[], taper: [] as number[] };
  const taperStart = hasRace ? weeks.length - rules.taperFactors.length : weeks.length;

  let buildLevel = 0; // highest build week so far
  let longLevel = 0;
  let buildStreak = 0;
  let peakVolume = 0;
  let peakLong = 0;

  weeks.forEach((week, i) => {
    if (!rules.runFocused) return;
    const n = week.weekNumber;

    if (i >= taperStart) {
      const factor = rules.taperFactors[i - taperStart];
      const isRaceWeek = i === weeks.length - 1;
      const volumeCap = Math.round(Math.max(peakVolume, buildLevel) * factor);
      const longCap = Math.round(Math.max(peakLong, longLevel) * (isRaceWeek ? 0.4 : factor));
      if (week.targetVolumeKm > volumeCap || week.longRunKm > longCap) fixed.taper.push(n);
      week.targetVolumeKm = Math.min(week.targetVolumeKm, volumeCap);
      week.longRunKm = Math.min(week.longRunKm, longCap);
      week.phase = isRaceWeek ? 'Race Week' : 'Taper';
      return;
    }

    // A recovery week is due after this many build weeks, unless the taper starts next
    const due = buildStreak >= rules.buildWeeksBeforeRecovery && (!hasRace || i + 1 < taperStart);
    const recovery = i > 0 && (week.phase === 'Recovery' || due);
    if (recovery) {
      if (week.phase !== 'Recovery') fixed.recovery.push(n);
      week.phase = 'Recovery';
      const volumeCap = Math.round(buildLevel * rules.recoveryFactor);
      const longCap = Math.round(longLevel * rules.recoveryFactor);
      if (week.targetVolumeKm > volumeCap) week.targetVolumeKm = volumeCap;
      if (week.longRunKm > longCap) week.longRunKm = longCap;
      buildStreak = 0;
      return;
    }

    const volumeCap = Math.round(
      i === 0
        ? rules.firstWeekMaxKm
        : Math.min(rules.peakWeeklyKm, Math.max(buildLevel * (1 + rules.maxWeeklyIncrease), buildLevel + rules.minWeeklyStepKm))
    );
    if (week.targetVolumeKm > volumeCap) {
      fixed.volume.push(n);
      week.targetVolumeKm = volumeCap;
    }
    const longCap = Math.round(
      Math.min(
        rules.peakLongRunKm,
        i === 0 ? rules.firstLongRunMaxKm : longLevel + rules.maxLongRunIncreaseKm,
        // At low volume the long run would otherwise be most of the week
        Math.max(8, week.targetVolumeKm * rules.longRunMaxShare)
      )
    );
    if (week.longRunKm > longCap) {
      fixed.long.push(n);
      week.longRunKm = longCap;
    }
    buildLevel = Math.max(buildLevel, week.targetVolumeKm);
    longLevel = Math.max(longLevel, week.longRunKm);
    peakVolume = Math.max(peakVolume, week.targetVolumeKm);
    peakLong = Math.max(peakLong, week.longRunKm);
    buildStreak++;
  });

  const checks: PlanCheck[] = [];
  if (rules.runFocused) {
    const pct = Math.round(rules.maxWeeklyIncrease * 100);
    checks.push(
      fixed.volume.length
        ? { rule: `Weekly running grows by at most ${pct}%`, status: 'fixed', detail: `Lowered ${listWeeks(fixed.volume)}.` }
        : { rule: `Weekly running grows by at most ${pct}%`, status: 'ok' }
    );
    checks.push(
      fixed.long.length
        ? { rule: `Long run grows by at most ${rules.maxLongRunIncreaseKm} km a week, up to ${rules.peakLongRunKm} km`, status: 'fixed', detail: `Shortened in ${listWeeks(fixed.long)}.` }
        : { rule: `Long run grows by at most ${rules.maxLongRunIncreaseKm} km a week, up to ${rules.peakLongRunKm} km`, status: 'ok' }
    );
    const cadence = `${rules.buildWeeksBeforeRecovery}:1`;
    checks.push(
      fixed.recovery.length
        ? { rule: `A lighter recovery week after every ${rules.buildWeeksBeforeRecovery} build weeks (${cadence})`, status: 'fixed', detail: `Made ${listWeeks(fixed.recovery)} a recovery week.` }
        : { rule: `A lighter recovery week after every ${rules.buildWeeksBeforeRecovery} build weeks (${cadence})`, status: 'ok' }
    );
    if (hasRace) {
      const taperRule = `${rules.taperFactors.length}-week taper into the race`;
      checks.push(fixed.taper.length ? { rule: taperRule, status: 'fixed', detail: `Reduced ${listWeeks(fixed.taper)}.` } : { rule: taperRule, status: 'ok' });
    }
  }
  return { outline: weeks, checks };
}

// ---------- Workouts ----------

// A workout as the model writes it, before dates and ids are added
export interface DraftWorkout {
  dayOffset: number;
  title: string;
  sport: string;
  workoutType: string;
  targetDistanceKm: number;
  targetDurationMin: number;
  targetPace?: string;
  targetHrZone?: string;
  description: string;
  warmup?: string;
  cooldown?: string;
  coachNotes?: string;
  ifTired?: string;
  steps?: WorkoutStep[];
  // Set in code: a fixed day the athlete planned, or the race
  locked?: boolean;
  isRace?: boolean;
}

export interface DraftWeek {
  weekNumber: number;
  workouts: DraftWorkout[];
}

const HARD_TYPES = new Set(['tempo', 'threshold', 'intervals', 'race_pace', 'long_run']);
const QUALITY_TYPES = new Set(['tempo', 'threshold', 'intervals', 'race_pace']);
const isRun = (w: DraftWorkout) => w.sport === 'Run';
const isHard = (w: DraftWorkout) => w.isRace || (isRun(w) && HARD_TYPES.has(w.workoutType));
const isEasyDay = (w: DraftWorkout) => w.sport === 'Rest' || w.workoutType === 'rest' || w.workoutType === 'recovery';

export interface WeekIssue {
  weekNumber: number;
  message: string;
}

export function runKm(week: DraftWeek): number {
  return week.workouts.filter(w => isRun(w) && !w.isRace).reduce((sum, w) => sum + (w.targetDistanceKm || 0), 0);
}

function longestRun(week: DraftWeek): number {
  return Math.max(0, ...week.workouts.filter(w => isRun(w) && !w.isRace).map(w => w.targetDistanceKm || 0));
}

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// Problems in written weeks, phrased so the model can fix them. `weeks` must be consecutive.
export function findIssues(weeks: DraftWeek[], outline: OutlineWeek[], rules: PlanRules, raceDayIndex: number | null): WeekIssue[] {
  const issues: WeekIssue[] = [];
  const outlineByWeek = new Map(outline.map(w => [w.weekNumber, w]));
  const days = weeks.flatMap(week => [...week.workouts].sort((a, b) => a.dayOffset - b.dayOffset).map(w => ({ week, w })));

  for (const week of weeks) {
    const plan = outlineByWeek.get(week.weekNumber);
    const sorted = [...week.workouts].sort((a, b) => a.dayOffset - b.dayOffset);
    const recoveryWeek = plan?.phase === 'Recovery';
    const hasLockedDays = sorted.some(w => w.locked && !w.isRace);
    if (plan && rules.runFocused && !hasLockedDays) {
      const km = runKm(week);
      if (km > plan.targetVolumeKm * 1.15 + 1) {
        issues.push({ weekNumber: week.weekNumber, message: `has ${Math.round(km)} km of running but the outline says ${plan.targetVolumeKm} km; shorten easy runs` });
      } else if (plan.targetVolumeKm > 8 && km < plan.targetVolumeKm * 0.75 - 2) {
        issues.push({ weekNumber: week.weekNumber, message: `has only ${Math.round(km)} km of running but the outline says ${plan.targetVolumeKm} km` });
      }
      const long = longestRun(week);
      if (plan.longRunKm > 0 && long > plan.longRunKm * 1.15 + 1) {
        issues.push({ weekNumber: week.weekNumber, message: `has a ${Math.round(long)} km run but the long run should be ${plan.longRunKm} km` });
      }
    }
    const quality = sorted.filter(w => isRun(w) && !w.isRace && QUALITY_TYPES.has(w.workoutType));
    if (recoveryWeek && quality.length > 0) {
      issues.push({ weekNumber: week.weekNumber, message: `is a recovery week but has hard sessions (${quality.map(w => w.title).join(', ')}); keep it easy, strides are fine` });
    }
    if (quality.length > rules.maxQualityPerWeek) {
      issues.push({ weekNumber: week.weekNumber, message: `has ${quality.length} quality sessions; at most ${rules.maxQualityPerWeek} plus the long run` });
    }
    const intervals = quality.filter(w => w.workoutType === 'intervals');
    if (intervals.length > rules.maxIntervalsPerWeek) {
      issues.push({ weekNumber: week.weekNumber, message: `has ${intervals.length} interval sessions; VO2max intervals at most once a week` });
    }
    if (!sorted.some(isEasyDay) && !hasLockedDays) {
      issues.push({ weekNumber: week.weekNumber, message: 'has no rest or recovery day' });
    }
  }

  for (let i = 1; i < days.length; i++) {
    const prev = days[i - 1];
    const cur = days[i];
    const consecutive = (cur.week.weekNumber - prev.week.weekNumber) * 7 + cur.w.dayOffset - prev.w.dayOffset === 1;
    if (consecutive && isHard(prev.w) && isHard(cur.w) && !(prev.w.locked && cur.w.locked)) {
      issues.push({
        weekNumber: cur.week.weekNumber,
        message: `has hard sessions on consecutive days (${prev.w.title} then ${cur.w.title} on ${DAYS[cur.w.dayOffset]}); keep 48 h between them and make the day after the long run easy`,
      });
    }
  }

  if (raceDayIndex !== null) {
    for (const { week, w } of days) {
      const index = (week.weekNumber - 1) * 7 + w.dayOffset;
      if (index > raceDayIndex && !isEasyDay(w)) {
        issues.push({ weekNumber: week.weekNumber, message: `has ${w.title} after race day; only rest or an easy recovery jog after the race` });
      }
    }
  }
  return issues;
}

// ---------- Fixes in code ----------

function easySteps(minutes: number, athlete: AthleteProfile): WorkoutStep[] {
  return [{ kind: 'steady', intensity: 'easy', durationMin: minutes, ...stepTargets('easy', athlete) }];
}

const targetsText = (intensity: StepIntensity, athlete: AthleteProfile) => stepTargets(intensity, athlete);

// Turns a session into an easy run of similar length
function makeEasy(w: DraftWorkout, reason: string, athlete: AthleteProfile) {
  const minutes = Math.max(30, Math.min(60, Math.round(w.targetDurationMin || 45)));
  const km = Math.round(((minutes * 60) / stepPaceSec('easy', athlete)) * 10) / 10;
  const targets = targetsText('easy', athlete);
  Object.assign(w, {
    title: 'Easy run',
    workoutType: 'easy',
    targetDurationMin: minutes,
    targetDistanceKm: km,
    targetPace: targets.targetPace ? `${targets.targetPace} min/km` : w.targetPace,
    targetHrZone: targets.targetHr ?? w.targetHrZone,
    description: `Relaxed, conversational running. ${reason}`,
    warmup: undefined,
    cooldown: undefined,
    steps: easySteps(minutes, athlete),
    ifTired: 'Rest instead, or walk 30 minutes.',
  });
}

function makeRest(w: DraftWorkout, reason: string) {
  Object.assign(w, {
    title: 'Rest',
    sport: 'Rest',
    workoutType: 'rest',
    targetDistanceKm: 0,
    targetDurationMin: 0,
    targetPace: '-',
    targetHrZone: 'Rest',
    description: reason,
    warmup: undefined,
    cooldown: undefined,
    steps: undefined,
    ifTired: undefined,
  });
}

function scaleRun(w: DraftWorkout, factor: number, athlete: AthleteProfile) {
  w.targetDistanceKm = Math.round(w.targetDistanceKm * factor * 10) / 10;
  w.targetDurationMin = Math.round(w.targetDurationMin * factor);
  const scaleStep = (step: WorkoutStep): WorkoutStep =>
    step.repeat && step.steps
      ? { ...step, steps: step.steps.map(scaleStep) }
      : {
          ...step,
          ...(step.durationMin ? { durationMin: Math.round(step.durationMin * factor) } : {}),
          ...(step.distanceKm ? { distanceKm: Math.round(step.distanceKm * factor * 10) / 10 } : {}),
        };
  // Steady sessions scale as a whole; for structured ones only the easy parts change
  if (w.steps) w.steps = w.steps.map(step => (step.repeat ? step : step.intensity === 'easy' || step.intensity === 'recovery' ? scaleStep(step) : step));
  if (w.steps) {
    const totals = stepTotals(w.steps, athlete);
    w.targetDurationMin = Math.round(totals.minutes);
    w.targetDistanceKm = Math.round(totals.km * 10) / 10;
  }
}

// Applies the fixes the rules allow without the model; returns what changed
export function fixInCode(
  weeks: DraftWeek[],
  outline: OutlineWeek[],
  rules: PlanRules,
  raceDayIndex: number | null,
  athlete: AthleteProfile
): PlanCheck[] {
  const counts = { spacing: 0, recovery: 0, quality: 0, afterRace: 0, volume: 0, long: 0 };
  const outlineByWeek = new Map(outline.map(w => [w.weekNumber, w]));
  const sortedDays = () => weeks.flatMap(week => [...week.workouts].sort((a, b) => a.dayOffset - b.dayOffset).map(w => ({ week, w })));

  // Nothing but rest after the race
  if (raceDayIndex !== null) {
    for (const { week, w } of sortedDays()) {
      if ((week.weekNumber - 1) * 7 + w.dayOffset > raceDayIndex && !isEasyDay(w) && !w.locked) {
        makeRest(w, 'Recover from the race. A short walk is fine.');
        counts.afterRace++;
      }
    }
  }

  for (const week of weeks) {
    const plan = outlineByWeek.get(week.weekNumber);
    const runs = week.workouts.filter(w => isRun(w) && !w.isRace && !w.locked);
    // Recovery weeks: no hard sessions
    if (plan?.phase === 'Recovery') {
      for (const w of runs.filter(w => QUALITY_TYPES.has(w.workoutType))) {
        makeEasy(w, 'Recovery week: easy running only, so the last weeks of training can sink in.', athlete);
        counts.recovery++;
      }
    }
    // Too many quality sessions: keep the first ones
    const quality = runs.filter(w => QUALITY_TYPES.has(w.workoutType)).sort((a, b) => a.dayOffset - b.dayOffset);
    let intervals = 0;
    quality.forEach((w, i) => {
      if (w.workoutType === 'intervals') intervals++;
      if (i >= rules.maxQualityPerWeek || (w.workoutType === 'intervals' && intervals > rules.maxIntervalsPerWeek)) {
        makeEasy(w, 'Kept easy so the week has at most two hard sessions.', athlete);
        counts.quality++;
      }
    });
    if (plan && rules.runFocused && !week.workouts.some(w => w.locked && !w.isRace)) {
      // Long run no more than 10% over the outline
      const long = runs.filter(w => w.workoutType === 'long_run').sort((a, b) => b.targetDistanceKm - a.targetDistanceKm)[0];
      if (long && plan.longRunKm > 0 && long.targetDistanceKm > plan.longRunKm * 1.1 + 0.5) {
        scaleRun(long, (plan.longRunKm * 1.05) / long.targetDistanceKm, athlete);
        counts.long++;
      }
      // Weekly running no more than 10% over the outline: shorten the easy runs
      const km = runKm(week);
      const allowed = plan.targetVolumeKm * 1.1 + 1;
      const easyRuns = runs.filter(w => ['easy', 'recovery', 'aerobic'].includes(w.workoutType));
      const easyKm = easyRuns.reduce((sum, w) => sum + w.targetDistanceKm, 0);
      if (km > allowed && easyKm > 0) {
        const factor = Math.max(0.5, (easyKm - (km - plan.targetVolumeKm * 1.05)) / easyKm);
        easyRuns.forEach(w => scaleRun(w, factor, athlete));
        counts.volume++;
      } else if (plan.targetVolumeKm > 8 && km < plan.targetVolumeKm * 0.75 - 2 && easyKm > 0) {
        // Far too little: lengthen the easy runs, none beyond 90 minutes
        const factor = Math.min(1.6, (easyKm + plan.targetVolumeKm * 0.9 - km) / easyKm);
        easyRuns.forEach(w => scaleRun(w, Math.max(1, Math.min(factor, 90 / Math.max(1, w.targetDurationMin))), athlete));
        counts.volume++;
      }
    }
  }

  // Back-to-back hard days: the second one becomes easy, unless it is locked or the long run
  const days = sortedDays();
  for (let i = 1; i < days.length; i++) {
    const prev = days[i - 1];
    const cur = days[i];
    const consecutive = (cur.week.weekNumber - prev.week.weekNumber) * 7 + cur.w.dayOffset - prev.w.dayOffset === 1;
    if (!consecutive || !isHard(prev.w) || !isHard(cur.w)) continue;
    const target = !cur.w.locked && !cur.w.isRace && cur.w.workoutType !== 'long_run' ? cur.w : !prev.w.locked && !prev.w.isRace && prev.w.workoutType !== 'long_run' ? prev.w : null;
    if (target) {
      makeEasy(target, 'Kept easy so hard days are at least 48 hours apart.', athlete);
      counts.spacing++;
    }
  }

  const checks: PlanCheck[] = [];
  const add = (count: number, rule: string, detail: string) => checks.push(count ? { rule, status: 'fixed', detail } : { rule, status: 'ok' });
  add(counts.spacing, 'At least 48 hours between hard sessions', `Turned ${counts.spacing} session${counts.spacing === 1 ? '' : 's'} into easy runs.`);
  add(counts.recovery, 'No threshold or interval work in recovery weeks', `Made ${counts.recovery} session${counts.recovery === 1 ? '' : 's'} easy.`);
  add(counts.quality, `At most ${rules.maxQualityPerWeek} quality sessions a week, intervals once`, `Made ${counts.quality} session${counts.quality === 1 ? '' : 's'} easy.`);
  if (rules.runFocused) {
    add(counts.volume + counts.long, 'Weekly running and long runs match the outline', `Shortened runs in ${counts.volume + counts.long} week${counts.volume + counts.long === 1 ? '' : 's'}.`);
  }
  if (raceDayIndex !== null) add(counts.afterRace, 'Only rest after race day', `Cleared ${counts.afterRace} day${counts.afterRace === 1 ? '' : 's'} after the race.`);
  return checks;
}
