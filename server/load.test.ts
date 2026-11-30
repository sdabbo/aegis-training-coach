import { describe, it, expect } from 'vitest';
import type { AthleteProfile, DatabaseSchema, StravaActivity, TrainingPlan } from './types.js';
import { activityLoad, loadHistory, loadSummary, plannedLoad, projectPlanLoad, thresholdHeartRate } from './load.js';

const athlete: AthleteProfile = {
  id: 'u1',
  firstname: 'Alex',
  lastname: '',
  restingHeartRate: 50,
  maxHeartRate: 190,
  thresholdPaceMinKm: '5:00',
  preferredUnits: 'km',
  autoSyncDaily: true,
};

function run(date: string, minutes: number, avgHr?: number, paceSec = 360): StravaActivity {
  return {
    id: Number(date.replace(/-/g, '')),
    name: 'Run',
    type: 'Run',
    sport_type: 'Run',
    distance: (minutes * 60 * 1000) / paceSec,
    moving_time: minutes * 60,
    elapsed_time: minutes * 60,
    total_elevation_gain: 0,
    start_date: `${date}T07:00:00Z`,
    start_date_local: `${date}T09:00:00Z`,
    average_speed: 1000 / paceSec,
    max_speed: 4,
    average_heartrate: avgHr,
  };
}

const db = (activities: StravaActivity[]): DatabaseSchema => ({
  athlete,
  stravaAuth: { isConnected: true, clientId: '', clientSecret: '' },
  activities,
  goals: [],
  trainingPlan: null,
  swapRecommendations: [],
  chatMessages: [],
});

describe('session load', () => {
  it('scores an hour at threshold heart rate as 100', () => {
    expect(thresholdHeartRate(athlete)).toBe(173);
    expect(activityLoad(run('2026-10-01', 60, 173), athlete)).toBe(100);
  });

  it('scores easy running far below threshold work', () => {
    const easy = activityLoad(run('2026-10-01', 60, 135), athlete);
    expect(easy).toBeGreaterThan(40);
    expect(easy).toBeLessThan(55);
  });

  it('uses pace against threshold pace when there is no heart rate', () => {
    expect(activityLoad(run('2026-10-01', 60, undefined, 300), athlete)).toBe(100);
    expect(activityLoad(run('2026-10-01', 60, undefined, 400), athlete)).toBe(56);
  });

  it('estimates planned sessions from type and duration', () => {
    expect(plannedLoad({ workoutType: 'easy', targetDurationMin: 60, sport: 'Run' })).toBe(46);
    expect(plannedLoad({ workoutType: 'rest', targetDurationMin: 0, sport: 'Rest' })).toBe(0);
  });
});

describe('fitness, fatigue and form', () => {
  const today = new Date('2026-10-14T12:00:00');

  it('builds fitness slowly and fatigue quickly', () => {
    const activities = Array.from({ length: 28 }, (_, i) => {
      const d = new Date(2026, 8, 17 + i, 12);
      return run(`2026-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, 60, 173);
    });
    const summary = loadSummary(db(activities), today);
    // 28 days of 100 a day: fatigue is near 100, fitness about half way there
    expect(summary.fatigue).toBeGreaterThan(95);
    expect(summary.fitness).toBeGreaterThan(45);
    expect(summary.fitness).toBeLessThan(55);
    expect(summary.form).toBeLessThan(-40);
    expect(summary.load7d).toBe(700);
  });

  it('returns one point per day ending today', () => {
    const history = loadHistory(db([]), 30, today);
    expect(history).toHaveLength(30);
    expect(history[29].date).toBe('2026-10-14');
  });

  it('projects form for planned workouts', () => {
    const plan = {
      id: 'p',
      goalId: 'g',
      goalTitle: 'Race',
      title: 'Plan',
      startDate: '2026-10-12',
      endDate: '2026-10-18',
      createdAt: '',
      weeks: [
        {
          weekNumber: 1,
          startDate: '2026-10-12',
          endDate: '2026-10-18',
          phase: 'Base',
          focus: '',
          targetVolumeKm: 0,
          workouts: ['2026-10-15', '2026-10-16'].map((date, i) => ({
            id: `w${i}`,
            date,
            title: 'Run',
            sport: 'Run',
            workoutType: 'threshold',
            targetDistanceKm: 10,
            targetDurationMin: 60,
            description: '',
            status: 'planned',
          })),
        },
      ],
    } as TrainingPlan;
    const projection = projectPlanLoad(db([]), plan, today);
    expect(projection.map(p => p.date)).toEqual(['2026-10-14', '2026-10-15', '2026-10-16', '2026-10-17', '2026-10-18']);
    expect(projection[1]).toMatchObject({ load: 74, planned: true });
    expect(projection[4].tsb).toBeLessThan(0);
  });
});
