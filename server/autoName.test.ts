import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DatabaseSchema, Peak, StravaActivity } from './types.js';
import type { LatLng } from './geo.js';

const renamed: { id: number; name: string }[] = [];
let renameResult: 'ok' | 'forbidden' = 'ok';
vi.mock('./strava.js', () => ({
  renameStravaActivity: vi.fn(async (_db: unknown, id: number, name: string) => {
    if (renameResult === 'ok') renamed.push({ id, name });
    return renameResult;
  }),
}));
let summits: Peak[] = [];
vi.mock('./photos.js', () => ({ activitySummits: vi.fn(async () => ({ summits, incomplete: false })) }));
let tour: string | null = null;
vi.mock('./tours.js', async importOriginal => ({ ...(await importOriginal<typeof import('./tours.js')>()), findTour: vi.fn(async () => tour) }));
vi.mock('./peaks.js', () => ({ runOverpass: vi.fn() }));

const { nameNewActivity, summitsName } = await import('./autoName.js');
const { bestTour } = await import('./tours.js');

const alpspitze = { id: 1, name: 'Alpspitze', ele: 2628, lat: 47.41, lon: 11.05 };
const osterfelder = { id: 2, name: 'Osterfelderkopf', ele: 2060, lat: 47.43, lon: 11.06 };
const hochblassen = { id: 3, name: 'Hochblassen', ele: 2706, lat: 47.42, lon: 11.04 };

const hike: StravaActivity = {
  id: 11, name: 'Morning Hike', type: 'Hike', sport_type: 'Hike', distance: 5940, moving_time: 8567, elapsed_time: 20778,
  total_elevation_gain: 614, start_date: '2026-10-18T08:31:00Z', start_date_local: '2026-10-18T10:31:00', average_speed: 0.7, max_speed: 2,
  summary_polyline: '_p~iF~ps|U_ulLnnqC',
};

function sampleDb(activities: StravaActivity[]): DatabaseSchema {
  return {
    athlete: { id: 'u', firstname: '', lastname: '', restingHeartRate: 55, maxHeartRate: 185, thresholdPaceMinKm: '5:00', preferredUnits: 'km', autoSyncDaily: true },
    stravaAuth: { isConnected: true, scope: 'read,activity:read_all,activity:write,profile:read_all' },
    activities,
    goals: [],
    trainingPlan: {
      id: 'p', goalId: 'g', goalTitle: '', title: '', startDate: '2026-10-12', endDate: '2026-10-18', createdAt: '',
      weeks: [{ weekNumber: 1, startDate: '2026-10-12', endDate: '2026-10-18', phase: 'Base', focus: '', targetVolumeKm: 30, workouts: [
        { id: 'w-sun', date: '2026-10-18', title: 'Long run', sport: 'Run', workoutType: 'long_run', targetDistanceKm: 18, targetDurationMin: 110, description: '', status: 'completed' },
      ] }],
    },
    swapRecommendations: [],
    chatMessages: [],
  };
}

beforeEach(() => {
  renamed.length = 0;
  renameResult = 'ok';
  summits = [];
  tour = null;
});

describe('names', () => {
  it('lists up to the three highest summits', () => {
    expect(summitsName([osterfelder])).toBe('Osterfelderkopf');
    expect(summitsName([osterfelder, alpspitze])).toBe('Alpspitze & Osterfelderkopf');
    expect(summitsName([osterfelder, alpspitze, hochblassen, { ...osterfelder, id: 4, name: 'Bernadeinkopf', ele: 1800 }])).toBe(
      'Hochblassen, Alpspitze & Osterfelderkopf'
    );
    expect(summitsName([])).toBeNull();
  });
});

describe('naming a new upload', () => {
  it('names a hike after its tour, else its summits, once', async () => {
    const a = { ...hike };
    const db = sampleDb([a]);
    tour = 'Mittenwalder Höhenweg';
    summits = [alpspitze];
    await nameNewActivity(db, a, new Date('2026-10-18T17:00:00Z'));
    expect(renamed).toEqual([{ id: 11, name: 'Mittenwalder Höhenweg' }]);
    expect(a).toMatchObject({ name: 'Mittenwalder Höhenweg', nameBefore: 'Morning Hike', autoNamedAt: '2026-10-18T17:00:00.000Z' });

    // Strava sends the creation again: nothing more happens
    await nameNewActivity(db, a);
    expect(renamed).toHaveLength(1);

    const b = { ...hike, id: 12 };
    tour = null;
    summits = [osterfelder, alpspitze];
    await nameNewActivity(sampleDb([b]), b);
    expect(renamed[1]).toEqual({ id: 12, name: 'Alpspitze & Osterfelderkopf' });
  });

  it('names a planned run after its session, but not a race or an unplanned run', async () => {
    const run = { ...hike, id: 21, name: 'Afternoon Run', type: 'Run', sport_type: 'Run', matchedWorkoutId: 'w-sun' };
    await nameNewActivity(sampleDb([run]), run);
    expect(renamed).toEqual([{ id: 21, name: 'Long run' }]);

    const race = { ...run, id: 22, workout_type: 1 };
    const unplanned = { ...run, id: 23, matchedWorkoutId: undefined };
    await nameNewActivity(sampleDb([race]), race);
    await nameNewActivity(sampleDb([unplanned]), unplanned);
    expect(renamed).toHaveLength(1);
  });

  it('asks for permission instead when Strava may not be changed, and stays off when turned off', async () => {
    summits = [alpspitze];
    const a = { ...hike };
    const db = sampleDb([a]);
    renameResult = 'forbidden';
    await nameNewActivity(db, a);
    expect(a.name).toBe('Morning Hike');
    expect(db.activityNaming).toEqual({ enabled: true, needsPermission: true });

    renameResult = 'ok';
    const readOnly = sampleDb([{ ...hike }]);
    readOnly.stravaAuth.scope = 'read,activity:read_all';
    await nameNewActivity(readOnly, readOnly.activities[0]);
    const off = sampleDb([{ ...hike }]);
    off.activityNaming = { enabled: false };
    await nameNewActivity(off, off.activities[0]);
    expect(renamed).toEqual([]);
    expect(readOnly.activityNaming?.needsPermission).toBe(true);
  });
});

describe('finding the tour', () => {
  // A loop of about 6 km around a square
  const square = (lat: number, lng: number, size: number): LatLng[] => [
    [lat, lng], [lat + size, lng], [lat + size, lng + size], [lat, lng + size], [lat, lng],
  ];
  const route = square(47.4, 11.0, 0.013);

  it('picks the route the activity followed, not a long trail it touched or a route nearby', () => {
    const tours = [
      { name: 'Long-distance trail', ways: [[[47.4, 10.5], [47.4, 11.0], [47.413, 11.0], [47.413, 11.5]] as LatLng[]] },
      { name: 'Other loop', ways: [square(47.43, 11.03, 0.01)] },
      { name: 'Höhenweg', ways: [route.slice(0, 3), route.slice(2)] },
    ];
    expect(bestTour(route, tours)).toBe('Höhenweg');
    expect(bestTour(route, tours.slice(0, 2))).toBeNull();
    // Half of the tour isn't enough
    expect(bestTour(route.slice(0, 3), [{ name: 'Höhenweg', ways: [route] }])).toBeNull();
  });
});
