import { describe, it, expect, vi } from 'vitest';
import type { DatabaseSchema, FixedPeriod, PlanPreferences } from './types.js';

vi.mock('./db.js', () => ({ saveUserDatabase: vi.fn() }));
vi.mock('./planGenerator.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./planGenerator.js')>()),
  // Never finishes, so only the preferences the build starts with are under test
  generateTrainingPlan: vi.fn(() => new Promise(() => {})),
}));

const { startPlanBuild } = await import('./planBuilds.js');

const ski: FixedPeriod = { startDate: '2026-12-23', endDate: '2026-12-31', sport: 'NordicSki', note: 'Ski holiday' };

// Ultras are written by the AI (mocked above); road races are built by the plan engine
function sampleDb(preferences?: PlanPreferences, eventType: 'ultra' | 'marathon' = 'ultra'): DatabaseSchema {
  return {
    athlete: { id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 55, maxHeartRate: 183, thresholdPaceMinKm: '4:50', preferredUnits: 'km', autoSyncDaily: true },
    stravaAuth: { isConnected: false, clientId: '', clientSecret: '' },
    activities: [],
    goals: ['goal-1', 'goal-2'].map(id => ({
      id,
      title: id,
      eventType,
      targetDate: '2027-03-14',
      targetTime: '03:30:00',
      currentFitnessLevel: 'intermediate' as const,
      targetWeeklyVolumeKm: 50,
      priority: 'A' as const,
      createdAt: '2026-10-14T10:00:00Z',
    })),
    trainingPlan: { id: 'plan-1', goalId: 'goal-1', goalTitle: 'goal-1', title: 'Plan', startDate: '2026-10-12', endDate: '2027-03-14', createdAt: '', weeks: [], preferences },
    swapRecommendations: [],
    chatMessages: [],
  };
}

let user = 0;
const nextUser = () => `user-${++user}`;

describe('startPlanBuild preferences', () => {
  it('keeps the current plan preferences when a rebuild leaves them out', () => {
    const build = startPlanBuild(nextUser(), sampleDb({ note: '4 runs a week', fixedPeriods: [ski] }), 'goal-1');
    expect(build.preferences).toEqual({ note: '4 runs a week', fixedPeriods: [ski] });
  });

  it('replaces or removes only what is passed', () => {
    const db = () => sampleDb({ note: '4 runs a week', fixedPeriods: [ski] });
    expect(startPlanBuild(nextUser(), db(), 'goal-1', { fixedPeriods: [] }).preferences).toEqual({ note: '4 runs a week' });
    expect(startPlanBuild(nextUser(), db(), 'goal-1', { focusNote: '' }).preferences).toEqual({ fixedPeriods: [ski] });
  });

  it('does not carry preferences over to a plan for another goal', () => {
    expect(startPlanBuild(nextUser(), sampleDb({ fixedPeriods: [ski] }), 'goal-2').preferences).toEqual({});
  });

  it('rejects invalid fixed days before using up a build', () => {
    const db = sampleDb();
    expect(() => startPlanBuild(nextUser(), db, 'goal-1', { fixedPeriods: [{ startDate: '23.12.', endDate: '31.12.', sport: 'NordicSki' }] })).toThrow(/YYYY-MM-DD/);
    expect(db.planBuild).toBeUndefined();
    expect(db.usage).toBeUndefined();
  });

  it('builds road-race plans in code at once, without using up an AI build', () => {
    const db = sampleDb({ fixedPeriods: [ski] }, 'marathon');
    const build = startPlanBuild(nextUser(), db, 'goal-1', { settings: { runDays: 4, longRunDay: 5 } });
    expect(build.status).toBe('done');
    expect(db.usage).toBeUndefined();
    expect(db.trainingPlan!.blueprint?.settings).toMatchObject({ runDays: 4, longRunDay: 5 });
    expect(db.trainingPlan!.preferences?.fixedPeriods).toEqual([ski]);
  });
});
