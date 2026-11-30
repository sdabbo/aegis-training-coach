import { describe, it, expect } from 'vitest';
import type { AthleteAssessment, AthleteProfile, Goal } from './types.js';
import { DraftWeek, DraftWorkout, OutlineWeek, enforceOutline, findIssues, fixInCode, planRules } from './planRules.js';

const athlete: AthleteProfile = {
  id: 'u1',
  firstname: 'Alex',
  lastname: '',
  restingHeartRate: 55,
  maxHeartRate: 183,
  thresholdPaceMinKm: '4:50',
  preferredUnits: 'km',
  autoSyncDaily: true,
};

const goal: Goal = {
  id: 'g',
  title: 'Barcelona Marathon',
  eventType: 'marathon',
  targetDate: '2027-03-14',
  targetTime: '03:30:00',
  currentFitnessLevel: 'intermediate',
  targetWeeklyVolumeKm: 60,
  priority: 'A',
  createdAt: '',
};

const assessment = (overrides: Partial<AthleteAssessment> = {}): AthleteAssessment => ({
  foundation: 'established',
  currentForm: 'moderate',
  recentWeeklyRunKm: 30,
  peakWeeklyRunKm: 50,
  longestRunKm: 25,
  longestRecentRunKm: 14,
  runDaysPerWeek: 4,
  crossTrainingHoursPerWeek: 0,
  fitness: 35,
  summary: '',
  ...overrides,
});

const week = (weekNumber: number, targetVolumeKm: number, longRunKm: number, phase = 'Build'): OutlineWeek => ({
  weekNumber,
  phase,
  focus: '',
  targetVolumeKm,
  longRunKm,
  runDays: 5,
  keySessions: '',
});

describe('planRules', () => {
  it('lets a lapsed strong runner rebuild faster than a beginner', () => {
    const rebuilding = planRules(goal, assessment({ currentForm: 'detrained', recentWeeklyRunKm: 0 }), 20, athlete);
    const beginner = planRules(goal, assessment({ foundation: 'beginner', recentWeeklyRunKm: 5, peakWeeklyRunKm: 10 }), 20, athlete);
    expect(rebuilding.maxWeeklyIncrease).toBe(0.15);
    expect(rebuilding.firstWeekMaxKm).toBe(23); // 45% of the 50 km peak
    expect(beginner.maxWeeklyIncrease).toBe(0.07);
    expect(beginner.buildWeeksBeforeRecovery).toBe(2);
    expect(rebuilding.taperFactors).toEqual([0.75, 0.6, 0.45]);
  });
});

describe('enforceOutline', () => {
  const rules = planRules(goal, assessment(), 10, athlete);

  it('caps volume and long-run jumps, adds recovery weeks and tapers', () => {
    const proposed = [
      week(1, 60, 25),
      week(2, 45, 20),
      week(3, 50, 22),
      week(4, 55, 24),
      week(5, 58, 26),
      week(6, 60, 28),
      week(7, 62, 30),
      week(8, 60, 30),
      week(9, 50, 24),
      week(10, 40, 15),
    ];
    const { outline, checks } = enforceOutline(proposed, rules, true);
    const volumes = outline.map(w => w.targetVolumeKm);
    // Week 1 starts near current running (30 km a week)
    expect(volumes[0]).toBe(rules.firstWeekMaxKm);
    for (let i = 1; i < 7; i++) {
      if (outline[i].phase !== 'Recovery') expect(volumes[i]).toBeLessThanOrEqual(Math.max(...volumes.slice(0, i)) * 1.1 + 3.5);
    }
    expect(outline[3].phase).toBe('Recovery');
    expect(outline.slice(-3).map(w => w.phase)).toEqual(['Taper', 'Taper', 'Race Week']);
    expect(outline[9].targetVolumeKm).toBeLessThanOrEqual(Math.round(Math.max(...volumes) * 0.45));
    expect(outline[0].longRunKm).toBe(rules.firstLongRunMaxKm);
    expect(checks.filter(c => c.status === 'fixed').length).toBeGreaterThan(0);
  });

  it('keeps weeks the model planned lower without resetting the build', () => {
    const { outline } = enforceOutline([week(1, 30, 12), week(2, 33, 14), week(3, 10, 6), week(4, 30, 12)], { ...rules, taperFactors: [] }, false);
    expect(outline[2].targetVolumeKm).toBe(10);
    // Week 4 is a recovery week after 3 build weeks, capped from the 33 km level
    expect(outline[3].phase).toBe('Recovery');
    expect(outline[3].targetVolumeKm).toBe(23);
  });
});

const run = (dayOffset: number, workoutType: string, km: number, extra: Partial<DraftWorkout> = {}): DraftWorkout => ({
  dayOffset,
  title: workoutType,
  sport: 'Run',
  workoutType,
  targetDistanceKm: km,
  targetDurationMin: Math.round(km * 6),
  description: '',
  ...extra,
});
const rest = (dayOffset: number): DraftWorkout => ({ dayOffset, title: 'Rest', sport: 'Rest', workoutType: 'rest', targetDistanceKm: 0, targetDurationMin: 0, description: '' });

describe('findIssues and fixInCode', () => {
  const rules = planRules(goal, assessment(), 10, athlete);
  const outline = [week(1, 40, 16), week(2, 28, 11, 'Recovery')];

  it('finds back-to-back hard days, hard work in recovery weeks and runs after the race', () => {
    const weeks: DraftWeek[] = [
      { weekNumber: 1, workouts: [rest(0), run(1, 'threshold', 10), run(2, 'intervals', 9), run(3, 'easy', 6), rest(4), run(5, 'easy', 6), run(6, 'long_run', 16)] },
      { weekNumber: 2, workouts: [run(0, 'tempo', 8), rest(1), run(2, 'easy', 6), rest(3), run(4, 'easy', 5), run(5, 'easy', 4), run(6, 'easy', 6)] },
    ];
    const issues = findIssues(weeks, outline, rules, 11);
    const text = issues.map(i => `${i.weekNumber} ${i.message}`).join('\n');
    expect(text).toMatch(/1 has hard sessions on consecutive days \(threshold then intervals/);
    expect(text).toMatch(/2 is a recovery week but has hard sessions/);
    // Monday of week 2 follows the Sunday long run
    expect(text).toMatch(/2 has hard sessions on consecutive days \(long_run then tempo/);
    expect(text).toMatch(/2 has easy after race day/);

    const checks = fixInCode(weeks, outline, rules, 11, athlete);
    expect(findIssues(weeks, outline, rules, 11).filter(i => /consecutive|recovery week|after race/.test(i.message))).toEqual([]);
    expect(weeks[0].workouts[2]).toMatchObject({ workoutType: 'easy', title: 'Easy run' });
    expect(weeks[0].workouts[2].steps?.[0]).toMatchObject({ intensity: 'easy', targetPace: '5:40-6:10' });
    expect(weeks[1].workouts[0].workoutType).toBe('easy');
    expect(weeks[1].workouts[6].workoutType).toBe('rest');
    expect(checks.find(c => c.rule.startsWith('At least 48 hours'))?.status).toBe('fixed');
  });

  it('never changes locked days such as the race or the athlete\'s fixed days', () => {
    const weeks: DraftWeek[] = [
      { weekNumber: 1, workouts: [rest(0), run(1, 'easy', 6), rest(2), run(3, 'easy', 6), rest(4), run(5, 'threshold', 8), run(6, 'race_pace', 42.2, { locked: true, isRace: true })] },
    ];
    fixInCode(weeks, [week(1, 20, 10, 'Race Week')], rules, 6, athlete);
    expect(weeks[0].workouts[6]).toMatchObject({ workoutType: 'race_pace', isRace: true });
    expect(weeks[0].workouts[5].workoutType).toBe('easy');
  });

  it('shortens easy runs when a week runs far over the outline', () => {
    const weeks: DraftWeek[] = [
      { weekNumber: 1, workouts: [rest(0), run(1, 'easy', 12), run(2, 'easy', 12), rest(3), run(4, 'easy', 12), rest(5), run(6, 'long_run', 16)] },
    ];
    fixInCode(weeks, [week(1, 40, 16)], rules, null, athlete);
    const total = weeks[0].workouts.reduce((sum, w) => sum + w.targetDistanceKm, 0);
    expect(total).toBeLessThanOrEqual(40 * 1.1 + 1);
    expect(weeks[0].workouts[6].targetDistanceKm).toBe(16);
  });

  it('lengthens easy runs when a week is far below the outline', () => {
    const weeks: DraftWeek[] = [
      { weekNumber: 1, workouts: [rest(0), run(1, 'easy', 5), rest(2), run(3, 'easy', 5), rest(4), rest(5), run(6, 'long_run', 12)] },
    ];
    fixInCode(weeks, [week(1, 40, 12)], rules, null, athlete);
    const easy = weeks[0].workouts.filter(w => w.workoutType === 'easy');
    expect(easy[0].targetDistanceKm).toBeGreaterThan(7);
    expect(easy.every(w => w.targetDurationMin <= 90)).toBe(true);
    expect(weeks[0].workouts[6].targetDistanceKm).toBe(12);
  });
});

