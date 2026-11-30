import { describe, expect, it } from 'vitest';
import { calculateWorkoutSimilarity, executeWorkoutSwap, parseTargetPace, runMatchingAndSwapEngine } from './engine.js';
import { AthleteProfile, DatabaseSchema, PlannedWorkout, StravaActivity } from './types.js';

// ---------- Fixtures ----------

// Heart-rate reserve 140 bpm: 138 bpm is Zone 2, 166 bpm is Zone 4
const athlete: AthleteProfile = {
  id: 'athlete',
  firstname: 'Test',
  lastname: 'Runner',
  restingHeartRate: 50,
  maxHeartRate: 190,
  thresholdPaceMinKm: '5:00',
  preferredUnits: 'km',
  autoSyncDaily: false,
};

// The plan is a single week, Monday 5 to Sunday 11 October 2026
const MON = '2026-10-05';
const TUE = '2026-10-06';
const WED = '2026-10-07';
const THU = '2026-10-08';
const SUN = '2026-10-11';

let nextActivityId = 1;

function run(date: string, km: number, pace: string, extra: Partial<StravaActivity> = {}): StravaActivity {
  const [min, sec] = pace.split(':').map(Number);
  const movingTime = Math.round(km * (min * 60 + sec));
  const speed = (km * 1000) / movingTime;
  return {
    id: nextActivityId++,
    name: `Run on ${date}`,
    type: 'Run',
    sport_type: 'Run',
    distance: km * 1000,
    moving_time: movingTime,
    elapsed_time: movingTime + 60,
    total_elevation_gain: 30,
    start_date: `${date}T07:00:00Z`,
    start_date_local: `${date}T07:00:00Z`,
    average_speed: speed,
    max_speed: speed * 1.2,
    ...extra,
  };
}

function workout(
  id: string,
  date: string,
  workoutType: PlannedWorkout['workoutType'],
  km: number,
  extra: Partial<PlannedWorkout> = {}
): PlannedWorkout {
  return {
    id,
    date,
    title: `${workoutType} ${km} km`,
    sport: 'Run',
    workoutType,
    targetDistanceKm: km,
    targetDurationMin: Math.round(km * 6),
    description: '',
    status: 'planned',
    ...extra,
  };
}

function restDay(id: string, date: string): PlannedWorkout {
  return workout(id, date, 'rest', 0, { sport: 'Rest', targetDurationMin: 0, title: 'Rest' });
}

function database(workouts: PlannedWorkout[], activities: StravaActivity[], profile: AthleteProfile = athlete): DatabaseSchema {
  return {
    athlete: profile,
    stravaAuth: { isConnected: false },
    activities,
    goals: [],
    trainingPlan: {
      id: 'plan',
      goalId: 'goal',
      goalTitle: 'Autumn half marathon',
      title: 'Test plan',
      startDate: MON,
      endDate: SUN,
      createdAt: '2026-10-01T00:00:00Z',
      weeks: [
        { weekNumber: 1, startDate: MON, endDate: SUN, phase: 'Build', focus: '', targetVolumeKm: 50, workouts },
      ],
    },
    swapRecommendations: [],
    chatMessages: [],
  };
}

const findWorkout = (db: DatabaseSchema, id: string) => db.trainingPlan!.weeks.flatMap(w => w.workouts).find(w => w.id === id)!;

// ---------- Tests ----------

describe('same-day matching', () => {
  it('matches an easy run done on its planned day', () => {
    const easy = workout('easy', TUE, 'easy', 10, { targetPace: '5:50 - 6:20 min/km' });
    const act = run(TUE, 10.2, '6:00', { average_heartrate: 138 });
    const db = database([restDay('rest', MON), easy], [act]);

    const result = runMatchingAndSwapEngine(db);

    expect(result).toEqual({ matchedCount: 1, newRecommendationsCount: 0 });
    expect(easy.status).toBe('completed');
    expect(easy.matchedActivityId).toBe(act.id);
    expect(easy.matchedActivityIds).toEqual([act.id]);
    expect(act.matchedWorkoutId).toBe('easy');
    expect(easy.compliance).toMatchObject({
      summary: '10.2 of 10 km',
      paceAnalysis: '6:00 /km vs target 5:50–6:20 · avg HR 138 (Zone 2)',
      distanceAccuracyPercent: 102,
    });
    expect(easy.compliance!.score).toBeGreaterThanOrEqual(95);
  });

  it('counts a trail run as a run without judging its slow pace', () => {
    const easy = workout('easy', TUE, 'easy', 12, { targetPace: '5:50 - 6:20 min/km' });
    const trail = run(TUE, 12, '7:40', { sport_type: 'TrailRun', total_elevation_gain: 650, average_heartrate: 140 });
    const db = database([easy], [trail]);

    runMatchingAndSwapEngine(db);

    expect(easy.status).toBe('completed');
    expect(easy.matchedActivityId).toBe(trail.id);
    expect(easy.compliance!.score).toBe(100);
  });

  it('never matches an activity of another sport or a rest day', () => {
    const ride = run(TUE, 10, '2:00', { type: 'Ride', sport_type: 'GravelRide' });
    expect(calculateWorkoutSimilarity(ride, workout('easy', TUE, 'easy', 10), athlete)).toBe(0);
    expect(calculateWorkoutSimilarity(ride, workout('ride', TUE, 'easy', 10, { sport: 'Ride' }), athlete)).toBeGreaterThan(0.9);
    expect(calculateWorkoutSimilarity(run(MON, 10, '6:00'), restDay('rest', MON), athlete)).toBe(0);
  });

  it('still counts the planned distance run at the wrong effort when nothing fits better', () => {
    const easy = workout('easy', TUE, 'easy', 10);
    const hard = run(TUE, 10, '5:30', { average_heartrate: 166 });
    const db = database([easy, workout('long', SUN, 'long_run', 20)], [hard]);

    const result = runMatchingAndSwapEngine(db);

    expect(result).toEqual({ matchedCount: 1, newRecommendationsCount: 0 });
    expect(easy.matchedActivityId).toBe(hard.id);
    expect(easy.compliance!.score).toBeLessThan(65);
    expect(easy.compliance!.paceAnalysis).toBe('5:30 /km · avg HR 166 (Zone 4) · harder than planned');
  });
});

describe('intensity', () => {
  // Same distance and pace, so only heart rate can tell them apart
  const easyEffort = () => run(WED, 10, '5:30', { average_heartrate: 138 });
  const tempoEffort = () => run(WED, 10, '5:30', { average_heartrate: 166 });
  const easyRun = () => workout('easy', TUE, 'easy', 10);
  const tempoRun = () => workout('tempo', THU, 'tempo', 10);

  it('scores an easy and a tempo 10 km apart by heart rate', () => {
    const easyOnEasy = calculateWorkoutSimilarity(easyEffort(), easyRun(), athlete);
    const easyOnTempo = calculateWorkoutSimilarity(easyEffort(), tempoRun(), athlete);
    const tempoOnTempo = calculateWorkoutSimilarity(tempoEffort(), tempoRun(), athlete);
    const tempoOnEasy = calculateWorkoutSimilarity(tempoEffort(), easyRun(), athlete);

    expect(easyOnEasy).toBeGreaterThan(0.95);
    expect(tempoOnTempo).toBeGreaterThan(0.95);
    expect(easyOnTempo).toBeLessThan(0.65);
    expect(tempoOnEasy).toBeLessThan(0.65);
  });

  it('proposes the workout whose intensity fits an off-day run', () => {
    for (const [effort, expected] of [
      [tempoEffort(), 'tempo'],
      [easyEffort(), 'easy'],
    ] as const) {
      const db = database([easyRun(), tempoRun()], [effort]);
      runMatchingAndSwapEngine(db);
      expect(db.swapRecommendations).toHaveLength(1);
      expect(db.swapRecommendations[0]).toMatchObject({ scheduledWorkoutId: 'none', proposedSwapWorkoutId: expected });
    }
  });

  it('suggests swapping when the tempo was run on the easy day', () => {
    const tempoOnTuesday = run(TUE, 10, '5:30', { average_heartrate: 166 });
    const db = database([easyRun(), tempoRun()], [tempoOnTuesday]);

    const result = runMatchingAndSwapEngine(db);

    expect(result).toEqual({ matchedCount: 0, newRecommendationsCount: 1 });
    expect(db.swapRecommendations[0]).toMatchObject({
      completedActivityId: tempoOnTuesday.id,
      scheduledWorkoutId: 'easy',
      proposedSwapWorkoutId: 'tempo',
    });
  });

  it('reads interval sessions from heart rate rather than average pace', () => {
    const intervals = workout('intervals', TUE, 'intervals', 10, { targetPace: 'Intervals: 4:30 - 4:45 min/km' });
    const session = run(TUE, 10, '5:40', { average_heartrate: 165, max_speed: 1000 / 225, suffer_score: 85 });
    const db = database([intervals], [session]);

    runMatchingAndSwapEngine(db);

    expect(intervals.compliance!.score).toBeGreaterThanOrEqual(90);
    expect(intervals.compliance!.paceAnalysis).toBe('Avg HR 165 (Zone 4) · intervals effort');
  });

  it('matches by volume alone when heart rate and pace data are missing', () => {
    const bare: AthleteProfile = { ...athlete, maxHeartRate: 0, restingHeartRate: 0, thresholdPaceMinKm: '' };
    const tempo = workout('tempo', TUE, 'tempo', 10, { targetPace: 'N/A' });
    const act = run(TUE, 9.8, '6:30', { average_speed: 0, max_speed: 0, moving_time: 0 });
    const db = database([tempo], [act], bare);

    runMatchingAndSwapEngine(db);

    expect(tempo.matchedActivityId).toBe(act.id);
    expect(tempo.compliance).toMatchObject({ score: 98, summary: '9.8 of 10 km' });
    expect(calculateWorkoutSimilarity(run(TUE, 10, '6:30'), workout('tempo', TUE, 'tempo', 10))).toBe(1);
  });
});

describe('double run days', () => {
  it('combines two runs on the same day into one workout', () => {
    const easy = workout('easy', TUE, 'easy', 10);
    const recovery = workout('recovery', THU, 'recovery', 5);
    const morning = run(TUE, 5.1, '6:00', { average_heartrate: 135 });
    const evening = run(TUE, 4.9, '6:05', { average_heartrate: 140, start_date_local: `${TUE}T18:00:00Z` });
    const db = database([easy, recovery], [evening, morning]);

    const result = runMatchingAndSwapEngine(db);

    expect(result).toEqual({ matchedCount: 1, newRecommendationsCount: 0 });
    expect(easy.matchedActivityId).toBe(morning.id);
    expect(easy.matchedActivityIds).toEqual([morning.id, evening.id]);
    expect(morning.matchedWorkoutId).toBe('easy');
    expect(evening.matchedWorkoutId).toBe('easy');
    expect(easy.compliance!.summary).toBe('10 of 10 km · 2 runs');
    expect(recovery.status).toBe('planned');
  });

  it('completes the day when the second run syncs later and drops the suggestion for the first', () => {
    const easy = workout('easy', TUE, 'easy', 10);
    const recovery = workout('recovery', THU, 'recovery', 5);
    const morning = run(TUE, 5.1, '6:00', { average_heartrate: 135 });
    const db = database([easy, recovery], [morning]);

    // On its own the morning run looks like Thursday's recovery run
    runMatchingAndSwapEngine(db);
    expect(db.swapRecommendations).toHaveLength(1);
    expect(db.swapRecommendations[0]).toMatchObject({ completedActivityId: morning.id, status: 'pending' });

    const evening = run(TUE, 4.9, '6:05', { average_heartrate: 140, start_date_local: `${TUE}T18:00:00Z` });
    db.activities.push(evening);
    const result = runMatchingAndSwapEngine(db);

    expect(result).toEqual({ matchedCount: 1, newRecommendationsCount: 0 });
    expect(easy.matchedActivityIds).toEqual([morning.id, evening.id]);
    expect(db.swapRecommendations[0].status).toBe('dismissed');
    expect(recovery.status).toBe('planned');
  });
});

describe('swaps', () => {
  function longRunOnTuesday() {
    const recovery = workout('recovery', TUE, 'recovery', 6);
    const longRun = workout('long', SUN, 'long_run', 22);
    const act = run(TUE, 22.3, '5:50', { average_heartrate: 142 });
    return { db: database([recovery, workout('easy', THU, 'easy', 8), longRun], [act]), recovery, longRun, act };
  }

  it('suggests exactly one swap when the long run was done on another day', () => {
    const { db, act } = longRunOnTuesday();

    expect(runMatchingAndSwapEngine(db)).toEqual({ matchedCount: 0, newRecommendationsCount: 1 });
    expect(runMatchingAndSwapEngine(db)).toEqual({ matchedCount: 0, newRecommendationsCount: 0 });

    expect(db.swapRecommendations).toHaveLength(1);
    expect(db.swapRecommendations[0]).toMatchObject({
      completedActivityId: act.id,
      scheduledWorkoutId: 'recovery',
      proposedSwapWorkoutId: 'long',
      status: 'pending',
    });
    expect(act.matchedWorkoutId).toBeUndefined();
  });

  it('creates no new suggestion after a swap is accepted', () => {
    const { db, recovery, longRun, act } = longRunOnTuesday();
    runMatchingAndSwapEngine(db);

    expect(executeWorkoutSwap(db, db.swapRecommendations[0].id).success).toBe(true);
    expect(longRun).toMatchObject({ date: TUE, status: 'completed', matchedActivityId: act.id, matchedActivityIds: [act.id] });
    expect(longRun.compliance!.summary).toBe('22.3 of 22 km');
    expect(recovery).toMatchObject({ date: SUN, status: 'planned' });

    expect(runMatchingAndSwapEngine(db)).toEqual({ matchedCount: 0, newRecommendationsCount: 0 });
    expect(db.swapRecommendations.map(s => s.status)).toEqual(['accepted']);
  });

  it('ignores activities outside the plan', () => {
    const easy = workout('easy', TUE, 'easy', 10);
    const before = run('2026-10-02', 10, '6:00', { average_heartrate: 138 });
    const db = database([easy], [before]);

    expect(runMatchingAndSwapEngine(db)).toEqual({ matchedCount: 0, newRecommendationsCount: 0 });
    expect(easy.status).toBe('planned');
    expect(before.matchedWorkoutId).toBeUndefined();
    expect(db.swapRecommendations).toHaveLength(0);
  });
});

describe('parseTargetPace', () => {
  it('reads single paces and ranges and skips descriptions it cannot use', () => {
    expect(parseTargetPace('5:15 - 5:30 min/km')).toEqual([315, 330]);
    expect(parseTargetPace('4:20/km')).toEqual([260, 260]);
    expect(parseTargetPace('5:00-5:10')).toEqual([300, 310]);
    expect(parseTargetPace('N/A (Easy effort)')).toBeNull();
    expect(parseTargetPace('Warmup/Cooldown: 5:45-6:15 min/km, Tempo: 5:10 - 5:20 min/km')).toBeNull();
    expect(parseTargetPace('8:00 /mi')![0]).toBeCloseTo(298.3, 1);
  });
});
