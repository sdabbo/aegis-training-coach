import { describe, it, expect } from 'vitest';
import type { AthleteProfile, PlannedWorkout, StravaActivity, WorkoutStep } from './types.js';
import { analyzeRun, buildRunDetail } from './runAnalysis.js';
import { markHillSessions, normalizeSteps } from './zones.js';
import { buildSession } from './planEngine.js';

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

// A run as Strava streams, one sample per second: [seconds, m/s, bpm] segments, plus optional pauses
type Segment = { sec: number; speed: number; hr: number | ((i: number) => number); paused?: boolean; grade?: number };

function record(segments: Segment[]) {
  const time: number[] = [0];
  const distance: number[] = [0];
  const heartrate: number[] = [100];
  const velocity: number[] = [0];
  const moving: boolean[] = [false];
  const altitude: number[] = [600];
  const laps: any[] = [];
  for (const seg of segments) {
    const startIndex = time.length - 1;
    const startDistance = distance[distance.length - 1];
    for (let i = 0; i < seg.sec; i++) {
      time.push(time[time.length - 1] + 1);
      distance.push(distance[distance.length - 1] + (seg.paused ? 0 : seg.speed));
      heartrate.push(typeof seg.hr === 'function' ? seg.hr(i) : seg.hr);
      velocity.push(seg.paused ? 0 : seg.speed);
      moving.push(!seg.paused);
      altitude.push(altitude[altitude.length - 1] + (seg.paused ? 0 : seg.speed * (seg.grade ?? 0)));
    }
    if (!seg.paused) {
      laps.push({
        start_index: startIndex,
        end_index: time.length - 1,
        distance: distance[distance.length - 1] - startDistance,
        average_speed: seg.speed,
        average_heartrate: typeof seg.hr === 'number' ? seg.hr : undefined,
      });
    }
  }
  const streams = {
    time: { data: time },
    distance: { data: distance },
    heartrate: { data: heartrate },
    velocity_smooth: { data: velocity },
    moving: { data: moving },
    altitude: { data: altitude },
  };
  return { laps, streams };
}

function activity(segments: Segment[], options: { withLaps?: boolean; gain?: number; noElevation?: boolean } = {}): StravaActivity {
  const { laps, streams } = record(segments);
  const detail = buildRunDetail(options.withLaps ? laps : [], options.noElevation ? { ...streams, altitude: undefined } : streams, '2026-10-15T10:00:00Z');
  return {
    id: 1,
    name: 'Run',
    type: 'Run',
    sport_type: 'Run',
    distance: detail.d[detail.d.length - 1],
    moving_time: detail.t[detail.t.length - 1],
    elapsed_time: detail.t[detail.t.length - 1],
    total_elevation_gain: options.gain ?? 20,
    start_date: '2026-10-14T07:00:00Z',
    start_date_local: '2026-10-14T09:00:00Z',
    average_speed: 3,
    max_speed: 4,
    detail,
  };
}

const workout = (overrides: Partial<PlannedWorkout>): PlannedWorkout => ({
  id: 'w1',
  date: '2026-10-14',
  title: 'Intervals',
  sport: 'Run',
  workoutType: 'intervals',
  targetDistanceKm: 10,
  targetDurationMin: 55,
  description: '',
  status: 'completed',
  ...overrides,
});

// 15 min easy, 5 x (1 km at interval pace, 2 min jog), 10 min easy
const intervalSteps = normalizeSteps(
  [
    { kind: 'warmup', intensity: 'easy', durationMin: 15 },
    { repeat: 5, steps: [{ kind: 'work', intensity: 'interval', distanceKm: 1 }, { kind: 'recovery', intensity: 'recovery', durationMin: 2 }] },
    { kind: 'cooldown', intensity: 'easy', durationMin: 10 },
  ],
  athlete
) as WorkoutStep[];

function intervalRun(repSpeed: number, options: { withLaps?: boolean; fade?: number } = {}) {
  const segments: Segment[] = [{ sec: 900, speed: 3, hr: 135 }];
  for (let r = 0; r < 5; r++) {
    const speed = repSpeed - r * (options.fade ?? 0);
    segments.push({ sec: Math.round(1000 / speed), speed, hr: 165 });
    segments.push({ sec: 120, speed: 2.6, hr: 140 });
  }
  segments.push({ sec: 600, speed: 3, hr: 135 });
  return activity(segments, options);
}

describe('buildRunDetail', () => {
  it('thins the recording to 10-second points and leaves out pauses', () => {
    const run = activity([
      { sec: 600, speed: 3, hr: 140 },
      { sec: 120, speed: 0, hr: 110, paused: true },
      { sec: 600, speed: 3, hr: 140 },
    ]);
    const detail = run.detail!;
    expect(detail.t[detail.t.length - 1]).toBe(1200);
    expect(detail.d[detail.d.length - 1]).toBe(3600);
    expect(detail.t.length).toBe(120);
    expect(new Set(detail.v)).toEqual(new Set([3]));
  });
});

describe('analyzeRun', () => {
  // Interval pace for a 4:50 threshold is 4:25-4:35 per km
  it('finds the reps in the recording and compares them with the target pace', () => {
    const fast = analyzeRun(intervalRun(4), workout({ steps: intervalSteps }), athlete)!;
    expect(fast.blocks).toHaveLength(5);
    expect(fast.blocks!.map(b => b.label)).toEqual(['Rep 1', 'Rep 2', 'Rep 3', 'Rep 4', 'Rep 5']);
    expect(fast.blocks![0].pace).toBe('4:10');
    expect(fast.headline).toBe('Reps 15 s/km faster than target');
    expect(fast.verdict).toBe('harder');

    const onTarget = analyzeRun(intervalRun(3.7), workout({ steps: intervalSteps }), athlete)!;
    expect(onTarget.headline).toBe('All 5 reps on target');
    expect(onTarget.verdict).toBe('on_target');
    expect(onTarget.findings).toContain('Even pacing across the reps.');
  });

  it('uses the watch laps when they line up with the workout', () => {
    const analysis = analyzeRun(intervalRun(3.7, { withLaps: true }), workout({ steps: intervalSteps }), athlete)!;
    expect(analysis.findings).toContain('Paces from your watch laps.');
    expect(analysis.blocks![0].hr).toBe(165);
    expect(analysis.headline).toBe('All 5 reps on target');
  });

  it('notices fading reps', () => {
    const analysis = analyzeRun(intervalRun(3.85, { fade: 0.08 }), workout({ steps: intervalSteps }), athlete)!;
    expect(analysis.findings.some(f => f.startsWith('Faded: the last rep was'))).toBe(true);
  });

  it('says so when the hard part is missing', () => {
    const easy = activity([{ sec: 3300, speed: 3, hr: 138 }]);
    const analysis = analyzeRun(easy, workout({ steps: intervalSteps }), athlete)!;
    expect(analysis.headline).toBe('No faster segments found');
    expect(analysis.verdict).toBe('easier');
    expect(analysis.blocks).toBeUndefined();
  });

  it('flags easy runs above the easy heart-rate ceiling', () => {
    // Ceiling: 55 + 0.7 x (183 - 55) = 145 bpm
    const run = activity([{ sec: 3600, speed: 2.9, hr: 152 }]);
    const analysis = analyzeRun(run, workout({ title: 'Easy run', workoutType: 'easy', targetDistanceKm: 10 }), athlete)!;
    expect(analysis.aboveCeiling).toMatchObject({ hr: 145, minutes: 55 });
    expect(analysis.headline).toBe('Harder than easy: 55 min above 145 bpm');
    expect(analysis.verdict).toBe('harder');

    const calm = analyzeRun(activity([{ sec: 3600, speed: 2.9, hr: 138 }]), workout({ title: 'Easy run', workoutType: 'easy', targetDistanceKm: 10.4 }), athlete)!;
    expect(calm.headline).toBe('Easy as planned');
    expect(calm.verdict).toBe('on_target');
  });

  it('measures heart-rate drift on long steady runs', () => {
    const drifting = activity([{ sec: 6000, speed: 3, hr: i => 132 + (i / 6000) * 20 }]);
    const analysis = analyzeRun(drifting, workout({ title: 'Long run', workoutType: 'long_run', targetDistanceKm: 18 }), athlete)!;
    expect(analysis.drift!.percent).toBeGreaterThanOrEqual(5);
    expect(analysis.headline).toBe(`Long run with ${analysis.drift!.percent}% heart-rate drift`);
    expect(analysis.splits).toHaveLength(18);
    expect(analysis.splits[0]).toMatchObject({ km: 1, pace: '5:33' });

    const steady = analyzeRun(activity([{ sec: 6000, speed: 3, hr: 138 }]), workout({ title: 'Long run', workoutType: 'long_run', targetDistanceKm: 18 }), athlete)!;
    expect(steady.drift!.percent).toBe(0);
    expect(steady.headline).toBe('Long run as planned');
  });

  it('compares the distance with the plan and describes runs outside the plan', () => {
    const short = analyzeRun(activity([{ sec: 1800, speed: 3, hr: 138 }]), workout({ title: 'Easy run', workoutType: 'easy', targetDistanceKm: 10 }), athlete)!;
    expect(short.findings).toContain('Shorter than planned: 5.4 of 10 km.');
    expect(short.verdict).toBe('easier');
    expect(short.headline).toBe('Easy effort, but shorter than planned');

    // An easy run, run easy but much longer: the headline doesn't say "as planned" beside "harder than planned"
    const long = analyzeRun(activity([{ sec: 3300, speed: 2.8, hr: 138 }]), workout({ title: 'Easy run with strides', workoutType: 'easy', targetDistanceKm: 5 }), athlete)!;
    expect(long).toMatchObject({ verdict: 'harder', headline: 'Easy effort, but longer than planned' });
    expect(long.findings).toContain('Longer than planned: 9.2 of 5 km.');

    // Reps on target in a session that was too short
    const reps = analyzeRun(intervalRun(3.7), workout({ steps: intervalSteps, targetDistanceKm: 14 }), athlete)!;
    expect(reps.headline).toBe('All 5 reps on target, but shorter than planned');

    expect(analyzeRun(activity([{ sec: 1800, speed: 3, hr: 138 }]), undefined, athlete)!.headline).toBe('Not part of the plan');
  });
});

// 15 min easy, 6 x (60 s uphill, 2 min jog down), 10 min easy, as the plan engine builds it
const hillSession = (reps = 6) => buildSession({ type: 'hills', reps, repSec: 60 }, athlete);

function hillRun(reps: number, options: { withLaps?: boolean; noElevation?: boolean; climb?: boolean } = {}) {
  const segments: Segment[] = [{ sec: 900, speed: 3, hr: 135 }];
  for (let r = 0; r < reps; r++) {
    // Up slowly, down faster: the reps are the slow part
    segments.push({ sec: 60, speed: 2.6, hr: 165, grade: options.climb === false ? 0 : 0.08 });
    segments.push({ sec: 120, speed: 3.2, hr: 140, grade: options.climb === false ? 0 : -0.04 });
  }
  segments.push({ sec: 600, speed: 3, hr: 135 });
  return activity(segments, { ...options, gain: 120 });
}

describe('hill sessions', () => {
  it('go by effort: no pace or heart-rate target on the reps or the jog down', () => {
    const session = hillSession();
    const set = session.steps.find(s => s.repeat)!;
    expect(set.steps!.map(s => [s.terrain, s.targetPace, s.targetHr])).toEqual([
      ['uphill', undefined, undefined],
      ['downhill', undefined, undefined],
    ]);
    expect(session).toMatchObject({ targetPace: '', targetHrZone: '' });
  });

  it('finds the reps by their climb, not by speed', () => {
    const session = hillSession();
    const analysis = analyzeRun(hillRun(6), workout({ title: session.title, steps: session.steps, targetDistanceKm: 7.7 }), athlete)!;
    expect(analysis.headline).toBe('All 6 hill reps found');
    expect(analysis.blocks).toHaveLength(6);
    expect(analysis.blocks!.every(b => b.climbM! >= 11 && b.climbM! <= 13 && b.pace === '6:25')).toBe(true);
    expect(analysis.verdict).toBe('on_target');
    expect(analysis.findings).toContain("Hill reps go by effort, so their pace isn't compared with a target.");
  });

  it('uses laps of a rep’s length without elevation, and says when there are no climbs', () => {
    const session = hillSession();
    const fromLaps = analyzeRun(hillRun(6, { withLaps: true, noElevation: true }), workout({ title: session.title, steps: session.steps }), athlete)!;
    expect(fromLaps.blocks).toHaveLength(6);
    expect(fromLaps.findings).toContain('Paces from your watch laps.');

    const flat = analyzeRun(hillRun(6, { climb: false }), workout({ title: session.title, steps: session.steps }), athlete)!;
    expect(flat.headline).toBe('No climbs found');
    expect(flat.verdict).toBe('easier');
  });

  it('takes the flat-road targets off hill sessions in existing plans', () => {
    const old = structuredClone(hillSession());
    const set = old.steps.find(s => s.repeat)!;
    for (const step of set.steps!) {
      delete step.terrain;
      step.targetPace = '4:10-4:20';
    }
    const plan = { weeks: [{ workouts: [{ ...workout({ title: old.title, steps: old.steps }), targetPace: '4:10-4:20 min/km' }] }] } as any;
    expect(markHillSessions(plan)).toBe(1);
    expect(plan.weeks[0].workouts[0]).toMatchObject({ targetPace: '', targetHrZone: '' });
    expect(set.steps!.map(s => [s.terrain, s.targetPace])).toEqual([
      ['uphill', undefined],
      ['downhill', undefined],
    ]);
    expect(markHillSessions(plan)).toBe(0);
  });
});

describe('laps', () => {
  it('lists the watch laps unless they are laps per km', () => {
    const laps = analyzeRun(intervalRun(3.7, { withLaps: true }), undefined, athlete)!.laps!;
    expect(laps).toHaveLength(12);
    expect(laps[1]).toMatchObject({ lap: 2, distanceKm: 1, pace: '4:30', hr: 165 });

    const perKm = activity(Array.from({ length: 5 }, () => ({ sec: 330, speed: 1000 / 330, hr: 140 })), { withLaps: true });
    expect(analyzeRun(perKm, undefined, athlete)!.laps).toBeUndefined();
  });
});
