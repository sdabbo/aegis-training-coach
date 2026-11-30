import { describe, it, expect } from 'vitest';
import type { DatabaseSchema, Goal, PlannedWorkout, StravaActivity, TrainingPlan } from './types.js';
import { buildEnginePlan, buildSession, changePlanSettings, replanWeeks, suggestPlan } from './planEngine.js';
import { stepTotals } from './zones.js';

const TODAY = new Date('2026-10-14T12:00:00'); // a Wednesday

// Weeks of running at about `weekKm`, five runs with a long one on Sunday
function history(weekKm: number, weeks = 16): StravaActivity[] {
  const runs: StravaActivity[] = [];
  let id = 1;
  for (let w = 1; w <= weeks; w++) {
    const longKm = Math.min(22, weekKm * 0.35);
    const rest = (weekKm - longKm) / 4;
    for (const [daysBack, km] of [[3, longKm], [5, rest], [6, rest], [7, rest], [8, rest]] as [number, number][]) {
      const d = new Date(TODAY);
      d.setDate(d.getDate() - (w - 1) * 7 - daysBack);
      const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      runs.push({ id: id++, name: 'Run', type: 'Run', sport_type: 'Run', distance: km * 1000, moving_time: km * 330, elapsed_time: km * 335, total_elevation_gain: 20, start_date: `${ymd}T07:00:00Z`, start_date_local: `${ymd}T09:00:00`, average_speed: 3, max_speed: 4 });
    }
  }
  return runs;
}

function sampleDb(weekKm = 40): DatabaseSchema {
  return {
    athlete: { id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 50, maxHeartRate: 185, thresholdPaceMinKm: '4:45', preferredUnits: 'km', autoSyncDaily: true, timezone: 'Europe/Berlin' },
    stravaAuth: { isConnected: false },
    activities: history(weekKm),
    goals: [],
    trainingPlan: null,
    swapRecommendations: [],
    chatMessages: [],
  };
}

const marathon: Goal = {
  id: 'g1', title: 'Valencia Marathon', eventType: 'marathon', targetDate: '2027-03-21', targetTime: '03:30:00',
  currentFitnessLevel: 'intermediate', targetWeeklyVolumeKm: 0, priority: 'A', createdAt: '',
};

const HARD = new Set(['threshold', 'intervals', 'tempo', 'long_run', 'race_pace']);
const runsOf = (plan: TrainingPlan) => plan.weeks.flatMap(w => w.workouts).filter(w => w.sport === 'Run');
const longest = (workouts: PlannedWorkout[]) => Math.max(0, ...workouts.filter(w => w.workoutType === 'long_run').map(w => w.targetDistanceKm));

describe('a marathon plan', () => {
  const db = sampleDb(40);
  const plan = buildEnginePlan(db, marathon, { settings: { runDays: 5 } }, TODAY);

  it('runs up to race week, with the race on race day', () => {
    expect(plan.startDate).toBe('2026-10-12');
    expect(plan.weeks.at(-1)!.phase).toBe('Race Week');
    const race = plan.weeks.at(-1)!.workouts.find(w => w.workoutType === 'race_pace')!;
    expect(race).toMatchObject({ date: '2027-03-21', targetDistanceKm: 42.2, targetPace: '4:59 min/km' });
    // Days before the plan was built are left free
    expect(plan.weeks[0].workouts.slice(0, 2).every(w => w.sport === 'Rest')).toBe(true);
  });

  it('builds volume gradually to the peak, with recovery weeks and a taper', () => {
    const volumes = plan.weeks.map(w => w.targetVolumeKm);
    const peak = Math.max(...volumes);
    expect(peak).toBeGreaterThanOrEqual(70);
    expect(peak).toBeLessThanOrEqual(78);
    let highest = volumes[1];
    for (let i = 2; i < plan.weeks.length; i++) {
      if (plan.weeks[i].phase === 'Base' || plan.weeks[i].phase === 'Build' || plan.weeks[i].phase === 'Peak') {
        expect(volumes[i]).toBeLessThanOrEqual(Math.max(highest * 1.13, highest + 6));
        highest = Math.max(highest, volumes[i]);
      }
    }
    expect(plan.weeks.filter(w => w.phase === 'Recovery').length).toBeGreaterThanOrEqual(4);
    const taper = plan.weeks.filter(w => w.phase === 'Taper' || w.phase === 'Race Week').map(w => w.targetVolumeKm);
    expect(taper).toHaveLength(3);
    expect(taper[0]).toBeGreaterThan(taper[1]);
    expect(taper[1]).toBeGreaterThan(taper[2]);
  });

  it('grows the long run steadily to 30+ km, with marathon-pace long runs', () => {
    const longRuns = plan.weeks.map(w => longest(w.workouts)).filter(km => km > 0);
    expect(Math.max(...longRuns)).toBeGreaterThanOrEqual(30);
    expect(Math.max(...longRuns)).toBeLessThanOrEqual(34);
    expect(longRuns.filter(km => km >= 29.5).length).toBeGreaterThanOrEqual(3);
    let longestSoFar = longRuns[0];
    for (const km of longRuns.slice(1)) {
      expect(km).toBeLessThanOrEqual(longestSoFar + 3);
      longestSoFar = Math.max(longestSoFar, km);
    }
    const mpLongRuns = runsOf(plan).filter(w => w.workoutType === 'long_run' && /marathon pace/.test(w.title));
    expect(mpLongRuns.length).toBeGreaterThanOrEqual(2);
    expect(mpLongRuns[0].steps!.some(s => s.intensity === 'marathon' && s.targetPace === '4:56-5:02')).toBe(true);
  });

  it('never puts hard days next to each other and has at most two quality sessions a week', () => {
    const days = plan.weeks.flatMap(w => w.workouts);
    for (let i = 1; i < days.length; i++) {
      if (HARD.has(days[i].workoutType) && HARD.has(days[i - 1].workoutType)) throw new Error(`hard days in a row: ${days[i - 1].date} ${days[i - 1].title}, ${days[i].title}`);
    }
    for (const week of plan.weeks) {
      expect(week.workouts.filter(w => ['threshold', 'intervals', 'tempo'].includes(w.workoutType)).length).toBeLessThanOrEqual(2);
      if (week.phase === 'Recovery') expect(week.workouts.some(w => ['threshold', 'intervals'].includes(w.workoutType))).toBe(false);
    }
  });

  it('gives every run steps that add up to its distance', () => {
    for (const run of runsOf(plan)) {
      expect(run.steps?.length).toBeGreaterThan(0);
      expect(Math.abs(stepTotals(run.steps!, db.athlete).km - run.targetDistanceKm)).toBeLessThan(0.2);
    }
  });

  it('keeps to the athlete’s run days and long-run day', () => {
    const four = buildEnginePlan(db, marathon, { settings: { runDays: 4, longRunDay: 5, noRunDays: [0] } }, TODAY);
    for (const week of four.weeks.slice(1)) {
      expect(week.workouts.filter(w => w.sport === 'Run').length).toBeLessThanOrEqual(week.phase === 'Race Week' ? 5 : 4);
      expect(week.workouts[0].sport).toBe('Rest');
    }
    const saturdays = four.weeks.slice(1, -1).map(w => w.workouts[5]);
    expect(saturdays.every(w => w.workoutType === 'long_run')).toBe(true);
  });
});

describe('blocked days', () => {
  const db = sampleDb(40);
  const preferences = { settings: { runDays: 5 }, fixedPeriods: [{ startDate: '2026-12-23', endDate: '2026-12-27', sport: 'NordicSki' as const, note: 'ski holiday' }] };
  const plan = buildEnginePlan(db, marathon, preferences, TODAY);

  it('get their sport, and the week runs less around them', () => {
    const week = plan.weeks.find(w => w.startDate === '2026-12-21')!;
    expect(week.workouts.slice(2).every(w => w.sport === 'NordicSki')).toBe(true);
    const free = buildEnginePlan(db, marathon, { settings: { runDays: 5 } }, TODAY).weeks.find(w => w.startDate === '2026-12-21')!;
    expect(week.targetVolumeKm).toBeLessThan(free.targetVolumeKm * 0.5);
  });

  it('can be added later: only the weeks they touch are planned again', () => {
    const later = structuredClone(buildEnginePlan(db, marathon, { settings: { runDays: 5 } }, TODAY));
    const before = structuredClone(later.weeks);
    later.preferences = { ...later.preferences, fixedPeriods: [{ startDate: '2027-01-12', endDate: '2027-01-14', sport: 'Rest' }] };
    expect(replanWeeks(db, later, marathon, [14], {}, TODAY)).toEqual([14]);
    const week = later.weeks[13];
    expect(week.workouts.slice(1, 4).every(w => w.sport === 'Rest')).toBe(true);
    expect(week.workouts.some(w => w.workoutType === 'long_run')).toBe(true);
    expect(later.weeks.filter((w, i) => JSON.stringify(w) !== JSON.stringify(before[i])).map(w => w.weekNumber)).toEqual([14]);
  });
});

describe('changing a plan', () => {
  const db = sampleDb(40);

  it('makes weeks lighter and keeps past days', () => {
    const plan = buildEnginePlan(db, marathon, { settings: { runDays: 5 } }, TODAY);
    const now = new Date('2026-11-04T12:00:00'); // Wednesday of week 4
    const week = plan.weeks[3];
    week.workouts[0].status = 'completed';
    const kept = structuredClone(week.workouts.slice(0, 2));
    const volume = week.targetVolumeKm;
    replanWeeks(db, plan, marathon, [4, 5], { volumeFactor: 0.8 }, now);
    expect(plan.weeks[3].workouts.slice(0, 2)).toEqual(kept);
    expect(plan.weeks[3].targetVolumeKm).toBeLessThan(volume);
  });

  it('changes run days for the rest of the plan', () => {
    const plan = buildEnginePlan(db, marathon, { settings: { runDays: 5 } }, TODAY);
    const now = new Date('2026-11-18T12:00:00');
    const earlier = structuredClone(plan.weeks.slice(0, 5));
    changePlanSettings(db, plan, marathon, { runDays: 3 }, now);
    // Weeks that are over stay as they were
    for (const [i, week] of earlier.entries()) if (week.endDate < '2026-11-18') expect(plan.weeks[i]).toEqual(week);
    for (const week of plan.weeks.slice(6, -1)) expect(week.workouts.filter(w => w.sport === 'Run').length).toBeLessThanOrEqual(3);
    expect(plan.blueprint!.settings.runDays).toBe(3);
  });

  it('raises the peak from the current week on', () => {
    const plan = buildEnginePlan(db, marathon, { settings: { runDays: 6, peakWeeklyKm: 60 } }, TODAY);
    const now = new Date('2026-11-18T12:00:00');
    expect(Math.max(...plan.weeks.map(w => w.targetVolumeKm))).toBeLessThanOrEqual(63);
    changePlanSettings(db, plan, marathon, { peakWeeklyKm: 80 }, now);
    expect(Math.max(...plan.weeks.map(w => w.targetVolumeKm))).toBeGreaterThan(72);
  });
});

describe('suggestions and sessions', () => {
  it('suggests a peak that fits the goal time, the history and the run days', () => {
    const db = sampleDb(40);
    expect(suggestPlan(db, marathon, {}, TODAY)).toMatchObject({ suggestedPeakKm: 75, recentWeeklyKm: 40, settings: { longRunDay: 6 } });
    expect(suggestPlan(db, marathon, { settings: { runDays: 4 } }, TODAY).suggestedPeakKm).toBe(65);
    expect(suggestPlan(sampleDb(15), { ...marathon, targetTime: '' }, {}, TODAY).suggestedPeakKm).toBeLessThanOrEqual(55);
  });

  it('builds sessions with warm-up, work and cool-down', () => {
    const athlete = sampleDb().athlete;
    const intervals = buildSession({ type: 'intervals', reps: 6, repKm: 1 }, athlete, marathon);
    expect(intervals).toMatchObject({ title: 'Intervals 6 × 1 km', workoutType: 'intervals' });
    expect(intervals.steps[0].kind).toBe('warmup');
    expect(intervals.steps.find(s => s.repeat === 6)!.steps![0]).toMatchObject({ intensity: 'interval', distanceKm: 1, targetPace: '4:20-4:30' });
    expect(buildSession({ type: 'marathon_pace', km: 12 }, athlete, marathon)).toMatchObject({ targetDistanceKm: 17, targetPace: '4:56-5:02 min/km' });
  });
});
