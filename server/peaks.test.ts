import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DatabaseSchema, Peak, StravaActivity } from './types.js';
import { decodePolyline, distanceToRoute } from './geo.js';

// Summits come from the tile cache here; OpenStreetMap is never asked
const cachedTiles = new Map<string, Peak[]>();
vi.mock('./db.js', () => ({
  loadPeakTile: vi.fn(async (key: string) => cachedTiles.get(key) ?? null),
  savePeakTile: vi.fn(async () => {}),
}));

const { findClimbedPeaks, findKnownPeaks, isTileKey, peakNameMatches, peaksNear, tileKey } = await import('./peaks.js');
const { containsWords, normalizeName } = await import('./text.js');

// Google's polyline encoding, to build routes for the tests
function encode(points: [number, number][]): string {
  let out = '';
  let prev = [0, 0];
  for (const point of points) {
    for (const axis of [0, 1]) {
      const value = Math.round(point[axis] * 1e5);
      let delta = value - Math.round(prev[axis] * 1e5);
      delta = delta < 0 ? ~(delta << 1) : delta << 1;
      while (delta >= 0x20) {
        out += String.fromCharCode((0x20 | (delta & 0x1f)) + 63);
        delta >>= 5;
      }
      out += String.fromCharCode(delta + 63);
    }
    prev = point;
  }
  return out;
}

const guffert: Peak = { id: 26863070, name: 'Guffertspitze', ele: 2194, lat: 47.5462308, lon: 11.7886399 };
const neighbour: Peak = { id: 2, name: 'Schneidjoch', ele: 1811, lat: 47.5515, lon: 11.7586 };

function activity(id: number, sport: string, route: [number, number][]): StravaActivity {
  return {
    id,
    name: `${sport} ${id}`,
    type: sport,
    sport_type: sport,
    distance: 12000,
    moving_time: 18000,
    elapsed_time: 19000,
    total_elevation_gain: 1300,
    start_date: '2026-10-12T07:00:00Z',
    start_date_local: '2026-10-12T09:00:00Z',
    average_speed: 1,
    max_speed: 2,
    summary_polyline: encode(route),
  };
}

function sampleDb(activities: StravaActivity[]): DatabaseSchema {
  return {
    athlete: { id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 55, maxHeartRate: 183, thresholdPaceMinKm: '4:50', preferredUnits: 'km', autoSyncDaily: true },
    stravaAuth: { isConnected: true, clientId: '', clientSecret: '' },
    activities,
    goals: [],
    trainingPlan: null,
    swapRecommendations: [],
    chatMessages: [],
  };
}

// Up from the valley to 25 m below the summit cross and back down
const guffertHike: [number, number][] = [
  [47.5365, 11.7985],
  [47.5410, 11.7930],
  [47.5460, 11.7889],
  [47.5410, 11.7930],
  [47.5365, 11.7985],
];

describe('geo', () => {
  it('decodes Strava routes', () => {
    expect(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@')).toEqual([
      [38.5, -120.2],
      [40.7, -120.95],
      [43.252, -126.453],
    ]);
  });

  it('measures the distance from a point to the closest part of a route', () => {
    // 0.001 degrees of latitude north of an east-west segment is about 111 m
    expect(distanceToRoute([47.001, 11.5], [[47, 11.4], [47, 11.6]])).toBeCloseTo(111, 0);
  });
});

describe('findClimbedPeaks', () => {
  beforeEach(() => {
    cachedTiles.clear();
    cachedTiles.set(tileKey(guffert.lat, guffert.lon), [guffert, neighbour]);
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('OpenStreetMap must not be called'))));
  });

  it('counts summits the route passes, and not those nearby', async () => {
    const { peaks, failedAreas } = await findClimbedPeaks(sampleDb([activity(1, 'Hike', guffertHike)]));
    expect(failedAreas).toBe(0);
    expect(peaks.map(p => p.name)).toEqual(['Guffertspitze']);
    expect(peaks[0].climbs).toEqual([{ activityId: 1, date: '2026-10-12', name: 'Hike 1', sport: 'Hike' }]);
  });

  it('ignores rides and lists every climb of a summit', async () => {
    const db = sampleDb([activity(1, 'Hike', guffertHike), activity(2, 'Ride', guffertHike), activity(3, 'TrailRun', guffertHike)]);
    const { peaks } = await findClimbedPeaks(db);
    expect(peaks).toHaveLength(1);
    expect(peaks[0].climbs.map(c => c.activityId).sort()).toEqual([1, 3]);
  });

  it('reports areas whose summits could not be loaded', async () => {
    const elsewhere = activity(4, 'Hike', [[46.1, 7.6], [46.11, 7.61]]);
    const { peaks, failedAreas } = await findClimbedPeaks(sampleDb([elsewhere]));
    expect(peaks).toEqual([]);
    expect(failedAreas).toBeGreaterThan(0);
  });

  it('only accepts valid tile keys', () => {
    expect(isTileKey('190_47')).toBe(true);
    expect(isTileKey('-12_-700')).toBe(true);
    expect(isTileKey('400_0')).toBe(false);
    expect(isTileKey('1_2;drop')).toBe(false);
  });

  it('finds summits by name and lists those nearby with climbed status', async () => {
    const db = sampleDb([activity(1, 'Hike', guffertHike)]);
    // The 5 km circle around Guffert reaches into the tile to the west
    cachedTiles.set(tileKey(guffert.lat, guffert.lon - 0.1), []);
    await findClimbedPeaks(db);
    expect(findKnownPeaks('guffert').map(p => p.name)).toEqual(['Guffertspitze']);

    const { peaks, incomplete } = await peaksNear(db, guffert, 5);
    expect(incomplete).toBe(false);
    expect(peaks.map(p => [p.name, p.climbs.length > 0])).toEqual([
      ['Guffertspitze', true],
      ['Schneidjoch', false],
    ]);
    expect(peaks[1].distanceKm).toBe(2.3);
  });
});

describe('summit names', () => {
  it('ignores case, accents and ß', () => {
    expect(normalizeName('Großer Solstein')).toBe('grosser solstein');
    expect(containsWords('Salfeins Hike with Lisa', 'salfeins hike')).toBe(true);
    expect(containsWords('Morning Run', 'salfeins')).toBe(false);
    expect(peakNameMatches('Säuling', 'sauling')).toBe(true);
    expect(peakNameMatches('Hohe Munde (Ostgipfel)', 'hohe munde')).toBe(true);
    expect(peakNameMatches('Hohe Munde', 'Zugspitze')).toBe(false);
    expect(peakNameMatches('Zugspitze', 'ZUGSPITZE')).toBe(true);
    expect(peakNameMatches('Zugspitze', '')).toBe(false);
  });
});
