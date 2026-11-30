import { describe, it, expect } from 'vitest';
import type { DatabaseSchema, StravaActivity } from './types.js';
import { estimateFromRun, predictRaces, raceTimeFor, thresholdPaceFor, vdotFromRace } from './prediction.js';

const athlete = {
  id: 'u1',
  firstname: 'Alex',
  lastname: '',
  restingHeartRate: 55,
  maxHeartRate: 183,
  thresholdPaceMinKm: '4:50',
  preferredUnits: 'km' as const,
  autoSyncDaily: true,
};

const run = (date: string, km: number, secPerKm: number, hr?: number, extra: Partial<StravaActivity> = {}): StravaActivity => ({
  id: Number(date.replace(/-/g, '')),
  name: 'Run',
  type: 'Run',
  sport_type: 'Run',
  distance: km * 1000,
  moving_time: Math.round(km * secPerKm),
  elapsed_time: Math.round(km * secPerKm),
  total_elevation_gain: km * 5,
  start_date: `${date}T07:00:00Z`,
  start_date_local: `${date}T09:00:00Z`,
  average_speed: 1000 / secPerKm,
  max_speed: 1000 / secPerKm + 1,
  average_heartrate: hr,
  ...extra,
});

const db = (activities: StravaActivity[]): DatabaseSchema => ({
  athlete,
  stravaAuth: { isConnected: false },
  activities,
  goals: [
    { id: 'g1', title: 'Barcelona Marathon', eventType: 'marathon', targetDate: '2027-03-14', targetTime: '03:30:00', currentFitnessLevel: 'intermediate', targetWeeklyVolumeKm: 50, priority: 'A', createdAt: '' },
    { id: 'g2', title: 'Gran Fondo', eventType: 'gran_fondo', targetDate: '2027-06-01', targetTime: '', currentFitnessLevel: 'intermediate', targetWeeklyVolumeKm: 0, priority: 'B', createdAt: '' },
  ],
  trainingPlan: null,
  swapRecommendations: [],
  chatMessages: [],
});

describe('VDOT model', () => {
  it('matches the published tables', () => {
    // VDOT 50: 5K 19:57, 10K 41:21, half 1:31:35, marathon 3:10:49
    expect(raceTimeFor(50, 5000)).toBeCloseTo(19 * 60 + 57, -1);
    expect(raceTimeFor(50, 10000)).toBeCloseTo(41 * 60 + 21, -1);
    expect(Math.abs(raceTimeFor(50, 42195) - (3 * 3600 + 10 * 60 + 49))).toBeLessThan(15);
    expect(vdotFromRace(42195, 3.5 * 3600)).toBeCloseTo(44.6, 1);
    expect(thresholdPaceFor(50)).toBeGreaterThan(245);
    expect(thresholdPaceFor(50)).toBeLessThan(260);
  });
});

describe('estimateFromRun', () => {
  it('estimates fitness from pace and heart rate, and skips runs that say little', () => {
    // 5:22 /km at 73% of heart-rate reserve
    expect(estimateFromRun(run('2026-09-06', 5.4, 322, 148.4), athlete)!.vdot).toBeCloseTo(43.9, 0);
    expect(estimateFromRun(run('2026-09-06', 5.4, 322), athlete)).toBeNull();
    expect(estimateFromRun(run('2026-09-06', 5.4, 360, 125), athlete)).toBeNull(); // too easy to tell
    expect(estimateFromRun(run('2026-09-06', 10, 330, 150, { total_elevation_gain: 400 }), athlete)).toBeNull();
    expect(estimateFromRun(run('2026-09-06', 10, 330, 150, { sport_type: 'TrailRun' }), athlete)).toBeNull();
    // A race counts as it is, without heart rate
    expect(estimateFromRun(run('2026-09-06', 10, 270, undefined, { workout_type: 1 }), athlete)).toMatchObject({ kind: 'race', vdot: 45.3 });
  });
});

describe('predictRaces', () => {
  const now = new Date('2026-10-15T12:00:00Z');

  it('predicts the goal time from recent runs and compares it with the target', () => {
    const report = predictRaces(db([run('2026-10-10', 8, 320, 148), run('2026-10-05', 6, 315, 150), run('2026-09-30', 10, 330, 147)]), now);
    expect(report.current).toMatchObject({ basis: 'heart_rate', confidence: 'low', runsUsed: 3 });
    expect(report.goals).toHaveLength(1);
    const marathon = report.goals[0];
    expect(marathon.targetSeconds).toBe(3.5 * 3600);
    expect(['ahead', 'on_track', 'behind']).toContain(marathon.status);
    expect(marathon.enduranceNote).toMatch(/longest run in the last 6 weeks is 10 km/);
    expect(report.equivalents.map(e => e.label)).toEqual(['5K', '10K', 'Half marathon', 'Marathon']);
    expect(report.trend).toHaveLength(26);
    expect(report.trend[report.trend.length - 1].vdot).toBe(report.current!.vdot);
  });

  it('prefers a recent race and needs at least two runs otherwise', () => {
    const withRace = predictRaces(db([run('2026-10-10', 8, 320, 148), run('2026-10-04', 10, 255, undefined, { workout_type: 1, name: 'Stadtlauf' })]), now);
    expect(withRace.current).toMatchObject({ basis: 'race', confidence: 'high', race: { name: 'Stadtlauf' } });
    expect(withRace.goals[0].status).toBe('ahead');

    const tooFew = predictRaces(db([run('2026-10-10', 8, 320, 148)]), now);
    expect(tooFew.current).toBeNull();
    expect(tooFew.goals).toEqual([]);
  });
});
