import { describe, it, expect } from 'vitest';
import type { DatabaseSchema, StravaActivity } from './types.js';
import { formatTime, needsBestEfforts, newBests, personalBests, shoesStale, toBestEfforts, toShoes } from './records.js';

function run(id: number, date: string, overrides: Partial<StravaActivity> = {}): StravaActivity {
  return {
    id,
    name: `Run ${id}`,
    type: 'Run',
    sport_type: 'Run',
    distance: 10500,
    moving_time: 3000,
    elapsed_time: 3050,
    total_elevation_gain: 20,
    start_date: `${date}T07:00:00Z`,
    start_date_local: `${date}T09:00:00`,
    average_speed: 3.5,
    max_speed: 4.5,
    ...overrides,
  };
}

// As Strava sends them in the detailed activity
const stravaEfforts = [
  { name: '400m', distance: 400, elapsed_time: 88, pr_rank: null },
  { name: '1k', distance: 1000, elapsed_time: 231, pr_rank: 2 },
  { name: '1 mile', distance: 1609.3, elapsed_time: 375, pr_rank: null },
  { name: '5k', distance: 5000, elapsed_time: 1294, pr_rank: 1 },
  { name: '10k', distance: 10000, elapsed_time: 2650, pr_rank: null },
];

describe('best efforts', () => {
  it('keeps the shown distances, matched despite Strava’s rounding', () => {
    expect(toBestEfforts(stravaEfforts)).toEqual([
      { meters: 1000, seconds: 231, prRank: 2 },
      { meters: 1609.34, seconds: 375, prRank: null },
      { meters: 5000, seconds: 1294, prRank: 1 },
      { meters: 10000, seconds: 2650, prRank: null },
    ]);
    expect(toBestEfforts([{ distance: 21097, elapsed_time: 5900 }, { distance: 'x' }])).toEqual([
      { meters: 21097.5, seconds: 5900, prRank: null },
    ]);
  });

  it('takes the fastest effort per distance, the earlier run on a tie', () => {
    const activities = [
      run(3, '2026-09-01', { bestEfforts: [{ meters: 5000, seconds: 1294, prRank: 1 }] }),
      run(2, '2026-05-01', { bestEfforts: [{ meters: 5000, seconds: 1294, prRank: 1 }, { meters: 10000, seconds: 2700, prRank: 1 }] }),
      run(1, '2025-05-01', { bestEfforts: [{ meters: 5000, seconds: 1330, prRank: 1 }, { meters: 1000, seconds: 231, prRank: 1 }] }),
    ];
    expect(personalBests(activities).map(b => [b.label, b.seconds, b.activityId, b.date])).toEqual([
      ['1 km', 231, 1, '2025-05-01'],
      ['5 km', 1294, 2, '2026-05-01'],
      ['10 km', 2700, 2, '2026-05-01'],
    ]);
  });

  it('names the distances a run was the fastest ever on, shortest first', () => {
    expect(newBests(run(1, '2026-10-15', { bestEfforts: toBestEfforts(stravaEfforts) }))).toEqual([{ label: '5 km', seconds: 1294 }]);
    expect(newBests(run(1, '2026-10-15'))).toEqual([]);
  });

  it('are fetched for runs of at least 1 km that don’t have them yet', () => {
    expect(needsBestEfforts(run(1, '2026-10-15'))).toBe(true);
    expect(needsBestEfforts(run(1, '2026-10-15', { bestEfforts: [] }))).toBe(false);
    expect(needsBestEfforts(run(1, '2026-10-15', { distance: 800 }))).toBe(false);
    expect(needsBestEfforts(run(1, '2026-10-15', { type: 'Ride', sport_type: 'Ride' }))).toBe(false);
  });

  it('formats times like a race result', () => {
    expect(formatTime(1294)).toBe('21:34');
    expect(formatTime(5900)).toBe('1:38:20');
  });
});

describe('shoes', () => {
  it('come from the detailed athlete only', () => {
    expect(toShoes({ id: 1, resource_state: 2 })).toBeNull();
    expect(
      toShoes({
        shoes: [
          { id: 'g1', name: 'Pegasus 41', distance: 612345.6, primary: true },
          { id: 'g2', name: '', brand_name: 'Hoka', model_name: 'Speedgoat', distance: 120000, primary: false, retired: true },
        ],
      })
    ).toEqual([
      { id: 'g1', name: 'Pegasus 41', meters: 612345.6, primary: true, retired: false },
      { id: 'g2', name: 'Hoka Speedgoat', meters: 120000, primary: false, retired: true },
    ]);
  });

  it('are fetched again when old or after a new run', () => {
    const now = new Date('2026-10-15T12:00:00Z');
    const db = { activities: [run(1, '2026-10-14')], shoes: { fetchedAt: '2026-10-15T10:00:00Z', items: [] } } as unknown as DatabaseSchema;
    expect(shoesStale(db, now)).toBe(false);
    expect(shoesStale({ ...db, shoes: undefined }, now)).toBe(true);
    expect(shoesStale({ ...db, shoes: { fetchedAt: '2026-10-15T05:00:00Z', items: [] } }, now)).toBe(true);
    expect(shoesStale({ ...db, activities: [run(2, '2026-10-15', { start_date: '2026-10-15T10:30:00Z' })] }, now)).toBe(true);
  });
});
