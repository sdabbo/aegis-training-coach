import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DatabaseSchema, PlannedWorkout } from './types.js';
import { connectIntervals, plannedEvents, pushPlan, workoutText } from './intervals.js';

const athlete = {
  id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 55, maxHeartRate: 185, thresholdPaceMinKm: '4:50',
  preferredUnits: 'km' as const, autoSyncDaily: true, timezone: 'Europe/Berlin',
};

const intervals: PlannedWorkout = {
  id: 'w-thu', date: '2026-10-22', title: 'Threshold intervals', sport: 'Run', workoutType: 'intervals',
  targetDistanceKm: 10, targetDurationMin: 0, description: 'Hold back on the first rep.\n- keep it smooth', status: 'planned',
  steps: [
    { kind: 'warmup', intensity: 'easy', durationMin: 15, targetPace: '5:45-6:15' },
    { kind: 'work', intensity: 'threshold', repeat: 5, steps: [
      { kind: 'work', intensity: 'threshold', distanceKm: 1, targetPace: '4:45-4:55' },
      { kind: 'recovery', intensity: 'recovery', durationMin: 1.5, targetHr: '120-135 bpm' },
    ] },
    { kind: 'cooldown', intensity: 'easy', distanceKm: 0.8 },
  ],
};

function sampleDb(workouts: PlannedWorkout[] = [intervals]): DatabaseSchema {
  return {
    athlete,
    stravaAuth: { isConnected: false },
    activities: [],
    goals: [],
    trainingPlan: {
      id: 'p1', goalId: 'g', goalTitle: '', title: '', startDate: '2026-10-19', endDate: '2026-11-15', createdAt: '',
      weeks: [{ weekNumber: 1, startDate: '2026-10-19', endDate: '2026-11-15', phase: 'Base', focus: '', targetVolumeKm: 40, workouts }],
    },
    swapRecommendations: [],
    chatMessages: [],
    intervals: { apiKey: 'key123456', connectedAt: '', sent: {} },
  };
}

const NOW = new Date('2026-10-20T08:00:00Z');

describe('workout text', () => {
  it('writes steps, repeats and target paces in intervals.icu’s format', () => {
    expect(workoutText(intervals, athlete)).toBe(
      [
        'Hold back on the first rep.',
        '• keep it smooth',
        '',
        '- Warm up 15m 5:45-6:15/km Pace',
        '',
        '5x',
        '- Threshold 1km 4:45-4:55/km Pace',
        '- Recovery 1m30s 65-73% HR',
        '',
        '- Cool down 800mtr',
      ].join('\n')
    );
  });

  it('steers easy running by heart rate and fast work by pace, as chosen', () => {
    const tempo: PlannedWorkout = {
      ...intervals,
      description: '',
      steps: [
        { kind: 'warmup', intensity: 'easy', durationMin: 15, targetPace: '5:45-6:15', targetHr: '133-146 bpm' },
        { kind: 'work', intensity: 'threshold', durationMin: 20, targetPace: '4:45-4:55', targetHr: '157-170 bpm' },
        { kind: 'work', intensity: 'interval', repeat: 4, steps: [
          { kind: 'work', intensity: 'interval', distanceKm: 0.8, targetPace: '4:25-4:35', targetHr: '170-183 bpm' },
          { kind: 'recovery', intensity: 'recovery', durationMin: 2, targetPace: '6:40-7:10', targetHr: '119-132 bpm' },
        ] },
        { kind: 'cooldown', intensity: 'easy', durationMin: 10, targetPace: '5:45-6:15', targetHr: '133-146 bpm' },
      ],
    };
    const lines = (mode: 'mixed' | 'heart_rate' | 'pace', maxHr?: number) => workoutText(tempo, athlete, { mode, maxHr }).split('\n');
    // Mixed: warm-up and cool-down by heart rate; the tempo block, reps and short jogs by pace
    expect(lines('mixed')).toEqual([
      '- Warm up 15m 72-79% HR',
      '- Threshold 20m 4:45-4:55/km Pace',
      '',
      '4x',
      '- Interval 800mtr 4:25-4:35/km Pace',
      '- Recovery 2m 6:40-7:10/km Pace',
      '',
      '- Cool down 10m 72-79% HR',
    ]);
    // Heart rate: the 20-minute tempo block too; 3-minute reps and 2-minute jogs are too short for it
    expect(lines('heart_rate')[1]).toBe('- Threshold 20m 85-92% HR');
    expect(lines('heart_rate')[4]).toBe('- Interval 800mtr 4:25-4:35/km Pace');
    expect(lines('pace')[0]).toBe('- Warm up 15m 5:45-6:15/km Pace');
    // Shares of intervals.icu's own max heart rate, so the watch shows the same beats
    expect(lines('mixed', 190)[0]).toBe('- Warm up 15m 70-77% HR');
  });

  it('describes a run without steps by its distance and pace', () => {
    const easy = { ...intervals, steps: undefined, description: '', targetDistanceKm: 8, targetPace: '5:30 - 5:50 min/km' };
    // A steady run without steps goes by its heart-rate zone unless pace is chosen
    const steady = { ...easy, workoutType: 'easy' as const, targetHrZone: 'Zone 2 (easy): 133-146 bpm' };
    expect(workoutText(steady, athlete)).toBe('- 8km 72-79% HR');
    expect(workoutText(steady, athlete, { mode: 'pace' })).toBe('- 8km 5:30-5:50/km Pace');
    expect(workoutText(easy, athlete)).toBe('- 8km 5:30-5:50/km Pace');
  });
});

describe('the runs to send', () => {
  it('are the planned runs of the next two weeks', () => {
    const db = sampleDb([
      intervals,
      { ...intervals, id: 'w-past', date: '2026-10-19' },
      { ...intervals, id: 'w-far', date: '2026-11-03' },
      { ...intervals, id: 'w-ride', sport: 'Ride' },
      { ...intervals, id: 'w-done', status: 'completed' },
      { ...intervals, id: 'w-last', date: '2026-11-02' },
    ]);
    const events = plannedEvents(db, NOW);
    expect(events.map(e => e.key)).toEqual(['aegis-p1-w-thu', 'aegis-p1-w-last']);
    expect(events[0].event).toMatchObject({ category: 'WORKOUT', type: 'Run', name: 'Threshold intervals', start_date_local: '2026-10-22T00:00:00', target: 'PACE' });
  });
});

// ---------- Talking to intervals.icu ----------

let calls: { method: string; path: string; body: any }[] = [];
let failDelete = false;
let nextId = 100;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  failDelete = false;
  nextId = 100;
  globalThis.fetch = vi.fn(async (url: any, init?: any) => {
    const path = String(url).replace('https://intervals.icu/api/v1/athlete/0', '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method ?? 'GET', path, body });
    if (init?.headers?.Authorization !== `Basic ${Buffer.from('API_KEY:key123456').toString('base64')}`) return new Response('{}', { status: 401 });
    if (path === '/events/bulk-delete') return failDelete ? new Response('busy', { status: 503 }) : Response.json({ eventsDeleted: body.length });
    if (path.startsWith('/events/bulk')) return Response.json(body.map((e: any) => ({ ...e, id: nextId++ })));
    if (path === '') return Response.json({ id: 'i1', name: 'Alex M', icu_garmin_upload_workouts: true, sportSettings: [{ id: 7, types: ['Run', 'TrailRun'], threshold_pace: null }] });
    return Response.json({});
  }) as any;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('sending', () => {
  it('creates new runs once and leaves unchanged ones alone', async () => {
    const db = sampleDb();
    expect(await pushPlan(db, NOW)).toEqual({ created: 1, deleted: 0 });
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['POST /events/bulk?upsert=true']);
    expect(db.intervals!.sent['aegis-p1-w-thu']).toMatchObject({ eventId: 100, date: '2026-10-22' });
    expect(db.intervals!.lastPush).toMatchObject({ ok: true, message: '1 run on your intervals.icu calendar' });

    calls = [];
    expect(await pushPlan(db, NOW)).toEqual({ created: 0, deleted: 0 });
    expect(calls).toEqual([]);
  });

  it('deletes and recreates a changed run, and deletes one that left the plan', async () => {
    const db = sampleDb([intervals, { ...intervals, id: 'w-sat', date: '2026-10-24' }]);
    await pushPlan(db, NOW);
    db.trainingPlan!.weeks[0].workouts = [{ ...intervals, title: 'Threshold intervals (shorter)' }];
    calls = [];
    expect(await pushPlan(db, NOW)).toEqual({ created: 1, deleted: 2 });
    expect(calls[0]).toEqual({ method: 'PUT', path: '/events/bulk-delete', body: [{ id: 100 }, { id: 101 }] });
    expect(Object.keys(db.intervals!.sent)).toEqual(['aegis-p1-w-thu']);
  });

  it('leaves past and completed runs on the calendar', async () => {
    const db = sampleDb();
    await pushPlan(db, NOW);
    db.trainingPlan!.weeks[0].workouts[0] = { ...intervals, status: 'completed' };
    calls = [];
    await pushPlan(db, NOW);
    expect(calls).toEqual([]);
    expect(db.intervals!.sent).toEqual({});
  });

  it('keeps track of a run whose deletion failed, and notices a rejected key', async () => {
    const db = sampleDb();
    await pushPlan(db, NOW);
    db.trainingPlan!.weeks[0].workouts[0] = { ...intervals, title: 'Changed' };
    failDelete = true;
    await expect(pushPlan(db, NOW)).rejects.toThrow();
    expect(db.intervals!.sent['aegis-p1-w-thu'].eventId).toBe(100);
    expect(db.intervals!.lastPush).toMatchObject({ ok: false });

    db.intervals!.apiKey = 'revoked1';
    await expect(pushPlan(db, NOW)).rejects.toThrow();
    expect(db.intervals!.keyRejected).toBe(true);
  });
});

describe('connecting', () => {
  it('sets the threshold pace Garmin targets need, then sends the plan', async () => {
    const db = sampleDb();
    db.intervals = undefined;
    const link = await connectIntervals(db, 'key123456', NOW);
    expect(link).toMatchObject({ athleteName: 'Alex M', garminUpload: true });
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual(['GET ', 'PUT /sport-settings/7', 'POST /events/bulk?upsert=true']);
    expect(calls[1].body.threshold_pace).toBeCloseTo(1000 / 290, 5);
  });
});
