// Planned runs on the athlete's Garmin watch, through intervals.icu. Garmin's own workout API is closed to
// individual apps; intervals.icu has a partnership with Garmin and uploads the coming week of an athlete's
// planned workouts to Garmin Connect, from where the watch syncs them. Aegis keeps the next two weeks of
// runs on the athlete's intervals.icu calendar, with steps and target paces in intervals.icu's workout text.
//
// The athlete pastes their personal API key (intervals.icu → Settings → Developer Settings). Requests use
// basic authentication with the user name "API_KEY"; athlete id 0 stands for the key's own athlete.
// A changed workout is deleted and created again: intervals.icu doesn't pass in-place updates on to Garmin.
import crypto from 'crypto';
import { AthleteProfile, DatabaseSchema, IntervalsLink, PlannedWorkout, WatchTargets, WorkoutStep } from './types.js';
import { getUserDatabase, onUserSaved, saveUserDatabase } from './db.js';
import { parseTargetPace } from './engine.js';
import { formatPaceSec, parsePace, stepPaceSec } from './zones.js';

const API = 'https://intervals.icu/api/v1/athlete/0';
// intervals.icu sends one week ahead to Garmin; two weeks on its calendar keep that week always filled
export const AHEAD_DAYS = 14;
const DEFAULT_TIMEZONE = process.env.TZ || 'Europe/Berlin';

export class IntervalsKeyRejected extends Error {}

async function call<T>(apiKey: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Basic ${Buffer.from(`API_KEY:${apiKey}`).toString('base64')}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 401 || res.status === 403) throw new IntervalsKeyRejected('intervals.icu did not accept the API key.');
  if (!res.ok) throw new Error(`intervals.icu ${init.method ?? 'GET'} ${path} (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return res.json() as Promise<T>;
}

// ---------- Workout text ----------

const STEP_LABELS: Record<WorkoutStep['intensity'], string> = {
  recovery: 'Recovery',
  easy: 'Easy',
  marathon: 'Marathon pace',
  threshold: 'Threshold',
  interval: 'Interval',
  repetition: 'Rep',
};

function stepLabel(step: WorkoutStep): string {
  if (step.terrain === 'uphill') return 'Uphill, strong';
  if (step.terrain === 'downhill') return 'Jog down';
  if (step.kind === 'warmup') return 'Warm up';
  if (step.kind === 'cooldown') return 'Cool down';
  if (step.kind === 'recovery') return 'Recovery';
  return STEP_LABELS[step.intensity];
}

// "m" is minutes in the workout text; meters are "mtr"
function amount(distanceKm?: number, durationMin?: number): string | null {
  if (distanceKm && distanceKm > 0) {
    return distanceKm < 1 ? `${Math.round(distanceKm * 1000)}mtr` : `${Number(distanceKm.toFixed(2))}km`;
  }
  if (durationMin && durationMin > 0) {
    const total = Math.round(durationMin * 60);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m ? `${m}m` : ''}${s ? `${s}s` : ''}`;
  }
  return null;
}

// What the watch steers by. Heart rate suits easy running and long steady efforts: it follows effort on hills,
// in heat and on tired legs. It takes a few minutes to settle, though, so short fast steps keep their pace in
// every mode: a heart-rate target there would warn "too low" for most of the rep.
//   mixed       heart rate for easy and recovery running of 5 minutes or more, pace for the faster work
//   heart_rate  heart rate for every step of 5 minutes or more, tempo blocks too
//   pace        pace everywhere
export const DEFAULT_WATCH_TARGETS: WatchTargets = 'mixed';
const HR_MIN_SECONDS = 5 * 60;

interface TargetOptions {
  mode: WatchTargets;
  // The max heart rate intervals.icu turns "% HR" into beats with
  maxHr: number;
}

function steersByHeartRate(step: Pick<WorkoutStep, 'intensity' | 'durationMin' | 'distanceKm'>, athlete: AthleteProfile, mode: WatchTargets): boolean {
  if (mode === 'pace') return false;
  if (mode === 'mixed' && step.intensity !== 'easy' && step.intensity !== 'recovery') return false;
  const seconds = step.durationMin ? step.durationMin * 60 : (step.distanceKm ?? 0) * stepPaceSec(step.intensity, athlete);
  return seconds >= HR_MIN_SECONDS;
}

function heartRateTarget(hr: string | undefined, maxHr: number): string {
  const bpm = [...(hr ?? '').matchAll(/\d{2,3}/g)].map(Number);
  if (bpm.length === 0 || maxHr <= 0) return '';
  const [low, high] = [Math.min(...bpm), Math.max(...bpm)].map(v => Math.round((v / maxHr) * 100));
  return low === high ? `${low}% HR` : `${low}-${high}% HR`;
}

// Absolute paces, so the watch shows the athlete's own ranges; heart rate as a share of max, which
// intervals.icu turns back into the same beats with its max heart rate
function target(pace: string | undefined, hr: string | undefined, useHr: boolean, options: TargetOptions): string {
  const byHr = useHr ? heartRateTarget(hr, options.maxHr) : '';
  if (byHr) return byHr;
  const range = parseTargetPace(pace);
  if (range) {
    const [fast, slow] = range.map(formatPaceSec);
    return fast === slow ? `${fast}/km Pace` : `${fast}-${slow}/km Pace`;
  }
  return heartRateTarget(hr, options.maxHr);
}

function stepLines(steps: WorkoutStep[], athlete: AthleteProfile, options: TargetOptions): string[] {
  const lines: string[] = [];
  for (const step of steps) {
    if (step.repeat && step.steps?.length) {
      // A repeat block stands between empty lines
      lines.push('', `${step.repeat}x`, ...stepLines(step.steps, athlete, options), '');
      continue;
    }
    const length = amount(step.distanceKm, step.durationMin);
    if (!length) continue;
    const useHr = steersByHeartRate(step, athlete, options.mode);
    lines.push(`- ${stepLabel(step)} ${length} ${target(step.targetPace, step.targetHr, useHr, options)}`.trimEnd());
  }
  return lines;
}

// Notes go above the steps; lines that would read as steps ("- …", "4x") are defused
function noteText(text: string): string {
  return text
    .split('\n')
    .map(line => line.replace(/^\s*[-*]\s+/, '• ').replace(/^(\s*\d+)\s*x\s*$/i, '$1 times'))
    .join('\n')
    .trim();
}

const STEADY_TYPES = new Set<PlannedWorkout['workoutType']>(['recovery', 'easy', 'aerobic', 'long_run']);

export function workoutText(
  workout: PlannedWorkout,
  athlete: AthleteProfile,
  { mode = DEFAULT_WATCH_TARGETS, maxHr = athlete.maxHeartRate }: Partial<TargetOptions> = {}
): string {
  const options = { mode, maxHr };
  let steps = workout.steps?.length ? stepLines(workout.steps, athlete, options) : [];
  if (steps.length === 0) {
    // A run without steps is one block: steady runs may go by their heart-rate zone
    const length = amount(workout.targetDistanceKm, workout.targetDurationMin);
    const useHr = mode !== 'pace' && STEADY_TYPES.has(workout.workoutType);
    if (length) steps = [`- ${length} ${target(workout.targetPace, workout.targetHrZone, useHr, options)}`.trimEnd()];
  }
  const notes = noteText(workout.description || '');
  return [notes, notes && steps.length ? '' : null, ...steps].filter(line => line !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- Calendar ----------

interface PlannedEvent {
  key: string;
  date: string;
  hash: string;
  event: Record<string, unknown>;
}

function localDate(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const isRunWorkout = (w: PlannedWorkout) => w.sport === 'Run' && w.workoutType !== 'rest';

// The runs that belong on the intervals.icu calendar now
export function plannedEvents(db: DatabaseSchema, now = new Date()): PlannedEvent[] {
  const plan = db.trainingPlan;
  if (!plan) return [];
  const today = localDate(now, db.athlete.timezone || DEFAULT_TIMEZONE);
  const last = addDays(today, AHEAD_DAYS - 1);
  return plan.weeks
    .flatMap(w => w.workouts)
    .filter(w => isRunWorkout(w) && w.status === 'planned' && w.date >= today && w.date <= last)
    .map(w => {
      const key = `aegis-${plan.id}-${w.id}`;
      const description = workoutText(w, db.athlete, {
        mode: db.intervals?.targets ?? DEFAULT_WATCH_TARGETS,
        maxHr: db.intervals?.maxHr ?? db.athlete.maxHeartRate,
      });
      const byPace = /Pace$/m.test(description);
      const byHr = /% HR$/m.test(description);
      const event = {
        category: 'WORKOUT',
        type: 'Run',
        name: w.title,
        start_date_local: `${w.date}T00:00:00`,
        description,
        external_id: key,
        // Pace when any step has one (as before heart-rate steps came in), heart rate when all steps do
        target: byPace ? 'PACE' : byHr ? 'HR' : 'AUTO',
      };
      const hash = crypto.createHash('sha1').update(JSON.stringify(event)).digest('hex').slice(0, 16);
      return { key, date: w.date, hash, event };
    });
}

export function fingerprint(events: PlannedEvent[]): string {
  return crypto.createHash('sha1').update(events.map(e => `${e.key}:${e.hash}`).join('|')).digest('hex').slice(0, 16);
}

// Brings the intervals.icu calendar in line with the plan: new runs are created, changed ones deleted and
// created again, and runs that left the plan deleted. Past and completed runs stay where they are.
export async function pushPlan(db: DatabaseSchema, now = new Date()): Promise<{ created: number; deleted: number }> {
  const link = db.intervals;
  if (!link) return { created: 0, deleted: 0 };
  const wanted = plannedEvents(db, now);
  const wantedByKey = new Map(wanted.map(e => [e.key, e]));
  const today = localDate(now, db.athlete.timezone || DEFAULT_TIMEZONE);
  const workoutsByKey = new Map(
    (db.trainingPlan?.weeks.flatMap(w => w.workouts) ?? []).map(w => [`aegis-${db.trainingPlan!.id}-${w.id}`, w])
  );

  // Settled: past or completed runs stay on the calendar and are simply forgotten
  const settled: string[] = [];
  const doomed: { key: string; eventId: number }[] = [];
  for (const [key, sent] of Object.entries(link.sent)) {
    const want = wantedByKey.get(key);
    if (want?.hash === sent.hash) continue;
    const workout = workoutsByKey.get(key);
    if (!want && (sent.date < today || (workout !== undefined && workout.status !== 'planned'))) settled.push(key);
    else doomed.push({ key, eventId: sent.eventId });
  }
  const fresh = wanted.filter(e => !link.sent[e.key] || doomed.some(d => d.key === e.key));

  try {
    for (const key of settled) delete link.sent[key];
    // What the calendar holds is only changed here after intervals.icu has confirmed it
    if (doomed.length > 0) {
      await call(link.apiKey, '/events/bulk-delete', { method: 'PUT', body: doomed.map(d => ({ id: d.eventId })) });
      for (const d of doomed) delete link.sent[d.key];
    }
    if (fresh.length > 0) {
      const created = await call<{ id: number; external_id?: string }[]>(link.apiKey, '/events/bulk?upsert=true', {
        method: 'POST',
        body: fresh.map(e => e.event),
      });
      for (const e of fresh) {
        const match = created.find(c => c.external_id === e.key);
        if (match) link.sent[e.key] = { eventId: match.id, hash: e.hash, date: e.date };
      }
    }
    link.fingerprint = fingerprint(wanted);
    link.keyRejected = false;
    link.lastPush = {
      at: now.toISOString(),
      ok: true,
      message: wanted.length === 1 ? '1 run on your intervals.icu calendar' : `${wanted.length} runs on your intervals.icu calendar`,
    };
    return { created: fresh.length, deleted: doomed.length };
  } catch (err) {
    link.keyRejected = err instanceof IntervalsKeyRejected;
    link.lastPush = {
      at: now.toISOString(),
      ok: false,
      message: link.keyRejected
        ? 'intervals.icu no longer accepts the API key. Connect again with a new one.'
        : 'Sending to intervals.icu failed. Aegis tries again with the next change.',
    };
    throw err;
  }
}

// ---------- Connection ----------

interface IntervalsAthlete {
  id: string;
  name?: string;
  icu_garmin_upload_workouts?: boolean;
  sportSettings?: { id: number; types: string[]; threshold_pace?: number | null; max_hr?: number | null }[];
}

const runSettings = (athlete: IntervalsAthlete) => athlete.sportSettings?.find(s => s.types?.includes('Run'));

// intervals.icu's max heart rate for runs, which "% HR" targets are a share of
export function intervalsMaxHr(athlete: IntervalsAthlete): number | undefined {
  const max = runSettings(athlete)?.max_hr;
  return max && max >= 120 && max <= 230 ? max : undefined;
}

export async function fetchAthlete(apiKey: string): Promise<IntervalsAthlete> {
  return call<IntervalsAthlete>(apiKey, '');
}

// Without a running threshold pace intervals.icu leaves pace targets out of what it sends to Garmin, and
// without a max heart rate the heart-rate targets: the athlete's own values go there when it has none
async function ensureRunSettings(apiKey: string, athlete: IntervalsAthlete, profile: AthleteProfile) {
  const run = runSettings(athlete);
  if (!run) return;
  const thresholdSec = parsePace(profile.thresholdPaceMinKm);
  const body: Record<string, number> = {};
  if (!run.threshold_pace && thresholdSec) body.threshold_pace = 1000 / thresholdSec;
  if (!run.max_hr && profile.maxHeartRate >= 120) body.max_hr = profile.maxHeartRate;
  if (Object.keys(body).length === 0) return;
  await call(apiKey, `/sport-settings/${run.id}`, { method: 'PUT', body });
  if (body.max_hr) run.max_hr = body.max_hr;
}

export async function connectIntervals(db: DatabaseSchema, apiKey: string, now = new Date()): Promise<IntervalsLink> {
  const athlete = await fetchAthlete(apiKey);
  // A new key starts a new calendar; workouts sent with an old key stay where they are
  db.intervals = {
    apiKey,
    athleteName: athlete.name,
    connectedAt: now.toISOString(),
    garminUpload: athlete.icu_garmin_upload_workouts,
    sent: db.intervals?.apiKey === apiKey ? db.intervals.sent : {},
    targets: db.intervals?.targets,
  };
  try {
    await ensureRunSettings(apiKey, athlete, db.athlete);
  } catch (err) {
    console.warn('Setting the threshold pace and max heart rate on intervals.icu failed:', (err as Error).message);
  }
  db.intervals.maxHr = intervalsMaxHr(athlete);
  // The key works; a failed first push shows in lastPush and is tried again with the next change
  await pushPlan(db, now).catch(() => undefined);
  return db.intervals;
}

// Removes the upcoming runs Aegis put on the calendar, then forgets the key
export async function disconnectIntervals(db: DatabaseSchema, now = new Date()) {
  const link = db.intervals;
  if (!link) return;
  const today = localDate(now, db.athlete.timezone || DEFAULT_TIMEZONE);
  const upcoming = Object.values(link.sent).filter(s => s.date >= today).map(s => ({ id: s.eventId }));
  try {
    if (upcoming.length > 0) await call(link.apiKey, '/events/bulk-delete', { method: 'PUT', body: upcoming });
  } catch (err) {
    console.warn('Removing workouts from intervals.icu failed:', (err as Error).message);
  }
  db.intervals = undefined;
}

// ---------- Keeping the calendar current ----------

const pushes = new Map<string, Promise<void>>();

// Pushes when the runs to send have changed (a plan change, or a new day moving the two weeks along)
export function pushIfChanged(userId: string, db: DatabaseSchema, now = new Date()): Promise<void> {
  const link = db.intervals;
  if (!link || link.keyRejected) return Promise.resolve();
  if (link.fingerprint === fingerprint(plannedEvents(db, now))) return Promise.resolve();
  const previous = pushes.get(userId) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      if (db.intervals !== link || link.fingerprint === fingerprint(plannedEvents(db, now))) return;
      try {
        await pushPlan(db, now);
      } catch (err) {
        console.warn(`Sending workouts to intervals.icu failed for user ${userId}:`, (err as Error).message);
      }
      await saveUserDatabase(userId, db);
    })
    .finally(() => {
      if (pushes.get(userId) === next) pushes.delete(userId);
    });
  pushes.set(userId, next);
  return next;
}

// Plan changes come from many places (plan builds, the coach, swaps, edits); every save is a chance to
// notice them. A short wait lets a burst of saves end first.
const PUSH_DELAY_MS = 5000;
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function watchPlanChanges() {
  onUserSaved(userId => {
    clearTimeout(timers.get(userId));
    timers.set(
      userId,
      setTimeout(async () => {
        timers.delete(userId);
        pushIfChanged(userId, await getUserDatabase(userId));
      }, PUSH_DELAY_MS)
    );
  });
}
