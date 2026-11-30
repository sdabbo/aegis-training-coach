import { describe, it, expect, vi, afterEach } from 'vitest';
import type { DatabaseSchema, Goal, StravaActivity } from './types.js';
import { buildEnginePlan } from './planEngine.js';
import { runMatchingAndSwapEngine } from './engine.js';
import { GarminKeyRejected, connectGarmin, mergeRecovery, readiness, syncGarmin } from './garmin.js';

const goal: Goal = {
  id: 'g1', title: 'Spring Marathon', eventType: 'marathon', targetDate: '2027-04-25', targetTime: '03:15:00',
  currentFitnessLevel: 'intermediate', targetWeeklyVolumeKm: 0, priority: 'A', createdAt: '',
};

function sampleDb(): DatabaseSchema {
  const db: DatabaseSchema = {
    athlete: { id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 50, maxHeartRate: 185, thresholdPaceMinKm: '4:30', preferredUnits: 'km', autoSyncDaily: true, timezone: 'Europe/Berlin' },
    stravaAuth: { isConnected: false },
    activities: [],
    goals: [goal],
    trainingPlan: null,
    swapRecommendations: [],
    chatMessages: [],
  };
  db.trainingPlan = buildEnginePlan(db, goal, { settings: { runDays: 5, peakWeeklyKm: 60 } }, new Date('2026-12-07T08:00:00'));
  return db;
}

const jwt = (exp: number) => `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`;

// Garmin's answers by path; the token endpoint gives a JWT valid for a day
function garminFetch(answers: Record<string, unknown>, calls: string[] = []) {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname.endsWith('/personal-api-key/token')) {
      if ((init?.headers as Record<string, string>).Authorization !== 'ApiKey good-key-0123456789') return new Response('no', { status: 401 });
      return new Response(jwt(Date.now() / 1000 + 86400));
    }
    const key = Object.keys(answers).find(path => url.pathname.startsWith(path));
    if (!key) return new Response('', { status: 404 });
    return new Response(JSON.stringify(answers[key]), { headers: { 'Content-Type': 'application/json' } });
  });
}

afterEach(() => vi.unstubAllGlobals());

// A hills session and a free day in its week, where the athlete ran it
function hillsWeek(db: DatabaseSchema) {
  for (const week of db.trainingPlan!.weeks) {
    const hills = week.workouts.find(w => w.title.startsWith('Hills'));
    const free = week.workouts.find(w => w.sport !== 'Run' || w.workoutType === 'rest');
    if (hills && free) return { hills, freeDay: free.date };
  }
  throw new Error('No hills week');
}

function stravaRun(id: number, startUtc: string, km: number): StravaActivity {
  return {
    id, name: 'Evening Run', type: 'Run', sport_type: 'Run', distance: km * 1000, moving_time: km * 330, elapsed_time: km * 340,
    total_elevation_gain: 90, start_date: startUtc, start_date_local: startUtc.replace('Z', ''), average_speed: 3, max_speed: 4,
  };
}

describe('Garmin activities', () => {
  it('adds the watch data to the Strava activity of the same start, and counts the run as the workout the watch ran', async () => {
    const db = sampleDb();
    const { hills, freeDay } = hillsWeek(db);
    const strava = stravaRun(1, `${freeDay}T16:30:05Z`, 4);
    const other = { ...stravaRun(2, `${freeDay}T07:00:00Z`, 20), name: 'Morning Ride', type: 'Ride', sport_type: 'Ride' };
    db.activities = [strava, other];
    runMatchingAndSwapEngine(db);
    expect(strava.matchedWorkoutId).toBeUndefined();

    const calls: string[] = [];
    vi.stubGlobal('fetch', garminFetch({
      '/activitylist-service/activities/search/activities': [
        {
          activityId: 9001, activityName: 'Munich Running', startTimeGMT: `${freeDay} 16:30:00`, activityType: { typeKey: 'running' },
          distance: 4020, aerobicTrainingEffect: 3.1, anaerobicTrainingEffect: 1.8, trainingEffectLabel: 'VO2MAX', activityTrainingLoad: 112.4,
          avgGroundContactTime: 241, averageRunningCadenceInStepsPerMinute: 172,
        },
      ],
      '/activity-service/activity/9001/workouts': [{ workoutId: 55, workoutName: hills.title.replace('×', 'x') }],
      '/usersummary-service/v2/dailysummaries': { data: [] },
      '/hrv-service/hrv/daily': { hrvSummaries: [] },
      '/sleep-service/sleep/dailySleep': null,
      '/biometric-service/heartRateZones/v2': [{ sport: 'DEFAULT', maxHeartRateUsed: 188, restingHeartRateUsed: 46 }],
    }, calls));

    await connectGarmin(db, 'good-key-0123456789', new Date(`${freeDay}T19:00:00Z`));
    // Matched by start time, not added: the app still has the two Strava activities
    expect(db.activities).toHaveLength(2);
    expect(strava.garmin).toMatchObject({ activityId: 9001, workoutName: hills.title.replace('×', 'x'), aerobicEffect: 3.1, trainingLoad: 112.4, groundContactMs: 241 });
    expect(other.garmin).toBeUndefined();
    // The watch ran the hills session, so it moved onto the run's day and counts it
    expect(hills).toMatchObject({ date: freeDay, status: 'completed', matchedActivityId: 1 });
    expect(db.garmin!.heartRates).toMatchObject({ max: 188, resting: 46 });
    expect(calls.filter(c => c.startsWith('POST'))).toHaveLength(1);
  });

  it('refuses a key Garmin rejects', async () => {
    vi.stubGlobal('fetch', garminFetch({}));
    const db = sampleDb();
    await expect(connectGarmin(db, 'bad-key-0123456789abc')).rejects.toBeInstanceOf(GarminKeyRejected);
    expect(db.garmin).toBeUndefined();
  });

  it('notes the shape of what each endpoint answered, and keeps going when one fails', async () => {
    const db = sampleDb();
    vi.stubGlobal('fetch', garminFetch({ '/hrv-service/hrv/daily': { hrvSummaries: [{ calendarDate: '2026-10-22', lastNightAvg: 51 }] } }));
    db.garmin = { apiKey: 'good-key-0123456789', connectedAt: '', activities: [], days: [] };
    await syncGarmin(db, new Date('2026-10-22T06:00:00Z'));
    expect(db.garmin.samples?.activities).toMatch(/^error: Garmin .* \(404\)/);
    expect(db.garmin.samples?.hrv).toContain('lastNightAvg');
    expect(db.garmin.days[0]).toMatchObject({ date: '2026-10-22', hrv: 51 });
    expect(db.garmin.lastSyncAt).toBe('2026-10-22T06:00:00.000Z');
  });
});

describe('recovery', () => {
  const answers = {
    summaries: { data: [{ calendarDate: '2026-10-22', restingHeartRate: 55, lastSevenDaysAvgRestingHeartRate: 48, bodyBatteryAtWakeTime: 41, averageStressLevel: 30 }] },
    hrv: {
      hrvSummaries: [
        { calendarDate: '2026-10-22', lastNightAvg: 38, weeklyAvg: 52, status: 'LOW', baseline: { lowUpper: 40, balancedLow: 46, balancedUpper: 62 } },
        { calendarDate: '2026-10-21', lastNightAvg: 55, weeklyAvg: 53, status: 'BALANCED', baseline: { balancedLow: 46, balancedUpper: 62 } },
      ],
    },
    sleep: [
      {
        date: '2026-10-22',
        json: {
          dailySleepDTO: {
            calendarDate: '2026-10-22', sleepTimeSeconds: 5 * 3600 + 10 * 60, deepSleepSeconds: 3000, lightSleepSeconds: 12600, remSleepSeconds: 3000,
            awakeSleepSeconds: 600, sleepStartTimestampLocal: Date.UTC(2026, 9, 22, 0, 40), sleepEndTimestampLocal: Date.UTC(2026, 9, 22, 6, 0),
            sleepScores: { overall: { value: 48 } },
          },
        },
      },
      // Garmin has nothing for that night: asked, so not asked again
      { date: '2026-10-20', json: null },
    ],
  };

  it('merges summaries, HRV and sleep into one record per morning', () => {
    const days = mergeRecovery([], answers);
    expect(days.map(d => d.date)).toEqual(['2026-10-22', '2026-10-21', '2026-10-20']);
    expect(days[0]).toEqual({
      date: '2026-10-22', restingHr: 55, restingHr7d: 48, bodyBattery: 41, stress: 30, hrv: 38, hrvWeekly: 52, hrvStatus: 'LOW',
      hrvBaseline: [46, 62], sleepSeconds: 5 * 3600 + 10 * 60, sleepScore: 48, sleepFetched: true,
      deepSeconds: 3000, lightSeconds: 12600, remSeconds: 3000, awakeSeconds: 600, bedtime: '00:40', wakeTime: '06:00',
    });
    expect(days[2]).toEqual({ date: '2026-10-20', sleepFetched: true });
  });

  it('rates the morning against the athlete’s own usual values', () => {
    const db = sampleDb();
    db.garmin = { apiKey: 'k', connectedAt: '', activities: [], days: mergeRecovery([], answers) };
    const low = readiness(db, new Date('2026-10-22T05:00:00Z'))!;
    expect(low.level).toBe('low');
    expect(low.notes).toEqual([
      'HRV 38 ms, below your usual range (usual 46–62)',
      '5:10 h of sleep, sleep score 48',
      'resting heart rate 55, 7 above usual',
      'Body Battery 41',
    ]);

    db.garmin.days = mergeRecovery([], {
      summaries: { data: [{ calendarDate: '2026-10-22', restingHeartRate: 47, lastSevenDaysAvgRestingHeartRate: 48, bodyBatteryAtWakeTime: 85 }] },
      hrv: { hrvSummaries: [{ calendarDate: '2026-10-22', lastNightAvg: 56, status: 'BALANCED', baseline: { balancedLow: 46, balancedUpper: 62 } }] },
      sleep: [{ date: '2026-10-22', json: { dailySleepDTO: { sleepTimeSeconds: 7.6 * 3600, sleepScores: { overall: { value: 84 } } } } }],
    });
    expect(readiness(db, new Date('2026-10-22T05:00:00Z'))).toMatchObject({ level: 'good', notes: [] });
    expect(readiness(db, new Date('2026-10-23T05:00:00Z'))).toBeNull();
  });
});
