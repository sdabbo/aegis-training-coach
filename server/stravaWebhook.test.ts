import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DatabaseSchema, StravaActivity } from './types.js';

process.env.STRAVA_CLIENT_ID = '123';
process.env.STRAVA_CLIENT_SECRET = 'secret';

let users: Record<string, DatabaseSchema> = {};
vi.mock('./db.js', () => ({
  listUserIds: vi.fn(async () => Object.keys(users)),
  getUserDatabase: vi.fn(async (id: string) => users[id]),
  saveUserDatabase: vi.fn(async () => undefined),
}));

let stravaActivities: Record<number, StravaActivity> = {};
let accessWorks = true;
vi.mock('./strava.js', () => ({
  fetchActivity: vi.fn(async (_db: unknown, id: number) => (stravaActivities[id] ? { ...stravaActivities[id] } : null)),
  fetchMissingDetails: vi.fn(async () => 0),
  isSyncRunning: vi.fn(() => false),
  syncStravaActivities: vi.fn(async () => undefined),
  stravaAccessWorks: vi.fn(async () => accessWorks),
  renameStravaActivity: vi.fn(async () => 'ok'),
}));

const sent: { title: string; body: string; url: string; tag: string }[] = [];
vi.mock('./push.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./push.js')>()),
  sendPush: vi.fn(async (_db: unknown, message: { title: string; body: string; url: string; tag: string }) => {
    sent.push(message);
    return { sent: 1, removed: 0 };
  }),
}));

const { answerValidation, ensureWebhookSubscription, parseEvent, processEvent, webhookVerifyToken } = await import('./stravaWebhook.js');

const NOW = new Date('2026-10-15T08:30:00Z');

function run(overrides: Partial<StravaActivity> = {}): StravaActivity {
  return {
    id: 501,
    name: 'Morning Run',
    type: 'Run',
    sport_type: 'Run',
    distance: 8120,
    moving_time: 2580,
    elapsed_time: 2640,
    total_elevation_gain: 40,
    start_date: '2026-10-15T07:30:00Z',
    start_date_local: '2026-10-15T09:30:00',
    average_speed: 3.15,
    max_speed: 4,
    ...overrides,
  };
}

function sampleDb(): DatabaseSchema {
  return {
    athlete: {
      id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 55, maxHeartRate: 183, thresholdPaceMinKm: '4:50',
      preferredUnits: 'km', autoSyncDaily: true, timezone: 'Europe/Berlin', stravaAthleteId: 777,
    },
    stravaAuth: { isConnected: true, accessToken: 't', refreshToken: 'r', expiresAt: 9999999999 },
    activities: [],
    goals: [],
    trainingPlan: {
      id: 'p', goalId: 'g', goalTitle: '', title: '', startDate: '2026-10-12', endDate: '2026-10-18', createdAt: '',
      weeks: [{
        weekNumber: 1, startDate: '2026-10-12', endDate: '2026-10-18', phase: 'Base', focus: '', targetVolumeKm: 30,
        workouts: [
          { id: 'w-thu', date: '2026-10-15', title: 'Easy run', sport: 'Run', workoutType: 'easy', targetDistanceKm: 8, targetDurationMin: 45, description: '', status: 'planned' },
        ],
      }],
    },
    swapRecommendations: [],
    chatMessages: [],
    pushSubscriptions: [{ endpoint: 'https://push.example/1', keys: { p256dh: 'x', auth: 'y' }, createdAt: '' }],
  };
}

const event = (overrides: Record<string, unknown> = {}) =>
  parseEvent({ object_type: 'activity', object_id: 501, aspect_type: 'create', owner_id: 777, subscription_id: 42, event_time: 1, ...overrides })!;

beforeEach(() => {
  users = { u1: sampleDb() };
  stravaActivities = { 501: run() };
  accessWorks = true;
  sent.length = 0;
});

describe('validation', () => {
  it('echoes the challenge only with the right token', () => {
    const token = webhookVerifyToken();
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(answerValidation({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': 'abc' })).toBe('abc');
    expect(answerValidation({ 'hub.mode': 'subscribe', 'hub.verify_token': 'guess', 'hub.challenge': 'abc' })).toBeNull();
    expect(answerValidation({ 'hub.verify_token': token, 'hub.challenge': 'abc' })).toBeNull();
  });

  it('accepts only well-formed events', () => {
    expect(event()).toMatchObject({ object_type: 'activity', aspect_type: 'create', object_id: 501, owner_id: 777 });
    expect(parseEvent({ object_type: 'segment', object_id: 1, aspect_type: 'create', owner_id: 1, subscription_id: 1 })).toBeNull();
    expect(parseEvent({ object_type: 'activity', object_id: 'x', aspect_type: 'create', owner_id: 1, subscription_id: 1 })).toBeNull();
    expect(parseEvent(null)).toBeNull();
  });
});

describe('a new activity', () => {
  it('is added, matched with the plan, and gets one check-in', async () => {
    await processEvent(event(), NOW);
    const db = users.u1;
    expect(db.activities.map(a => a.id)).toEqual([501]);
    expect(db.activities[0].matchedWorkoutId).toBe('w-thu');
    // A planned run is named after its session on Strava
    expect(db.activities[0]).toMatchObject({ name: 'Easy run', nameBefore: 'Morning Run' });
    expect(db.activities[0].checkInSentAt).toBe(NOW.toISOString());
    expect(sent).toEqual([
      { title: 'Easy run done · 8.1 km', body: '8.1 of 8 km. How did it feel?', url: '/?activity=501#checkin', tag: 'check-in-501' },
    ]);

    // Strava sends an event again when it didn't get its answer in time
    await processEvent(event(), NOW);
    expect(db.activities).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('still gets its check-in when opening the app synced it before Strava’s event arrived', async () => {
    users.u1.activities = [run()];
    await processEvent(event(), NOW);
    expect(sent).toHaveLength(1);
    expect(users.u1.activities[0].checkInSentAt).toBe(NOW.toISOString());
    expect(users.u1.lastStravaEventAt).toBe(NOW.toISOString());
  });

  it('names a new personal best in the check-in', async () => {
    stravaActivities[501] = run({ bestEfforts: [{ meters: 1000, seconds: 230, prRank: 1 }, { meters: 5000, seconds: 1294, prRank: 1 }] });
    await processEvent(event(), NOW);
    expect(sent[0].body).toBe('New 5 km personal best: 21:34. 8.1 of 8 km. How did it feel?');
  });

  it('gets no check-in when it ended long ago, was rated, or the athlete turned check-ins off', async () => {
    stravaActivities[501] = run({ start_date: '2026-10-14T12:00:00Z' });
    await processEvent(event(), NOW);
    expect(users.u1.activities).toHaveLength(1);

    users = { u1: { ...sampleDb(), notificationSettings: { dailyWorkout: true, weeklyReview: true, checkIn: false, hour: 7 } } };
    stravaActivities[501] = run();
    await processEvent(event(), NOW);

    users = { u1: sampleDb() };
    stravaActivities[501] = run({ type: 'Walk', sport_type: 'Walk' });
    await processEvent(event(), NOW);
    expect(sent).toEqual([]);
  });

  it('is ignored for another subscription or an athlete the app doesn’t know', async () => {
    await ensureWebhookSubscriptionWith([{ id: 42, callback_url: 'https://aegis.example/strava/webhook' }]);
    await processEvent(event({ subscription_id: 41 }), NOW);
    await processEvent(event({ owner_id: 778 }), NOW);
    expect(users.u1.activities).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe('changes in Strava', () => {
  it('updates a known activity and keeps the athlete’s rating', async () => {
    users.u1.activities = [{ ...run(), feedback: { feeling: 'good', updatedAt: '' }, checkInSentAt: 'earlier', autoNamedAt: 'then', nameBefore: 'Morning Run' }];
    stravaActivities[501] = run({ name: 'Easy loop' });
    await processEvent(event({ aspect_type: 'update', updates: { title: 'Easy loop' } }), NOW);
    expect(users.u1.activities[0]).toMatchObject({ name: 'Easy loop', feedback: { feeling: 'good' }, checkInSentAt: 'earlier', autoNamedAt: 'then', nameBefore: 'Morning Run' });
    expect(sent).toEqual([]);
  });

  it('removes a deleted activity and frees the workout it completed', async () => {
    await processEvent(event(), NOW);
    expect(users.u1.trainingPlan!.weeks[0].workouts[0].status).toBe('completed');
    await processEvent(event({ aspect_type: 'delete' }), NOW);
    const workout = users.u1.trainingPlan!.weeks[0].workouts[0];
    expect(users.u1.activities).toEqual([]);
    expect(workout).toMatchObject({ status: 'planned', matchedActivityId: undefined, compliance: undefined });
  });

  it('disconnects only when Strava confirms the access was revoked', async () => {
    const revoke = event({ object_type: 'athlete', object_id: 777, aspect_type: 'update', updates: { authorized: 'false' } });
    await processEvent(revoke, NOW);
    expect(users.u1.stravaAuth.isConnected).toBe(true);

    accessWorks = false;
    await processEvent(revoke, NOW);
    expect(users.u1.stravaAuth).toMatchObject({ isConnected: false, accessToken: undefined, refreshToken: undefined });
  });
});

// ---------- Subscription ----------

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function ensureWebhookSubscriptionWith(existing: { id: number; callback_url: string }[], createdId = 43) {
  const calls: { method: string; url: string; body?: string }[] = [];
  globalThis.fetch = vi.fn(async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', url: String(url), body: init?.body?.toString() });
    return new Response(JSON.stringify(init?.method === 'POST' ? { id: createdId } : existing), { status: 200 });
  }) as any;
  const id = await ensureWebhookSubscription('https://aegis.example');
  return { id, calls };
}

describe('the subscription', () => {
  it('reuses the one for this server', async () => {
    const { id, calls } = await ensureWebhookSubscriptionWith([{ id: 42, callback_url: 'https://aegis.example/strava/webhook' }]);
    expect(id).toBe(42);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('client_id=123');
  });

  it('is created when the Strava app has none', async () => {
    const { id, calls } = await ensureWebhookSubscriptionWith([]);
    expect(id).toBe(43);
    expect(calls[1].method).toBe('POST');
    expect(calls[1].body).toContain(`callback_url=${encodeURIComponent('https://aegis.example/strava/webhook')}`);
    expect(calls[1].body).toContain(`verify_token=${webhookVerifyToken()}`);
  });

  it('leaves another deployment’s subscription alone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { id, calls } = await ensureWebhookSubscriptionWith([{ id: 7, callback_url: 'https://other.example/strava/webhook' }]);
    expect(id).toBeNull();
    expect(calls).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
