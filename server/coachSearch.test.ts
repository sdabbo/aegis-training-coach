import { describe, it, expect, vi } from 'vitest';
import type { DatabaseSchema, StravaActivity } from './types.js';

// Summits come from OpenStreetMap; here the athlete climbed the Alpspitze on two hikes named otherwise
vi.mock('./peaks.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./peaks.js')>()),
  findClimbedPeaks: async () => ({
    peaks: [{ id: 1, name: 'Alpspitze', ele: 2628, lat: 47.4, lon: 11.0, climbs: [{ activityId: 2 }, { activityId: 3 }] }],
    failedAreas: 0,
    loadingAreas: 0,
  }),
}));

const { executeCoachTool } = await import('./coachTools.js');

const hike = (id: number, name: string): StravaActivity => ({
  id, name, type: 'Hike', sport_type: 'Hike', distance: 5000, moving_time: 6000, elapsed_time: 7000, total_elevation_gain: 800,
  start_date: '2026-08-26T07:00:00Z', start_date_local: `2026-08-${10 + id}T09:00:00Z`, average_speed: 0.8, max_speed: 2,
});

describe('find_activities', () => {
  it('finds activities by a summit they reached, whatever they are called', async () => {
    const db = {
      athlete: { id: 'u1' }, stravaAuth: { isConnected: false }, goals: [], trainingPlan: null, swapRecommendations: [], chatMessages: [],
      activities: [hike(1, 'Alpspitze'), hike(2, 'Morning Hike'), hike(3, 'Alpspitz  Ferrata'), hike(4, 'Zugspitze')],
    } as unknown as DatabaseSchema;
    const { result } = await executeCoachTool(db, 'find_activities', { query: 'Alpspitze' }, { userId: 'u1', turn: 1 });
    const found = (result.activities as any[]).map(a => [a.name, a.reachedSummit]);
    expect(found).toEqual([
      ['Alpspitz  Ferrata', 'Alpspitze'],
      ['Morning Hike', 'Alpspitze'],
      ['Alpspitze', undefined],
    ]);
  });
});
