// Runs against their plan. Laps and a thinned recording are fetched from Strava once per run (strava.ts) and
// stored on the activity; the comparison with the planned workout is computed here, in code, whenever needed:
// reps and tempo blocks against their target paces, time above the easy heart-rate ceiling, heart-rate drift
// on long steady runs, and distance against the plan.
import { AthleteProfile, PlannedWorkout, RunAnalysis, RunDetail, StepIntensity, StravaActivity, WorkoutStep } from './types.js';
import { formatPaceSec } from './zones.js';
import { parseTargetPace } from './engine.js';

// 2: with elevation, for finding hill reps
export const DETAIL_VERSION = 2;
export const SAMPLE_SEC = 10;
export const RUN_SPORTS = new Set(['Run', 'TrailRun', 'VirtualRun']);

export const isRun = (a: StravaActivity) => RUN_SPORTS.has(a.sport_type || a.type);

// ---------- Recording ----------

type Stream = { data: any[] } | undefined;

// Thins Strava's per-second streams to one point per SAMPLE_SEC of moving time, without pauses
export function buildRunDetail(laps: any[], streams: Record<string, Stream>, fetchedAt = new Date().toISOString()): RunDetail {
  const time: number[] | undefined = streams.time?.data;
  const distance: number[] | undefined = streams.distance?.data;
  const empty: RunDetail = { version: DETAIL_VERSION, fetchedAt, hasStream: false, t: [], d: [], v: [], laps: [] };
  if (!time?.length || !distance?.length || time.length !== distance.length) return empty;

  const heartrate: number[] | undefined = streams.heartrate?.data?.length === time.length ? streams.heartrate.data : undefined;
  const moving: boolean[] | undefined = streams.moving?.data?.length === time.length ? streams.moving.data : undefined;
  const velocity: number[] | undefined = streams.velocity_smooth?.data;
  const altitude: number[] | undefined = streams.altitude?.data?.length === time.length ? streams.altitude.data : undefined;

  const t: number[] = [];
  const d: number[] = [];
  const v: number[] = [];
  const hr: number[] = [];
  const a: number[] = [];
  // Moving seconds at each raw sample, for placing laps on the same axis
  const movingAt = new Array<number>(time.length).fill(0);

  let movingSec = 0;
  let movingDist = 0;
  let bucketSec = 0;
  let bucketDist = 0;
  let bucketHr = 0;
  let bucketHrSec = 0;
  for (let i = 1; i < time.length; i++) {
    const dt = time[i] - time[i - 1];
    const dd = Math.max(0, distance[i] - distance[i - 1]);
    const isMoving = moving ? moving[i] : (velocity?.[i] ?? dd / Math.max(dt, 1)) > 0.5;
    if (isMoving && dt > 0) {
      movingSec += dt;
      movingDist += dd;
      bucketSec += dt;
      bucketDist += dd;
      if (heartrate?.[i]) {
        bucketHr += heartrate[i] * dt;
        bucketHrSec += dt;
      }
    }
    movingAt[i] = movingSec;
    if (bucketSec >= SAMPLE_SEC || (i === time.length - 1 && bucketSec > 0)) {
      t.push(Math.round(movingSec));
      d.push(Math.round(movingDist));
      v.push(Math.round((bucketDist / bucketSec) * 100) / 100);
      hr.push(bucketHrSec > 0 ? Math.round(bucketHr / bucketHrSec) : 0);
      if (altitude) a.push(Math.round(altitude[i] * 10) / 10);
      bucketSec = bucketDist = bucketHr = bucketHrSec = 0;
    }
  }
  if (t.length < 3) return empty;

  const at = (index: unknown) => movingAt[Math.min(Math.max(0, Number(index) || 0), time.length - 1)];
  return {
    version: DETAIL_VERSION,
    fetchedAt,
    hasStream: true,
    t,
    d,
    v,
    hr: hr.some(x => x > 0) ? hr : undefined,
    a: altitude ? a : undefined,
    laps: (Array.isArray(laps) ? laps : [])
      .filter(l => l && Number(l.distance) > 0)
      .map(l => ({
        start: Math.round(at(l.start_index)),
        end: Math.round(at(l.end_index)),
        distance: Math.round(Number(l.distance)),
        avgSpeed: Math.round(Number(l.average_speed || 0) * 100) / 100,
        avgHr: l.average_heartrate ? Math.round(l.average_heartrate) : undefined,
      })),
  };
}

// ---------- Plan ----------

const HARD: StepIntensity[] = ['repetition', 'interval', 'threshold', 'marathon'];
// Shorter reps (strides) are too short to measure from a 10-second recording
const MIN_BLOCK_SEC = 60;
const MIN_BLOCK_M = 300;

interface FlatStep {
  intensity: StepIntensity;
  seconds?: number;
  meters?: number;
  targetPace?: string;
  targetHr?: string;
  terrain?: WorkoutStep['terrain'];
}

function flatten(steps: WorkoutStep[]): FlatStep[] {
  const out: FlatStep[] = [];
  for (const step of steps) {
    if (step.repeat && step.steps) {
      for (let r = 0; r < step.repeat; r++) out.push(...flatten(step.steps));
      continue;
    }
    out.push({
      intensity: step.intensity,
      seconds: step.durationMin ? step.durationMin * 60 : undefined,
      meters: step.distanceKm ? step.distanceKm * 1000 : undefined,
      targetPace: step.targetPace,
      targetHr: step.targetHr,
      terrain: step.terrain,
    });
  }
  return out;
}

// Hill reps are found by their climb instead (see hillReps)
const measurable = (s: FlatStep) => HARD.includes(s.intensity) && !s.terrain && ((s.seconds ?? 0) >= MIN_BLOCK_SEC || (s.meters ?? 0) >= MIN_BLOCK_M);

function parseHrRange(text: string | undefined): [number, number] | null {
  const values = [...(text ?? '').matchAll(/\d{2,3}/g)].map(m => Number(m[0]));
  return values.length >= 2 ? [Math.min(values[0], values[1]), Math.max(values[0], values[1])] : null;
}

// ---------- Finding the hard parts ----------

interface Window {
  i0: number; // exclusive start point (the window starts at t[i0])
  i1: number; // inclusive end point
}

const speedOf = (detail: RunDetail, w: Window) => (detail.d[w.i1] - detail.d[w.i0]) / Math.max(1, detail.t[w.i1] - detail.t[w.i0]);

// The fastest windows of a given length that don't overlap ones already taken
function fastestWindows(detail: RunDetail, step: FlatStep, count: number, taken: Window[]): Window[] {
  const { t, d } = detail;
  const candidates: (Window & { speed: number })[] = [];
  let j = 0;
  for (let i = 0; i < t.length - 1; i++) {
    if (j <= i) j = i + 1;
    const long = (k: number) => (step.meters ? d[k] - d[i] >= step.meters * 0.97 : t[k] - t[i] >= step.seconds! - SAMPLE_SEC / 2);
    while (j < t.length - 1 && !long(j)) j++;
    if (!long(j)) break;
    candidates.push({ i0: i, i1: j, speed: speedOf(detail, { i0: i, i1: j }) });
  }
  candidates.sort((a, b) => b.speed - a.speed);
  const chosen: Window[] = [];
  const overlaps = (a: Window, b: Window) => a.i0 < b.i1 && b.i0 < a.i1;
  for (const c of candidates) {
    if (chosen.length === count) break;
    if ([...taken, ...chosen].some(w => overlaps(w, c))) continue;
    chosen.push({ i0: c.i0, i1: c.i1 });
  }
  return chosen;
}

const indexAt = (detail: RunDetail, seconds: number) => {
  const i = detail.t.findIndex(x => x >= seconds);
  return i < 0 ? detail.t.length - 1 : i;
};

// A hard part of the session as found in the run. Speed and heart rate come from a watch lap when one
// covers it: laps are exact, while the 10-second recording blurs the edges of short reps.
interface Found {
  step: FlatStep;
  window: Window;
  speed: number;
  avgHr?: number;
  fromLap: boolean;
  // Exact length from the lap, when there is one
  lap?: { meters: number; seconds: number };
}

const lapWindow = (detail: RunDetail, lap: RunDetail['laps'][number]): Window => {
  const i0 = Math.max(0, indexAt(detail, lap.start) - 1);
  return { i0, i1: Math.max(i0 + 1, indexAt(detail, lap.end)) };
};

// Laps line up with the plan when the watch ran the structured workout (or every step was lapped)
function blocksFromLaps(detail: RunDetail, flat: FlatStep[]): Found[] | null {
  const laps = detail.laps;
  const usable = laps.length === flat.length || (laps.length === flat.length + 1 && laps[laps.length - 1].distance < 300);
  if (!usable || flat.length < 3) return null;
  const hardLaps = flat.map((s, i) => ({ s, lap: laps[i] })).filter(x => measurable(x.s));
  const easyLaps = flat.map((s, i) => ({ s, lap: laps[i] })).filter(x => !HARD.includes(x.s.intensity));
  if (hardLaps.length === 0 || easyLaps.length === 0) return null;
  const avg = (list: typeof hardLaps) => list.reduce((sum, x) => sum + x.lap.avgSpeed, 0) / list.length;
  // Work laps should be clearly faster than the easy ones, else the laps mean something else
  if (avg(hardLaps) < avg(easyLaps) * 1.05) return null;
  return hardLaps.map(({ s, lap }) => ({
    step: s,
    window: lapWindow(detail, lap),
    speed: lap.avgSpeed,
    avgHr: lap.avgHr,
    fromLap: true,
    lap: { meters: lap.distance, seconds: Math.round(lap.distance / lap.avgSpeed) },
  }));
}

function blocksFromStream(detail: RunDetail, flat: FlatStep[]): Found[] {
  // Fastest kinds first: they stand out most clearly from the rest of the run
  const groups = new Map<string, { step: FlatStep; count: number }>();
  for (const s of flat.filter(measurable)) {
    const key = `${s.intensity}|${s.seconds ?? ''}|${s.meters ?? ''}`;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { step: s, count: 1 });
  }
  const ordered = [...groups.values()].sort((a, b) => HARD.indexOf(a.step.intensity) - HARD.indexOf(b.step.intensity));
  const found: Found[] = [];
  for (const { step, count } of ordered) {
    for (const window of fastestWindows(detail, step, count, found.map(f => f.window))) {
      found.push({ step, window, speed: speedOf(detail, window), fromLap: false });
    }
  }
  return found.sort((a, b) => a.window.i0 - b.window.i0).map(f => snapToLap(detail, f));
}

// A lap covering most of a found block, of about the planned length (manual laps pressed at each rep)
function snapToLap(detail: RunDetail, found: Found): Found {
  const start = detail.t[found.window.i0];
  const end = detail.t[found.window.i1];
  const plannedM = found.step.meters ?? found.speed * (found.step.seconds ?? 0);
  for (const lap of detail.laps) {
    const overlap = Math.min(end, lap.end) - Math.max(start, lap.start);
    const covers = overlap >= 0.6 * (end - start) && overlap >= 0.6 * (lap.end - lap.start);
    if (covers && Math.abs(lap.distance - plannedM) <= plannedM * 0.2 && lap.avgSpeed > 0) {
      return {
        ...found,
        window: lapWindow(detail, lap),
        speed: lap.avgSpeed,
        avgHr: lap.avgHr,
        fromLap: true,
        lap: { meters: lap.distance, seconds: Math.round(lap.distance / lap.avgSpeed) },
      };
    }
  }
  return found;
}

// Hill reps are slower than the jog back down, so they are the climbs of a rep's length in the recording;
// without elevation, the watch laps of about a rep's length. Null when neither can tell.
const MIN_HILL_GRADE = 0.03;

function hillReps(detail: RunDetail, steps: FlatStep[]): Found[] | null {
  const step = steps[0];
  const seconds = step.seconds ?? 60;
  if (detail.a) {
    const a = detail.a;
    const { t, d } = detail;
    const candidates: (Window & { gain: number })[] = [];
    let j = 0;
    for (let i = 0; i < t.length - 1; i++) {
      if (j <= i) j = i + 1;
      while (j < t.length - 1 && t[j] - t[i] < seconds - SAMPLE_SEC / 2) j++;
      if (t[j] - t[i] < seconds - SAMPLE_SEC / 2) break;
      const gain = a[j] - a[i];
      if (gain >= 3 && gain >= (d[j] - d[i]) * MIN_HILL_GRADE) candidates.push({ i0: i, i1: j, gain });
    }
    candidates.sort((x, y) => y.gain - x.gain);
    const chosen: Window[] = [];
    for (const c of candidates) {
      if (chosen.length === steps.length) break;
      if (chosen.some(w => w.i0 < c.i1 && c.i0 < w.i1)) continue;
      chosen.push({ i0: c.i0, i1: c.i1 });
    }
    return chosen
      .sort((x, y) => x.i0 - y.i0)
      .map(window => snapToLap(detail, { step, window, speed: speedOf(detail, window), fromLap: false }));
  }
  const tolerance = Math.max(15, seconds * 0.3);
  const laps = detail.laps.filter(l => Math.abs(l.end - l.start - seconds) <= tolerance).slice(0, steps.length);
  if (laps.length < Math.ceil(steps.length / 2)) return null;
  return laps.map(lap => ({
    step,
    window: lapWindow(detail, lap),
    speed: lap.avgSpeed,
    avgHr: lap.avgHr,
    fromLap: true,
    lap: { meters: lap.distance, seconds: Math.round(lap.distance / Math.max(lap.avgSpeed, 0.1)) },
  }));
}

// ---------- Helpers ----------

const pace = (speed: number) => (speed > 0 ? formatPaceSec(1000 / speed) : '–');

function meanHr(detail: RunDetail, from: number, to: number): number | undefined {
  if (!detail.hr) return undefined;
  const values = detail.hr.slice(from + 1, to + 1).filter(x => x > 0);
  return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : undefined;
}

function splitsOf(detail: RunDetail): RunAnalysis['splits'] {
  const splits: RunAnalysis['splits'] = [];
  let startIndex = 0;
  let km = 1;
  for (let i = 0; i < detail.t.length; i++) {
    const last = i === detail.t.length - 1;
    if (detail.d[i] >= km * 1000 || last) {
      const dist = detail.d[i] - (startIndex > 0 ? detail.d[startIndex] : 0);
      const secs = detail.t[i] - (startIndex > 0 ? detail.t[startIndex] : 0);
      if (dist >= (last ? 300 : 900) && secs > 0) {
        splits.push({ km, distanceKm: Math.round(dist / 10) / 100, pace: pace(dist / secs), hr: meanHr(detail, startIndex > 0 ? startIndex : -1, i) });
      }
      startIndex = i;
      km++;
    }
  }
  return splits;
}

// The watch's laps, unless they are only its automatic laps per km, which the splits already show
export function lapsOf(detail: RunDetail): RunAnalysis['laps'] {
  const laps = detail.laps.filter(l => l.distance > 0);
  if (laps.length < 2) return undefined;
  const perKm = laps.slice(0, -1).every(l => Math.abs(l.distance - 1000) <= 25) && laps[laps.length - 1].distance <= 1025;
  if (perKm) return undefined;
  return laps.map((l, i) => ({
    lap: i + 1,
    distanceKm: Math.round(l.distance / 10) / 100,
    seconds: l.avgSpeed > 0 ? Math.round(l.distance / l.avgSpeed) : l.end - l.start,
    pace: pace(l.avgSpeed),
    hr: l.avgHr,
  }));
}

// How much the pace varied minute to minute (coefficient of variation): steady runs stay under ~5%,
// interval sessions and hilly runs go well over 10%
function paceVariation(detail: RunDetail, from: number): number {
  const minutes: number[] = [];
  for (let i = from; i + 6 < detail.t.length; i += 6) {
    minutes.push((detail.d[i + 6] - detail.d[i]) / Math.max(1, detail.t[i + 6] - detail.t[i]));
  }
  if (minutes.length < 2) return 1;
  const mean = minutes.reduce((a, b) => a + b, 0) / minutes.length;
  const sd = Math.sqrt(minutes.reduce((sum, x) => sum + (x - mean) ** 2, 0) / minutes.length);
  return mean > 0 ? sd / mean : 1;
}
const STEADY_VARIATION = 0.08;

// Heart rate against pace, first half vs second half (after a 10-minute warm-up); under 5% is good endurance.
// Only meaningful when the effort was steady.
function driftOf(detail: RunDetail): RunAnalysis['drift'] {
  if (!detail.hr) return undefined;
  const start = indexAt(detail, 600);
  const end = detail.t.length - 1;
  if (detail.t[end] - detail.t[start] < 40 * 60) return undefined;
  if (paceVariation(detail, start) > STEADY_VARIATION) return undefined;
  const mid = indexAt(detail, (detail.t[start] + detail.t[end]) / 2);
  const half = (from: number, to: number) => {
    const hr = meanHr(detail, from, to);
    const speed = (detail.d[to] - detail.d[from]) / Math.max(1, detail.t[to] - detail.t[from]);
    return hr ? { hr, speed } : null;
  };
  const first = half(start, mid);
  const second = half(mid, end);
  if (!first || !second) return undefined;
  const r1 = first.speed / first.hr;
  const r2 = second.speed / second.hr;
  return {
    percent: Math.round(((r1 - r2) / r1) * 1000) / 10,
    firstHr: first.hr,
    secondHr: second.hr,
    firstPace: pace(first.speed),
    secondPace: pace(second.speed),
  };
}

const STEADY_CEILING: Partial<Record<PlannedWorkout['workoutType'], number>> = {
  recovery: 0.6,
  easy: 0.7,
  long_run: 0.72,
  aerobic: 0.8,
};
const QUALITY_TYPES = new Set(['tempo', 'threshold', 'intervals', 'race_pace']);

// ---------- Analysis ----------

export function analyzeRun(activity: StravaActivity, workout: PlannedWorkout | undefined, athlete: AthleteProfile): RunAnalysis | null {
  const detail = activity.detail;
  if (!detail?.hasStream) return null;

  const findings: string[] = [];
  let harder = false;
  let easier = false;
  let headline = '';
  // Easy and long runs whose effort fit the plan, for the headline when only the distance didn't
  let effortAsPlanned: string | undefined;
  const totalKm = detail.d[detail.d.length - 1] / 1000;
  const climbPerKm = totalKm > 0 ? activity.total_elevation_gain / totalKm : 0;
  const hilly = climbPerKm > 15 || (activity.sport_type || activity.type) === 'TrailRun';
  const analysis: RunAnalysis = { verdict: 'unplanned', headline: '', findings, splits: splitsOf(detail), laps: lapsOf(detail), workoutTitle: workout?.title };

  // Steady long runs: drift tells how the aerobic endurance holds up
  const flat = workout?.steps ? flatten(workout.steps) : [];
  const hasHardSteps = flat.some(measurable);
  const uphill = flat.filter(s => s.terrain === 'uphill');
  const drift = !hasHardSteps && uphill.length === 0 && !hilly ? driftOf(detail) : undefined;
  if (drift) {
    analysis.drift = drift;
    findings.push(
      drift.percent >= 5
        ? `Heart rate drifted ${drift.percent}% against pace in the second half (${drift.firstHr} → ${drift.secondHr} bpm at ${drift.firstPace} → ${drift.secondPace} /km). Endurance is still building, or it was hot or you ran low on fuel.`
        : `Steady in the second half: ${Math.max(0, drift.percent)}% heart-rate drift (under 5% means good aerobic endurance).`
    );
  }

  if (!workout || workout.sport !== 'Run') {
    analysis.headline = drift ? (drift.percent >= 5 ? `Not in the plan · ${drift.percent}% heart-rate drift` : 'Not in the plan · steady heart rate') : 'Not part of the plan';
    return analysis;
  }

  // Hill reps go by effort: found by their climb, with pace and heart rate shown but no target
  if (uphill.length > 0) {
    const found = hillReps(detail, uphill);
    if (!found) {
      analysis.headline = 'Hill reps not found in the recording';
      findings.unshift("The recording has no elevation and the watch laps don't match the reps, so the hill reps can't be picked out.");
      return analysis;
    }
    const climbOf = (w: Window) => (detail.a ? Math.round(detail.a[w.i1] - detail.a[w.i0]) : undefined);
    analysis.blocks = found.map((f, i) => ({
      label: found.length > 1 ? `Rep ${i + 1}` : 'Rep',
      start: detail.t[f.window.i0],
      end: detail.t[f.window.i1],
      distanceKm: Math.round((f.lap?.meters ?? detail.d[f.window.i1] - detail.d[f.window.i0]) / 10) / 100,
      seconds: f.lap?.seconds ?? detail.t[f.window.i1] - detail.t[f.window.i0],
      pace: pace(f.speed),
      hr: f.avgHr ?? meanHr(detail, f.window.i0, f.window.i1),
      offTargetSec: 0,
      climbM: climbOf(f.window),
    }));
    if (found.length === 0) {
      easier = true;
      headline = 'No climbs found';
      findings.unshift(`The recording has no climbs of a rep's length, so this looks like a flat run rather than ${workout.title}.`);
    } else {
      headline = found.length >= uphill.length ? `All ${uphill.length} hill reps found` : `${found.length} of ${uphill.length} hill reps found`;
      if (found.length < uphill.length) easier = true;
      findings.push("Hill reps go by effort, so their pace isn't compared with a target.");
      const climbs = analysis.blocks.map(b => b.climbM).filter((c): c is number => c !== undefined);
      const meters = analysis.blocks.reduce((sum, b) => sum + b.distanceKm * 1000, 0);
      if (climbs.length > 0 && meters > 0) {
        const total = climbs.reduce((x, y) => x + y, 0);
        findings.push(`About ${Math.round(total / climbs.length)} m of climb per rep (${Math.round((total / meters) * 100)}% on average).`);
      }
      if (found.length >= 3) {
        const fade = 1000 / found[found.length - 1].speed - 1000 / found[0].speed;
        if (fade > 15) findings.push(`The last rep was ${Math.round(fade)} s/km slower than the first. Start the reps a little easier next time.`);
      }
      if (found.every(f => f.fromLap)) findings.push('Paces from your watch laps.');
    }
  } else if (hasHardSteps) {
  // Reps and tempo blocks against their targets
    const expected = flat.filter(measurable).length;
    const fromLaps = blocksFromLaps(detail, flat);
    const candidates = fromLaps ?? blocksFromStream(detail, flat);
    const inBlocks = new Set<number>();
    for (const b of candidates) for (let i = b.window.i0 + 1; i <= b.window.i1; i++) inBlocks.add(i);
    const rest = detail.v.filter((_, i) => !inBlocks.has(i)).sort((a, b) => a - b);
    const restSpeed = rest.length ? rest[Math.floor(rest.length / 2)] : 0;
    // The fastest windows of a rep's length exist even when a rep was skipped: those are no faster than the
    // rest of the run, or far slower than the other reps of the set
    const groupMedian = new Map<StepIntensity, number>();
    for (const intensity of new Set(candidates.map(c => c.step.intensity))) {
      const speeds = candidates.filter(c => c.step.intensity === intensity).map(c => c.speed).sort((a, b) => a - b);
      groupMedian.set(intensity, speeds[Math.floor(speeds.length / 2)]);
    }
    const found = fromLaps ?? candidates.filter(b => b.speed >= restSpeed * 1.04 && b.speed >= groupMedian.get(b.step.intensity)! * 0.85);

    const counts = new Map<StepIntensity, number>();
    for (const b of found) counts.set(b.step.intensity, (counts.get(b.step.intensity) ?? 0) + 1);
    const seen = new Map<StepIntensity, number>();
    const blocks = found.map(({ step, window, speed, avgHr, lap }) => {
      const secPerKm = 1000 / speed;
      const range = parseTargetPace(step.targetPace);
      const offTargetSec = !range || hilly ? 0 : secPerKm < range[0] ? Math.round(secPerKm - range[0]) : secPerKm > range[1] ? Math.round(secPerKm - range[1]) : 0;
      const n = (seen.get(step.intensity) ?? 0) + 1;
      seen.set(step.intensity, n);
      const name = step.intensity === 'interval' || step.intensity === 'repetition' ? 'Rep' : step.intensity === 'threshold' ? 'Threshold' : 'Marathon pace';
      return {
        label: (counts.get(step.intensity) ?? 1) > 1 ? `${name} ${n}` : name,
        start: detail.t[window.i0],
        end: detail.t[window.i1],
        distanceKm: Math.round((lap?.meters ?? detail.d[window.i1] - detail.d[window.i0]) / 10) / 100,
        seconds: lap?.seconds ?? detail.t[window.i1] - detail.t[window.i0],
        pace: pace(speed),
        targetPace: step.targetPace,
        hr: avgHr ?? meanHr(detail, window.i0, window.i1),
        targetHr: step.targetHr,
        offTargetSec,
      };
    });

    if (blocks.length === 0 || blocks.length < Math.ceil(expected / 2)) {
      easier = true;
      headline = 'No faster segments found';
      findings.unshift(`The recording has no clearly faster parts, so this looks like an easy run rather than ${workout.title}.`);
    } else {
      analysis.blocks = blocks;
      const onTarget = blocks.filter(b => Math.abs(b.offTargetSec) <= 3).length;
      const meanOff = Math.round(blocks.reduce((sum, b) => sum + b.offTargetSec, 0) / blocks.length);
      const isReps = blocks[0].label.startsWith('Rep');
      const noun = blocks.length > 1 ? (isReps ? 'reps' : 'blocks') : blocks[0].label.toLowerCase();
      const Noun = blocks.length > 1 ? `${noun[0].toUpperCase()}${noun.slice(1)}` : blocks[0].label;
      if (hilly) {
        headline = `${blocks.length} ${noun} found`;
        findings.push('Hilly route, so paces are not compared with the targets.');
      } else if (onTarget === blocks.length) {
        headline = blocks.length > 1 ? `All ${blocks.length} ${noun} on target` : `${blocks[0].label} on target`;
      } else if (meanOff <= -5) {
        harder = true;
        headline = `${Noun} ${-meanOff} s/km faster than target`;
        findings.push('Faster than the target makes the session harder than planned, and the target pace is what builds the fitness it is for.');
      } else if (meanOff >= 5) {
        easier = true;
        headline = `${Noun} ${meanOff} s/km slower than target`;
      } else {
        headline = `${onTarget} of ${blocks.length} ${noun} on target`;
      }
      if (blocks.length < expected) {
        easier = true;
        findings.unshift(`${blocks.length} of ${expected} ${isReps ? 'reps' : 'blocks'} found in the recording.`);
      }

      // Fading: the last rep of a set clearly slower than the first
      const reps = found.filter((_, i) => blocks[i].label.startsWith('Rep'));
      if (reps.length >= 3) {
        const fade = 1000 / reps[reps.length - 1].speed - 1000 / reps[0].speed;
        if (fade > 8) findings.push(`Faded: the last rep was ${Math.round(fade)} s/km slower than the first. Start the reps a little easier next time.`);
        else if (!hilly) findings.push('Even pacing across the reps.');
      }

      // Tempo and marathon-pace blocks: heart rate shows whether the effort matched
      for (const b of blocks.filter(x => !x.label.startsWith('Rep') && x.seconds >= 5 * 60)) {
        const range = parseHrRange(b.targetHr);
        if (range && b.hr && b.hr > range[1] + 3) {
          harder = true;
          findings.push(`${b.label}: heart rate ${b.hr} bpm, above the planned ${b.targetHr}.`);
        }
      }
      if (found.every(f => f.fromLap)) findings.push('Paces from your watch laps.');
    }
  } else if (QUALITY_TYPES.has(workout.workoutType)) {
    // Plans built before workouts had steps: there are no target paces to measure the hard parts against
    headline = 'Only distance compared';
    findings.push('This workout has no steps with target paces, so only the distance was compared.');
  } else {
    // Easy and long runs: time above the heart-rate ceiling, and pace against the easy range
    const share = STEADY_CEILING[workout.workoutType] ?? 0.7;
    const ceiling = Math.round(athlete.restingHeartRate + (athlete.maxHeartRate - athlete.restingHeartRate) * share);
    if (detail.hr) {
      const warmup = indexAt(detail, 300);
      const counted = detail.hr.slice(warmup).filter(x => x > 0);
      const above = counted.filter(x => x > ceiling + 2).length;
      const minutes = Math.round((above * SAMPLE_SEC) / 60);
      const shareAbove = counted.length ? above / counted.length : 0;
      analysis.aboveCeiling = { hr: ceiling, minutes, share: Math.round(shareAbove * 100) / 100 };
      if (minutes >= 5 && shareAbove >= 0.15) {
        harder = true;
        headline = `Harder than easy: ${minutes} min above ${ceiling} bpm`;
        findings.push(
          !hilly
            ? `${minutes} min (${Math.round(shareAbove * 100)}%) above ${ceiling} bpm, the top of your easy zone. Slow down so easy days stay easy.`
            : `${minutes} min above ${ceiling} bpm, the top of your easy zone. On climbs, walk to keep the heart rate down.`
        );
      }
    }
    const range = parseTargetPace(workout.steps?.[0]?.targetPace ?? workout.targetPace);
    const avgSec = detail.t[detail.t.length - 1] / Math.max(totalKm, 0.1);
    if (range && !hilly && avgSec < range[0] - 10) {
      harder = true;
      if (!headline) headline = `Faster than easy: ${formatPaceSec(avgSec)} /km`;
      findings.push(`Average pace ${formatPaceSec(avgSec)} /km, faster than the planned ${formatPaceSec(range[0])}–${formatPaceSec(range[1])}.`);
    }
    if (!headline) {
      effortAsPlanned = workout.workoutType === 'long_run' ? 'Long-run effort' : workout.workoutType === 'aerobic' ? 'Steady effort' : 'Easy effort';
      headline = workout.workoutType === 'long_run' ? (drift && drift.percent >= 5 ? `Long run with ${drift.percent}% heart-rate drift` : 'Long run as planned') : 'Easy as planned';
    }
  }

  // Distance against the plan
  const effortFlagged = harder || easier;
  let distanceOff: 'longer' | 'shorter' | undefined;
  if (workout.targetDistanceKm > 0) {
    const ratio = totalKm / workout.targetDistanceKm;
    if (ratio < 0.85) {
      easier = true;
      distanceOff = 'shorter';
      findings.push(`Shorter than planned: ${totalKm.toFixed(1)} of ${workout.targetDistanceKm} km.`);
    } else if (ratio > 1.2) {
      harder = true;
      distanceOff = 'longer';
      findings.push(`Longer than planned: ${totalKm.toFixed(1)} of ${workout.targetDistanceKm} km.`);
    }
  }
  // The effort was right but the distance wasn't: the headline says so, rather than "as planned" next to a
  // verdict that says otherwise
  if (distanceOff && !effortFlagged && headline) {
    const base = effortAsPlanned && /as planned$/.test(headline) ? effortAsPlanned : headline;
    // Sessions without steps were only compared by distance
    headline = base === 'Only distance compared' ? `${distanceOff === 'longer' ? 'Longer' : 'Shorter'} than planned` : `${base}, but ${distanceOff} than planned`;
  }

  analysis.verdict = harder && easier ? 'mixed' : harder ? 'harder' : easier ? 'easier' : 'on_target';
  analysis.headline = headline || (analysis.verdict === 'on_target' ? 'As planned' : findings[0] ?? 'Compared with the plan');
  return analysis;
}

// The planned workout an activity counted toward
export function workoutFor(plan: { weeks: { workouts: PlannedWorkout[] }[] } | null, activity: StravaActivity): PlannedWorkout | undefined {
  if (!plan || !activity.matchedWorkoutId) return undefined;
  for (const week of plan.weeks) {
    const match = week.workouts.find(w => w.id === activity.matchedWorkoutId);
    if (match) return match;
  }
  return undefined;
}
