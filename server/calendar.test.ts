import { describe, it, expect } from 'vitest';
import type { TrainingPlan } from './types.js';
import { planToICalendar } from './calendar.js';

const plan = {
  id: 'plan-1',
  goalId: 'g',
  goalTitle: 'Barcelona Marathon',
  title: '22 weeks to Barcelona',
  startDate: '2026-12-28',
  endDate: '2027-01-03',
  createdAt: '',
  weeks: [
    {
      weekNumber: 1,
      startDate: '2026-12-28',
      endDate: '2027-01-03',
      phase: 'Base',
      focus: '',
      targetVolumeKm: 10,
      workouts: [
        { id: 'wkt-1-1', date: '2026-12-28', title: 'Rest', sport: 'Rest', workoutType: 'rest', targetDistanceKm: 0, targetDurationMin: 0, description: '', status: 'planned' },
        {
          id: 'wkt-1-4',
          date: '2026-12-31',
          title: 'Intervals; fast, then easy',
          sport: 'Run',
          workoutType: 'intervals',
          targetDistanceKm: 10,
          targetDurationMin: 55,
          description: 'Warm up well.\nThen 5 x 1 km with 2 min jog, staying relaxed and running tall through every single repetition.',
          steps: [
            { kind: 'warmup', intensity: 'easy', durationMin: 15 },
            { kind: 'work', intensity: 'interval', repeat: 5, steps: [
              { kind: 'work', intensity: 'interval', distanceKm: 1, targetPace: '4:20-4:30' },
              { kind: 'recovery', intensity: 'recovery', durationMin: 2 },
            ] },
          ],
          ifTired: 'Run 40 min easy instead.',
          status: 'planned',
        },
      ],
    },
  ],
} as TrainingPlan;

describe('planToICalendar', () => {
  const ics = planToICalendar(plan, new Date('2026-10-14T10:00:00Z'));
  const lines = ics.split('\r\n');

  it('creates an all-day event per workout and skips rest days', () => {
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(ics).toContain('DTSTART;VALUE=DATE:20261231');
    expect(ics).toContain('DTEND;VALUE=DATE:20270101');
    expect(ics).toContain('UID:plan-1-wkt-1-4@aegis');
  });

  it('escapes text and folds long lines', () => {
    expect(ics).toContain('SUMMARY:Intervals\\; fast\\, then easy · 10 km');
    expect(lines.every(line => Buffer.byteLength(line) <= 75)).toBe(true);
    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).toContain('Session: 15 min easy\\, 5 x (1 km interval @ 4:20-4:30\\, 2 min recovery)');
    expect(unfolded).toContain('If tired: Run 40 min easy instead.');
  });
});
