import { describe, it, expect } from 'vitest';
import type { DatabaseSchema, Goal, PlannedWorkout, StravaActivity } from './types.js';
import { buildEnginePlan } from './planEngine.js';
import { linkActivity, moveWorkout } from './actions.js';
import { rematchActivities, runMatchingAndSwapEngine } from './engine.js';
import { executeCoachTool } from './coachTools.js';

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
  db.trainingPlan = buildEnginePlan(db, goal, { settings: { runDays: 5, peakWeeklyKm: 60 } }, new Date('2026-12-07T08:00:00'));
  return db;
}

const all = (db: DatabaseSchema) => db.trainingPlan!.weeks.flatMap(w => w.workouts);

function run(id: number, date: string, km: number, name = 'Evening Run'): StravaActivity {
  const moving = Math.round(km * 330);
  return {
    id, name, type: 'Run', sport_type: 'Run', distance: km * 1000, moving_time: moving, elapsed_time: moving,
    total_elevation_gain: 40, start_date: `${date}T17:00:00Z`, start_date_local: `${date}T18:00:00Z`,
    average_speed: (km * 1000) / moving, max_speed: 5,
  };
}

// A hills session, and a day in its week without a run (where the athlete ran it instead)
function hillsAndFreeDay(db: DatabaseSchema): { hills: PlannedWorkout; freeDay: string } {
  for (const week of db.trainingPlan!.weeks) {
    const hills = week.workouts.find(w => w.title.startsWith('Hills'));
    const free = week.workouts.find(w => w.sport !== 'Run' || w.workoutType === 'rest');
    if (hills && free) return { hills, freeDay: free.date };
  }
  throw new Error('No hills week in the sample plan');
}

describe('activities counted after plan changes', () => {
  it('counts a run toward a workout moved onto its day', () => {
    const db = sampleDb();
    const { hills, freeDay } = hillsAndFreeDay(db);
    const activity = run(1, freeDay, hills.targetDistanceKm);
    db.activities = [activity];
    runMatchingAndSwapEngine(db);
    expect(activity.matchedWorkoutId).toBeUndefined();

    moveWorkout(db, hills.id, freeDay);
    const counted = rematchActivities(db);
    expect(counted.map(c => [c.activity.id, c.workout.id])).toEqual([[1, hills.id]]);
    expect(hills).toMatchObject({ status: 'completed', matchedActivityId: 1 });
  });

  it('tells the coach which runs now count after it moves a workout', async () => {
    const db = sampleDb();
    const { hills, freeDay } = hillsAndFreeDay(db);
    db.activities = [run(1, freeDay, hills.targetDistanceKm)];
    runMatchingAndSwapEngine(db);
    const outcome = await executeCoachTool(db, 'move_workout', { workoutId: hills.id, newDate: freeDay }, { userId: 'u1', turn: 1 });
    expect(outcome.followUps).toEqual([{ text: `Evening Run now counts as ${hills.title}`, link: { tab: 'plan', date: freeDay } }]);
    expect(outcome.result.nowCountedTowardPlan).toHaveLength(1);
  });
});

describe('linking an activity to a workout', () => {
  it('moves a workout from another day onto the run and keeps the choice', () => {
    const db = sampleDb();
    const { hills, freeDay } = hillsAndFreeDay(db);
    const hillsDay = hills.date;
    // Much shorter than planned, so matching alone would not count it
    const activity = run(1, freeDay, hills.targetDistanceKm * 0.5);
    db.activities = [activity];
    runMatchingAndSwapEngine(db);

    const link = linkActivity(db, 1, hills.id);
    expect(link).toMatchObject({ movedFrom: hillsDay });
    expect(link.swappedWith?.date).toBe(hillsDay);
    expect(hills).toMatchObject({ date: freeDay, status: 'completed', matchedActivityIds: [1] });
    expect(activity).toMatchObject({ matchedWorkoutId: hills.id, matchLocked: true });
  });

  it('counts a run as none of the workouts, and matching leaves it so', () => {
    const db = sampleDb();
    const { hills } = hillsAndFreeDay(db);
    const activity = run(1, hills.date, hills.targetDistanceKm);
    db.activities = [activity];
    runMatchingAndSwapEngine(db);
    expect(activity.matchedWorkoutId).toBe(hills.id);

    linkActivity(db, 1, null);
    runMatchingAndSwapEngine(db);
    expect(activity.matchedWorkoutId).toBeUndefined();
    expect(hills).toMatchObject({ status: 'planned', matchedActivityId: undefined });
  });

  it('refuses another sport and leaves the plan as it was', () => {
    const db = sampleDb();
    const { hills, freeDay } = hillsAndFreeDay(db);
    const ride = { ...run(1, freeDay, 30, 'Morning Ride'), type: 'Ride', sport_type: 'Ride' };
    db.activities = [ride];
    const before = structuredClone(db.trainingPlan);
    expect(() => linkActivity(db, 1, hills.id)).toThrow("can't count as");
    expect(db.trainingPlan).toEqual(before);
    expect(all(db).find(w => w.id === hills.id)?.status).toBe('planned');
  });
});
