import { describe, it, expect } from 'vitest';
import type { DatabaseSchema, Goal } from './types.js';
import { buildEnginePlan } from './planEngine.js';
import { addWorkout, blockDays, moveWorkout, replanPlanWeeks, setWorkoutSession, unblockDays, updatePlanSettings, updateWorkout, validateSession } from './actions.js';
import { stepTotals } from './zones.js';

const goal: Goal = {
  id: 'g1', title: 'Spring Marathon', eventType: 'marathon', targetDate: '2027-04-25', targetTime: '03:15:00',
  currentFitnessLevel: 'intermediate', targetWeeklyVolumeKm: 0, priority: 'A', createdAt: '',
};

function sampleDb(): DatabaseSchema {
  const db: DatabaseSchema = {
    athlete: { id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 50, maxHeartRate: 185, thresholdPaceMinKm: '4:30', preferredUnits: 'km', autoSyncDaily: true, timezone: 'Europe/Berlin' },
    stravaAuth: { isConnected: false },
    activities: [],
    goals: [goal],
    trainingPlan: null,
    swapRecommendations: [],
    chatMessages: [],
  };
  // Built for a date in the past of the plan's first week, so every day is open
  db.trainingPlan = buildEnginePlan(db, goal, { settings: { runDays: 5, peakWeeklyKm: 60 } }, new Date('2026-12-07T08:00:00'));
  return db;
}

const all = (db: DatabaseSchema) => db.trainingPlan!.weeks.flatMap(w => w.workouts);

describe('changing single sessions', () => {
  it('replaces a run with a session built in code', () => {
    const db = sampleDb();
    const easy = all(db).find(w => w.workoutType === 'easy' && w.date > '2027-01-01')!;
    const changed = setWorkoutSession(db, easy.id, validateSession({ type: 'intervals', reps: 6, repKm: 1 }));
    expect(changed).toMatchObject({ title: 'Intervals 6 × 1 km', workoutType: 'intervals', sport: 'Run' });
    expect(Math.abs(stepTotals(changed.steps!, db.athlete).km - changed.targetDistanceKm)).toBeLessThan(0.2);
  });

  it('rejects sessions out of range', () => {
    expect(() => validateSession({ type: 'long', km: 300 })).toThrow('km must be between 8 and 45');
    expect(() => validateSession({ type: 'sprint' })).toThrow('Unknown session type');
  });

  it('keeps steps in line with a new distance', () => {
    const db = sampleDb();
    const long = all(db).find(w => w.workoutType === 'long_run' && w.steps?.length === 1)!;
    const changed = updateWorkout(db, long.id, { targetDistanceKm: 18 });
    expect(changed.steps).toHaveLength(1);
    expect(changed.steps![0].distanceKm).toBe(18);
    expect(changed.targetDistanceKm).toBe(18);
  });
});

describe('blocking days', () => {
  it('re-plans only the weeks the days fall in, and frees them again', () => {
    const db = sampleDb();
    const before = structuredClone(db.trainingPlan!.weeks);
    const { weeks } = blockDays(db, { startDate: '2027-02-10', endDate: '2027-02-14', sport: 'Hike', note: 'hut trip' });
    expect(weeks).toHaveLength(1);
    const week = db.trainingPlan!.weeks[weeks[0] - 1];
    expect(week.workouts.filter(w => w.date >= '2027-02-10' && w.date <= '2027-02-14').every(w => w.sport === 'Hike')).toBe(true);
    expect(week.targetVolumeKm).toBeLessThan(before[weeks[0] - 1].targetVolumeKm);
    const changed = db.trainingPlan!.weeks.filter((w, i) => JSON.stringify(w) !== JSON.stringify(before[i])).map(w => w.weekNumber);
    expect(changed).toEqual(weeks);

    unblockDays(db, '2027-02-10', '2027-02-14');
    expect(db.trainingPlan!.preferences?.fixedPeriods).toEqual([]);
    expect(db.trainingPlan!.weeks[weeks[0] - 1]).toEqual(before[weeks[0] - 1]);
  });

  it('frees part of a period and keeps the rest', () => {
    const db = sampleDb();
    blockDays(db, { startDate: '2027-02-10', endDate: '2027-02-14', sport: 'Rest' });
    unblockDays(db, '2027-02-13', '2027-02-14');
    expect(db.trainingPlan!.preferences?.fixedPeriods).toEqual([{ startDate: '2027-02-10', endDate: '2027-02-12', sport: 'Rest' }]);
  });

  it('refuses days outside the plan', () => {
    expect(() => blockDays(sampleDb(), { startDate: '2028-01-01', endDate: '2028-01-02', sport: 'Rest' })).toThrow('outside the plan');
  });
});

describe('starting a plan early', () => {
  // The plan's week 1 starts Monday 7 December; this is the Sunday before
  const sunday = new Date('2026-12-06T09:00:00Z');
  const weekNumbers = (db: DatabaseSchema) => db.trainingPlan!.weeks.map(w => w.weekNumber);

  it('moves the first long run to the Sunday before week 1', () => {
    const db = sampleDb();
    const long = db.trainingPlan!.weeks[0].workouts.find(w => w.workoutType === 'long_run')!;
    moveWorkout(db, long.id, '2026-12-06', sunday);
    const plan = db.trainingPlan!;
    expect(plan.startDate).toBe('2026-12-06');
    expect(plan.weeks[0]).toMatchObject({ weekNumber: 0, startDate: '2026-11-30', endDate: '2026-12-06' });
    expect(plan.weeks[0].workouts.map(w => [w.date, w.workoutType])).toEqual([['2026-12-06', 'long_run']]);
    expect(plan.weeks[1].workouts.some(w => w.workoutType === 'long_run')).toBe(false);

    // Moving it back ends the early start
    moveWorkout(db, long.id, long.date === '2026-12-06' ? '2026-12-13' : long.date, sunday);
    expect(weekNumbers(db)[0]).toBe(1);
    expect(db.trainingPlan!.startDate).toBe('2026-12-07');
  });

  it('adds a run before week 1, but not in the past or further back', () => {
    const db = sampleDb();
    const added = addWorkout(db, { date: '2026-12-06', session: { type: 'long', km: 14 } }, sunday);
    expect(added).toMatchObject({ date: '2026-12-06', sport: 'Run', workoutType: 'long_run', targetDistanceKm: 14 });
    expect(db.trainingPlan!.startDate).toBe('2026-12-06');
    expect(() => addWorkout(db, { date: '2026-12-05', session: { type: 'easy', km: 6 } }, sunday)).toThrow('in the past');
    expect(() => addWorkout(db, { date: '2026-11-29', session: { type: 'easy', km: 6 } }, new Date('2026-11-20T09:00:00Z'))).toThrow('outside the training plan');
    expect(() => addWorkout(db, { date: '2026-12-06', sport: 'Ride', durationMin: 60 }, sunday)).toThrow('already planned');
  });

  it('adds another sport on a free day', () => {
    const db = sampleDb();
    const rest = all(db).find(w => w.workoutType === 'rest' && w.date > '2027-01-01')!;
    const ride = addWorkout(db, { date: rest.date, sport: 'Ride', title: 'Gravel ride', durationMin: 90 }, sunday);
    expect(ride).toMatchObject({ sport: 'Ride', title: 'Gravel ride', workoutType: 'cross', targetDurationMin: 90 });
    expect(all(db).filter(w => w.date === rest.date)).toEqual([ride]);
  });

  it('keeps re-planning the right weeks with a lead-in week in front', () => {
    const db = sampleDb();
    addWorkout(db, { date: '2026-12-06', session: { type: 'long', km: 14 } }, sunday);
    const before = structuredClone(db.trainingPlan!.weeks);
    replanPlanWeeks(db, '2026-12-21', '2026-12-27', 0.8);
    const plan = db.trainingPlan!;
    expect(weekNumbers(db).slice(0, 4)).toEqual([0, 1, 2, 3]);
    expect(plan.weeks[3]).toMatchObject({ weekNumber: 3, startDate: '2026-12-21', endDate: '2026-12-27' });
    expect(plan.weeks[3].workouts.every(w => w.date >= '2026-12-21' && w.date <= '2026-12-27')).toBe(true);
    expect(plan.weeks[3].targetVolumeKm).toBeLessThan(before[3].targetVolumeKm);
    expect(plan.weeks[2]).toEqual(before[2]);
    expect(plan.weeks[0]).toEqual(before[0]);

    updatePlanSettings(db, { longRunDay: 5 });
    expect(weekNumbers(db).slice(0, 3)).toEqual([0, 1, 2]);
    for (const week of plan.weeks.slice(1)) expect(week.workouts.every(w => w.date >= week.startDate && w.date <= week.endDate)).toBe(true);
    expect(plan.weeks[0].workouts.map(w => w.date)).toEqual(['2026-12-06']);
  });
});
