import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DatabaseSchema } from './types.js';

const sent: { title: string; url: string; tag: string }[] = [];
vi.mock('./push.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./push.js')>()),
  sendPush: vi.fn(async (_db: unknown, message: { title: string; url: string; tag: string }) => {
    sent.push(message);
    return { sent: 1, removed: 0 };
  }),
}));
vi.mock('./review.js', () => ({
  latestReview: vi.fn(async () => ({ headline: 'Solid week, one long run short', nextWeek: 'Keep the easy runs easy.', summary: '' })),
}));

const { localTime, sendDueNotifications } = await import('./scheduler.js');

function sampleDb(): DatabaseSchema {
  return {
    athlete: { id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 55, maxHeartRate: 183, thresholdPaceMinKm: '4:50', preferredUnits: 'km', autoSyncDaily: true, timezone: 'Europe/Berlin' },
    stravaAuth: { isConnected: false },
    activities: [],
    goals: [],
    trainingPlan: {
      id: 'p', goalId: 'g', goalTitle: '', title: '', startDate: '2026-10-12', endDate: '2026-10-18', createdAt: '',
      weeks: [{
        weekNumber: 1, startDate: '2026-10-12', endDate: '2026-10-18', phase: 'Base', focus: '', targetVolumeKm: 30,
        workouts: [
          { id: 'w-mon', date: '2026-10-12', title: 'Rest', sport: 'Rest', workoutType: 'rest', targetDistanceKm: 0, targetDurationMin: 0, description: '', status: 'planned' },
          { id: 'w-thu', date: '2026-10-15', title: 'Threshold', sport: 'Run', workoutType: 'threshold', targetDistanceKm: 8, targetDurationMin: 45, description: '', status: 'planned',
            steps: [{ kind: 'work', intensity: 'threshold', durationMin: 20, targetPace: '4:45-4:55' }] },
        ],
      }],
    },
    swapRecommendations: [],
    chatMessages: [],
    pushSubscriptions: [{ endpoint: 'https://push.example/1', keys: { p256dh: 'x', auth: 'y' }, createdAt: '' }],
  };
}

describe('localTime', () => {
  it('reads date, hour and weekday in the athlete’s time zone', () => {
    // 05:30 UTC is 07:30 in Berlin (summer time) and still the day before in New York
    expect(localTime(new Date('2026-10-15T05:30:00Z'), 'Europe/Berlin')).toEqual({ date: '2026-10-15', hour: 7, weekday: 4 });
    expect(localTime(new Date('2026-10-15T03:30:00Z'), 'America/New_York')).toMatchObject({ date: '2026-10-14', hour: 23 });
    expect(localTime(new Date('2026-10-15T05:30:00Z'), 'Not/AZone').hour).toBe(5);
  });
});

describe('sendDueNotifications', () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it('sends today’s workout once, in the chosen hour', async () => {
    const db = sampleDb();
    expect(await sendDueNotifications(db, 'u1', new Date('2026-10-15T04:30:00Z'))).toBe(0); // 06:30 Berlin, too early
    expect(await sendDueNotifications(db, 'u1', new Date('2026-10-15T05:05:00Z'))).toBe(1); // 07:05
    expect(sent[0]).toMatchObject({ title: 'Today: Threshold · 8 km', url: '/?workout=w-thu', tag: 'daily-workout' });
    expect(await sendDueNotifications(db, 'u1', new Date('2026-10-15T06:05:00Z'))).toBe(0); // already sent today
    expect(await sendDueNotifications(sampleDb(), 'u1', new Date('2026-10-15T09:05:00Z'))).toBe(0); // 11:05, window closed
  });

  it('sends the weekly review on Monday and nothing for a rest day', async () => {
    const db = sampleDb();
    expect(await sendDueNotifications(db, 'u1', new Date('2026-10-12T05:10:00Z'))).toBe(1);
    expect(sent).toEqual([{ title: 'Solid week, one long run short', body: 'Keep the easy runs easy.', url: '/', tag: 'weekly-review' }]);
    expect(db.notificationLog).toEqual({ weeklyReview: '2026-10-12', dailyWorkout: '2026-10-12' });
  });

  it('respects the athlete’s settings', async () => {
    const db = { ...sampleDb(), notificationSettings: { dailyWorkout: false, weeklyReview: true, checkIn: true, hour: 9 } };
    expect(await sendDueNotifications(db, 'u1', new Date('2026-10-15T05:05:00Z'))).toBe(0);
    expect(await sendDueNotifications(db, 'u1', new Date('2026-10-15T07:05:00Z'))).toBe(0);
    expect(sent).toEqual([]);
  });
});
