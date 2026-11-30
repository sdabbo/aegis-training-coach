import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DatabaseSchema, Goal } from './types.js';

// Gemini stand-in: an outline, then blocks that plan a run on every day, ignoring the athlete's fixed days
vi.mock('./gemini.js', () => ({
  generate: vi.fn(async (_prompt: string, _config: unknown, label: string) => {
    if (label === 'plan outline') {
      return { text: JSON.stringify({ title: 'Test plan', weeks: [] }) };
    }
    const [from, to] = label.replace('plan weeks ', '').split('-').map(Number);
    const weeks = [];
    for (let weekNumber = from; weekNumber <= to; weekNumber++) {
      weeks.push({
        weekNumber,
        workouts: Array.from({ length: 7 }, (_, dayOffset) => ({
          dayOffset,
          title: 'Easy run',
          sport: 'Run',
          workoutType: 'easy',
          targetDistanceKm: 8,
          targetDurationMin: 45,
        })),
      });
    }
    return { text: JSON.stringify({ weeks }) };
  }),
}));

const { generateTrainingPlan, parseFirstJson, validateFixedPeriods } = await import('./planGenerator.js');

const goal: Goal = {
  id: 'goal-1',
  title: 'Barcelona Marathon',
  eventType: 'marathon',
  targetDate: '2027-03-14',
  targetTime: '03:30:00',
  currentFitnessLevel: 'intermediate',
  targetWeeklyVolumeKm: 50,
  priority: 'A',
  createdAt: '2026-10-14T10:00:00Z',
};

function sampleDb(): DatabaseSchema {
  return {
    athlete: { id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 55, maxHeartRate: 183, thresholdPaceMinKm: '4:50', preferredUnits: 'km', autoSyncDaily: true },
    stravaAuth: { isConnected: true, clientId: '', clientSecret: '' },
    // Last winter's ski days: 20 km in 1:40 each
    activities: Array.from({ length: 5 }, (_, i) => ({
      id: 100 + i,
      name: 'Langlauf',
      type: 'NordicSki',
      sport_type: 'NordicSki',
      distance: 20000,
      moving_time: 6000,
      elapsed_time: 6500,
      total_elevation_gain: 150,
      start_date: `2025-12-2${3 + i}T09:00:00Z`,
      start_date_local: `2025-12-2${3 + i}T10:00:00Z`,
      average_speed: 3.3,
      max_speed: 6,
    })),
    goals: [goal],
    trainingPlan: null,
    swapRecommendations: [],
    chatMessages: [],
  };
}

describe('fixed days', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T12:00:00'));
  });
  afterEach(() => vi.useRealTimers());

  it('puts the athlete fixed sport on exactly those dates, even when Gemini plans something else', async () => {
    const { plan } = await generateTrainingPlan(
      sampleDb(),
      goal,
      { preferences: { fixedPeriods: [{ startDate: '2026-12-23', endDate: '2026-12-31', sport: 'NordicSki', note: 'Ski holiday' }] } },
      () => {}
    );
    const workouts = plan.weeks.flatMap(w => w.workouts);
    const skiDays = workouts.filter(w => w.sport === 'NordicSki').map(w => w.date);
    expect(skiDays).toEqual(['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31']);

    const ski = workouts.find(w => w.date === '2026-12-23')!;
    expect(ski).toMatchObject({ title: 'Cross-country skiing', workoutType: 'cross', targetDistanceKm: 20, targetDurationMin: 100, description: 'Ski holiday' });
    expect(workouts.find(w => w.date === '2026-12-22')!.sport).toBe('Run');
    expect(workouts.find(w => w.date === '2027-01-01')!.sport).toBe('Run');
    expect(plan.preferences?.fixedPeriods).toHaveLength(1);
  });

  it('keeps the race on race day even inside a fixed period', async () => {
    const { plan } = await generateTrainingPlan(
      sampleDb(),
      goal,
      { preferences: { fixedPeriods: [{ startDate: '2027-03-12', endDate: '2027-03-14', sport: 'Rest' }] } },
      () => {}
    );
    const byDate = new Map(plan.weeks.flatMap(w => w.workouts).map(w => [w.date, w]));
    expect(byDate.get('2027-03-12')!.sport).toBe('Rest');
    expect(byDate.get('2027-03-14')!.sport).toBe('Run');
  });

  it('rejects malformed periods', () => {
    expect(validateFixedPeriods([{ startDate: '2026-12-23', endDate: '2026-12-31', sport: 'NordicSki', note: ' Ski ' }])).toEqual([
      { startDate: '2026-12-23', endDate: '2026-12-31', sport: 'NordicSki', note: 'Ski' },
    ]);
    expect(() => validateFixedPeriods([{ startDate: '23.12.2026', endDate: '2026-12-31', sport: 'NordicSki' }])).toThrow(/YYYY-MM-DD/);
    expect(() => validateFixedPeriods([{ startDate: '2026-12-31', endDate: '2026-12-23', sport: 'NordicSki' }])).toThrow(/end before/);
    expect(() => validateFixedPeriods([{ startDate: '2026-02-30', endDate: '2026-03-01', sport: 'Run' }])).toThrow(/YYYY-MM-DD/);
    expect(() => validateFixedPeriods([{ startDate: '2026-12-23', endDate: '2026-12-31', sport: 'Curling' }])).toThrow(/Unknown sport/);
    expect(() => validateFixedPeriods({})).toThrow(/list/);
  });
});

describe('parseFirstJson', () => {
  it('ignores text after the first JSON object', () => {
    expect(parseFirstJson('{"a": "x}y", "b": {"c": 1}}\n{"extra": true}')).toEqual({ a: 'x}y', b: { c: 1 } });
    expect(() => parseFirstJson('{"a": ')).toThrow();
  });
});


describe('refreshPlanTargets', () => {
  it('gives upcoming runs targets from the new zones and leaves past runs and the race alone', async () => {
    const { refreshPlanTargets } = await import('./planGenerator.js');
    const { normalizeSteps } = await import('./zones.js');
    const athlete = { ...sampleDb().athlete, thresholdPaceMinKm: '4:50' };
    const steps = normalizeSteps([{ kind: 'work', intensity: 'threshold', durationMin: 20 }], athlete)!;
    const run = (id: string, date: string) => ({
      id, date, title: 'Tempo', sport: 'Run' as const, workoutType: 'threshold' as const, targetDistanceKm: 8, targetDurationMin: 45,
      targetPace: '4:45-4:55 min/km', description: '', status: 'planned' as const, steps: structuredClone(steps),
    });
    const plan = {
      id: 'p', goalId: 'goal-1', goalTitle: '', title: '', startDate: '2026-10-12', endDate: '2027-03-14', createdAt: '',
      weeks: [{ weekNumber: 1, startDate: '2026-10-12', endDate: '2026-10-18', phase: 'Base' as const, focus: '', targetVolumeKm: 30,
        workouts: [run('past', '2026-10-13'), run('next', '2026-10-16'), run('race', '2027-03-14')] }],
    };
    const changed = refreshPlanTargets(plan, { ...athlete, thresholdPaceMinKm: '4:30' }, '2026-10-15', '2027-03-14');
    const [past, next, race] = plan.weeks[0].workouts;
    expect(changed).toBe(1);
    expect(next.steps![0].targetPace).toBe('4:25-4:35');
    expect(next.targetPace).toBe('4:25-4:35 min/km');
    expect(past.steps![0].targetPace).toBe('4:45-4:55');
    expect(race.steps![0].targetPace).toBe('4:45-4:55');
  });
});
