import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DatabaseSchema, StravaActivity } from './types.js';

let listener: ((db: DatabaseSchema, added: StravaActivity[]) => void) | undefined;
vi.mock('./strava.js', () => ({ onActivitiesAdded: vi.fn((l: typeof listener) => (listener = l)) }));
const saved: string[] = [];
vi.mock('./db.js', () => ({
  userIdOf: vi.fn(() => 'u1'),
  saveUserDatabase: vi.fn(async (id: string) => void saved.push(id)),
  loadPeakTile: vi.fn(async () => null),
  savePeakTile: vi.fn(async () => undefined),
}));
const sent: { title: string; body: string }[] = [];
vi.mock('./push.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./push.js')>()),
  sendPush: vi.fn(async (_db: unknown, message: { title: string; body: string }) => {
    sent.push(message);
    return { sent: 1, removed: 0 };
  }),
}));

const { watchNewActivities } = await import('./checkIns.js');

const now = Date.now();
const run = (id: number, endedHoursAgo: number): StravaActivity => ({
  id, name: 'Lunch Run', type: 'Run', sport_type: 'Run', distance: 10000, moving_time: 3000, elapsed_time: 3000,
  total_elevation_gain: 50, start_date: new Date(now - endedHoursAgo * 3600e3 - 3000e3).toISOString(),
  start_date_local: '2026-10-18T12:00:00', average_speed: 3.3, max_speed: 4,
});

function sampleDb(activities: StravaActivity[]): DatabaseSchema {
  return {
    athlete: { id: 'u1', firstname: '', lastname: '', restingHeartRate: 55, maxHeartRate: 185, thresholdPaceMinKm: '5:00', preferredUnits: 'km', autoSyncDaily: true },
    stravaAuth: { isConnected: true },
    activities, goals: [], trainingPlan: null, swapRecommendations: [], chatMessages: [],
    pushSubscriptions: [{ endpoint: 'https://push.example/1', keys: { p256dh: 'x', auth: 'y' }, createdAt: '' }],
  };
}

beforeEach(() => {
  sent.length = 0;
  saved.length = 0;
});

describe('check-ins after a sync', () => {
  it('go out for runs a sync found, once, and are saved', async () => {
    watchNewActivities();
    const fresh = run(1, 1);
    const old = run(2, 30);
    const db = sampleDb([fresh, old]);
    listener!(db, [fresh, old]);
    await vi.waitFor(() => expect(saved).toEqual(['u1']));
    expect(sent.map(m => m.title)).toEqual(['Lunch Run · 10 km']);
    expect(fresh.checkInSentAt).toBeTruthy();
    expect(old.checkInSentAt).toBeUndefined();

    listener!(db, [fresh]);
    await new Promise(r => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
  });
});
