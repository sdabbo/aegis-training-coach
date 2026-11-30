// Training plan generation. Gemini first writes a week-by-week outline (small and fast), then the
// detailed workouts in blocks of a few weeks that run in parallel. That keeps an 18-week plan to well
// under a minute and gives real progress steps. Weeks Gemini fails to produce come from a standard
// template, so a build always finishes with a usable plan.
import {
  AthleteAssessment,
  DatabaseSchema,
  FixedPeriod,
  Goal,
  PlanCheck,
  PlanPreferences,
  PlannedWorkout,
  SportType,
  StepIntensity,
  StravaActivity,
  TrainingPlan,
  TrainingWeek,
  WorkoutIntensity,
  WorkoutStep,
} from './types.js';
import { generate } from './gemini.js';
import { LimitError } from './usage.js';
import { hasTerrainSteps, heartRateZones, paceZones, parsePace, formatPaceSec, normalizeSteps, stepPaceSec, stepTargets, stepTotals, targetsForStep } from './zones.js';
import { analyzeRun } from './runAnalysis.js';
import { assessAthlete } from './assessment.js';
import { loadSummary, projectPlanLoad } from './load.js';
import { DraftWeek, DraftWorkout, OutlineWeek, enforceOutline, findIssues, fixInCode, planRules, PlanRules } from './planRules.js';

const MAX_WEEKS = 24;
const MIN_WEEKS = 3;
const WEEKS_PER_BLOCK = 3;
const PARALLEL_BLOCKS = 4;
const DAY_MS = 86400000;

export const RACE_DISTANCE_KM: Partial<Record<Goal['eventType'], number>> = {
  marathon: 42.2,
  half_marathon: 21.1,
  '10k': 10,
  '5k': 5,
};

export interface BuildProgress {
  done: number;
  total: number;
  step: string;
}

// ---------- Dates ----------

function toLocalYMD(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function mondayOf(d: Date): Date {
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday;
}

function addDays(d: Date, days: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + days);
  return next;
}

// Plans end in race week: a race far away gets a plan that starts later, never one that stops early
export function planWindow(goal: Goal, customWeeks?: number, today = new Date()) {
  const thisMonday = mondayOf(today);
  const raceDate = new Date(`${goal.targetDate}T12:00:00`);
  const raceMonday = mondayOf(raceDate);
  const weeksToRace = Math.round((raceMonday.getTime() - thisMonday.getTime()) / (7 * DAY_MS)) + 1;
  const raceAhead = weeksToRace >= 1;

  let totalWeeks = customWeeks || (raceAhead ? Math.min(MAX_WEEKS, Math.max(MIN_WEEKS, weeksToRace)) : 8);
  totalWeeks = Math.max(1, Math.min(MAX_WEEKS, totalWeeks));
  if (raceAhead) totalWeeks = Math.min(totalWeeks, weeksToRace);

  const planStart = raceAhead && weeksToRace > totalWeeks ? addDays(raceMonday, -7 * (totalWeeks - 1)) : thisMonday;
  const race = raceAhead ? { weekIndex: totalWeeks - 1, dayOffset: (raceDate.getDay() + 6) % 7 } : null;
  return { planStart, totalWeeks, race };
}

// ---------- Calendar ----------

// Gemini places dates the athlete mentions ("XC skiing from 23.12.") far more reliably when every week and
// day is spelled out than when it has to count weeks from the start date itself
const dayLabel = (d: Date) =>
  `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })} (${toLocalYMD(d)})`;

function weekCalendar(planStart: Date, totalWeeks: number): string {
  return Array.from({ length: totalWeeks }, (_, i) => {
    const start = addDays(planStart, i * 7);
    return `Week ${i + 1}: ${dayLabel(start)} to ${dayLabel(addDays(start, 6))}`;
  }).join('\n');
}

function dayCalendar(planStart: Date, from: number, to: number): string {
  const lines: string[] = [];
  for (let week = from; week <= to; week++) {
    const start = addDays(planStart, (week - 1) * 7);
    const days = Array.from({ length: 7 }, (_, d) => `${d} = ${dayLabel(addDays(start, d))}`);
    lines.push(`Week ${week}: ${days.join(', ')}`);
  }
  return lines.join('\n');
}

// ---------- Fixed days ----------

const FIXED_SPORTS: SportType[] = ['Run', 'Ride', 'Swim', 'Walk', 'Hike', 'NordicSki', 'Workout', 'Rest'];
const MAX_FIXED_PERIODS = 10;
const MAX_FIXED_PERIOD_DAYS = 60;

const SPORT_TITLES: Record<SportType, string> = {
  Run: 'Run',
  Ride: 'Ride',
  Swim: 'Swim',
  Walk: 'Walk',
  Hike: 'Hike',
  NordicSki: 'Cross-country skiing',
  Workout: 'Workout',
  Rest: 'Rest',
};

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const validYMD = (value: unknown): value is string =>
  typeof value === 'string' && YMD.test(value) && toLocalYMD(new Date(`${value}T12:00:00`)) === value;

// Checks fixed periods from the coach or the app; throws a message the athlete can act on
export function validateFixedPeriods(input: unknown): FixedPeriod[] {
  if (!Array.isArray(input)) throw new Error('Fixed days must be a list.');
  if (input.length > MAX_FIXED_PERIODS) throw new Error(`At most ${MAX_FIXED_PERIODS} fixed periods are possible.`);
  return input.map((raw: any) => {
    if (!validYMD(raw?.startDate) || !validYMD(raw?.endDate)) throw new Error('Fixed days need a start and end date (YYYY-MM-DD).');
    if (raw.endDate < raw.startDate) throw new Error(`Fixed days end before they start (${raw.startDate} to ${raw.endDate}).`);
    const days = Math.round((new Date(`${raw.endDate}T12:00:00`).getTime() - new Date(`${raw.startDate}T12:00:00`).getTime()) / DAY_MS) + 1;
    if (days > MAX_FIXED_PERIOD_DAYS) throw new Error(`A fixed period can be at most ${MAX_FIXED_PERIOD_DAYS} days long.`);
    if (!FIXED_SPORTS.includes(raw.sport)) throw new Error(`Unknown sport for fixed days: ${raw.sport}.`);
    const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 200) : '';
    return { startDate: raw.startDate, endDate: raw.endDate, sport: raw.sport, ...(note ? { note } : {}) };
  });
}

// Every date of the plan that falls in one of the athlete's fixed periods (later periods win on overlap)
export function fixedDaysInPlan(periods: FixedPeriod[] | undefined, planStart: Date, totalWeeks: number): Map<string, FixedPeriod> {
  const first = toLocalYMD(planStart);
  const last = toLocalYMD(addDays(planStart, totalWeeks * 7 - 1));
  const days = new Map<string, FixedPeriod>();
  for (const period of periods ?? []) {
    for (let d = new Date(`${period.startDate}T12:00:00`); toLocalYMD(d) <= period.endDate; d = addDays(d, 1)) {
      const ymd = toLocalYMD(d);
      if (ymd >= first && ymd <= last) days.set(ymd, period);
    }
  }
  return days;
}

const describePeriod = (p: FixedPeriod) =>
  `${p.startDate} to ${p.endDate}: ${p.sport === 'Rest' ? 'no training' : `${SPORT_TITLES[p.sport]} every day`}${p.note ? ` (${p.note})` : ''}`;

// The athlete's usual session in a sport, so a fixed ski day looks like their ski days last winter
function typicalSession(activities: StravaActivity[], sport: SportType) {
  const twoYearsAgo = Date.now() - 730 * DAY_MS;
  const sessions = activities.filter(a => sportOf(a) === sport && new Date(a.start_date).getTime() >= twoYearsAgo);
  if (sessions.length === 0) return { km: 0, minutes: 60 };
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  return {
    km: Math.round(median(sessions.map(a => a.distance / 1000))),
    minutes: Math.max(15, Math.round(median(sessions.map(a => a.moving_time / 60)) / 5) * 5),
  };
}

export function fixedWorkout(db: DatabaseSchema, period: FixedPeriod) {
  if (period.sport === 'Rest') {
    return { title: 'Rest', sport: 'Rest', workoutType: 'rest', targetDistanceKm: 0, targetDurationMin: 0, description: period.note || 'Day off you planned.' };
  }
  const typical = typicalSession(db.activities, period.sport);
  return {
    title: SPORT_TITLES[period.sport],
    sport: period.sport,
    workoutType: period.sport === 'Run' ? 'easy' : 'cross',
    targetDistanceKm: typical.km,
    targetDurationMin: typical.minutes,
    targetPace: '',
    targetHrZone: heartRateZones(db.athlete)[1] ?? '',
    description: period.note || 'Planned by you.',
    coachNotes: 'Mostly easy, so it adds aerobic base without draining you.',
  };
}

// ---------- Training history ----------

const sportOf = (a: StravaActivity) => a.sport_type || a.type;
const ROAD_RUNS = new Set(['Run', 'VirtualRun']);

// Monthly totals per sport, so the plan can build on real volume and on what the athlete did at the same
// time last year (e.g. a ski holiday)
function monthlyHistory(activities: StravaActivity[], months = 15) {
  const since = new Date();
  since.setMonth(since.getMonth() - months, 1);
  const byMonth = new Map<string, Map<string, { sessions: number; km: number; hours: number }>>();
  for (const a of activities) {
    if (new Date(a.start_date) < since) continue;
    const month = a.start_date_local.slice(0, 7);
    const sports = byMonth.get(month) ?? new Map();
    const totals = sports.get(sportOf(a)) ?? { sessions: 0, km: 0, hours: 0 };
    totals.sessions++;
    totals.km += a.distance / 1000;
    totals.hours += a.moving_time / 3600;
    sports.set(sportOf(a), totals);
    byMonth.set(month, sports);
  }
  return [...byMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, sports]) => ({
      month,
      sports: Object.fromEntries(
        [...sports.entries()].map(([sport, t]) => [sport, `${t.sessions}x, ${Math.round(t.km)} km, ${Math.round(t.hours * 10) / 10} h`])
      ),
    }));
}

function weeklyRunKm(activities: StravaActivity[], weeks = 8) {
  const thisMonday = mondayOf(new Date());
  return Array.from({ length: weeks }, (_, i) => {
    const start = addDays(thisMonday, -7 * (weeks - i));
    const end = addDays(start, 7);
    const km = activities
      .filter(a => sportOf(a).includes('Run') && new Date(a.start_date) >= start && new Date(a.start_date) < end)
      .reduce((sum, a) => sum + a.distance / 1000, 0);
    return { weekOf: toLocalYMD(start), runKm: Math.round(km) };
  });
}

// Best road-run performances of the last year, scaled to the standard distances
function bestEfforts(activities: StravaActivity[]) {
  const yearAgo = Date.now() - 365 * DAY_MS;
  const efforts: Record<string, string> = {};
  for (const [label, km] of [['5 km', 5], ['10 km', 10], ['Half marathon', 21.0975], ['Marathon', 42.195]] as const) {
    let best: { seconds: number; date: string } | null = null;
    for (const a of activities) {
      const distance = a.distance / 1000;
      if (!ROAD_RUNS.has(sportOf(a)) || new Date(a.start_date).getTime() < yearAgo) continue;
      if (distance < km || distance > km * 1.15) continue;
      const seconds = (a.moving_time * km) / distance;
      if (!best || seconds < best.seconds) best = { seconds, date: a.start_date_local.slice(0, 10) };
    }
    if (best) {
      const h = Math.floor(best.seconds / 3600);
      const m = Math.floor((best.seconds % 3600) / 60);
      const sec = Math.round(best.seconds % 60);
      efforts[label] = `${h > 0 ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(sec).padStart(2, '0')} (${best.date})`;
    }
  }
  return efforts;
}

// ---------- Prompts ----------
// Prompt layout (role, goal, principles and a final checklist; then task, guardrails, inputs, constraints and
// output) follows garmin-ai-coach (MIT, (c) 2024 Zett). The coaching rules are in planRules.ts.

const SYSTEM_INSTRUCTION = `You are an experienced endurance coach writing a running training plan for one athlete.

## Goal
A plan the athlete can follow week by week that brings them to race day fit, healthy and fresh.

## Principles
- Individual: start from the athlete's current form (the last weeks), not their best ever. A strong running foundation comes back quickly; a beginner builds slowly.
- Progressive overload with recovery: volume grows gradually, with a lighter recovery week every few weeks and a taper before the race.
- Mostly easy: about 80% of running time is easy (Zone 1-2). Easy running is the foundation; never trade it for more intensity.
- Quality with purpose and space: at most two quality sessions a week plus the long run, at least 48 hours apart, VO2max intervals at most once a week, and the day after the long run is easy or rest.
- Specific: closer to the race, sessions look more like the race (race-pace blocks, race pace in long runs) while volume stops growing.
- Practical: respect the athlete's fixed days, preferences, usual long-run day and other sports.

## Final checklist
- Numbers stay within the guardrails you are given.
- Paces and heart rates come from the athlete's zones.
- Titles in sentence case, descriptions in plain language, output compact and in exactly the requested format.`;

function athleteBrief(db: DatabaseSchema, goal: Goal, preferences: PlanPreferences, assessment: AthleteAssessment) {
  const load = loadSummary(db);
  return {
    athlete: {
      name: `${db.athlete.firstname} ${db.athlete.lastname}`.trim() || undefined,
      maxHeartRate: db.athlete.maxHeartRate,
      restingHeartRate: db.athlete.restingHeartRate,
      thresholdPace: `${db.athlete.thresholdPaceMinKm} min/km`,
      heartRateZones: heartRateZones(db.athlete),
      paceZones: paceZones(db.athlete),
    },
    assessment: {
      summary: assessment.summary,
      foundation: assessment.foundation,
      currentForm: assessment.currentForm,
      usualLongRunDay: assessment.longRunDay,
    },
    trainingLoad: {
      fitness: load.fitness,
      fatigue: load.fatigue,
      form: load.form,
      loadLast7Days: load.load7d,
      averageWeeklyLoadLast4Weeks: load.avgWeeklyLoad28d,
      note: 'Load: an hour at threshold scores 100. Fitness is the 42-day average daily load, fatigue the 7-day one, form = fitness - fatigue.',
    },
    training: {
      weeklyRunKmLast8Weeks: weeklyRunKm(db.activities),
      bestEffortsLast12Months: bestEfforts(db.activities),
      monthlyTotalsBySport: monthlyHistory(db.activities),
    },
    goal: {
      title: goal.title,
      event: goal.eventType,
      raceDistanceKm: RACE_DISTANCE_KM[goal.eventType],
      raceDate: goal.targetDate,
      targetTime: goal.targetTime,
      peakWeeklyVolumeKm: goal.targetWeeklyVolumeKm,
      notes: goal.notes || undefined,
    },
    preferences: preferences.note || undefined,
    fixedDays: preferences.fixedPeriods?.length ? preferences.fixedPeriods.map(describePeriod) : undefined,
  };
}

function guardrails(rules: PlanRules, fitness: number): string {
  const lines: string[] = [];
  if (rules.runFocused) {
    const pct = Math.round(rules.maxWeeklyIncrease * 100);
    lines.push(
      `- Week 1: at most ${rules.firstWeekMaxKm} km of running, long run at most ${rules.firstLongRunMaxKm} km.`,
      `- Weekly running grows by at most ${pct}% (or ${rules.minWeeklyStepKm} km) over the highest week so far, up to a peak of about ${rules.peakWeeklyKm} km.`,
      `- After every ${rules.buildWeeksBeforeRecovery} build weeks, a recovery week (phase "Recovery"): about 30% less running, a 30% shorter long run, no threshold or interval sessions.`,
      `- The long run grows by at most ${rules.maxLongRunIncreaseKm} km a week, up to ${rules.peakLongRunKm} km, is at most ${Math.round(rules.longRunMaxShare * 100)}% of the week's running and never takes more than ${rules.maxLongRunMinutes / 60} hours.`
    );
  }
  const taper = rules.taperFactors.map(f => `${Math.round(f * 100)}%`).join(', ');
  lines.push(
    `- Taper: the last ${rules.taperFactors.length} week(s) at ${taper} of the peak week's volume, keeping short race-pace efforts so the legs stay sharp.`,
    `- Fitness (now ${fitness}) should rise by at most ${rules.maxFitnessRampPerWeek} points a week; aim for a race-day form of +${rules.raceDayForm[0]} to +${rules.raceDayForm[1]}.`
  );
  return lines.join('\n');
}

const DATE_RULES = `Dates the athlete mentions (in any format, e.g. "23.12." means 23 December) must be placed using the calendar: find the week and day whose date matches. Never shift such events to other weeks. The athlete's fixedDays are already decided: plan exactly that sport on each of those dates and plan the days around them so the week still makes sense. When the athlete asks to repeat what they did at a certain time last year, use the monthly totals by sport from that time.`;

// Formats are described in the prompt rather than enforced with a response schema: with a schema,
// Gemini often loops inside one text field until it hits the output limit. Word limits keep output compact.
const OUTLINE_FORMAT = `{
  "title": "short plan title, e.g. 18 weeks to a 3:30 marathon",
  "weeks": [
    {
      "weekNumber": 1,
      "phase": "Base" | "Build" | "Peak" | "Taper" | "Race Week" | "Recovery",
      "focus": "one sentence, max 15 words",
      "targetVolumeKm": 45,
      "longRunKm": 16,
      "runDays": 4,
      "keySessions": "max 12 words, e.g. Threshold 3x8 min; strides",
      "events": "dated plans from the athlete for this week, e.g. XC skiing 23-27 Dec, or empty"
    }
  ]
}`;

const BLOCK_FORMAT = `{
  "weeks": [
    {
      "weekNumber": 1,
      "workouts": [
        {
          "dayOffset": 0,
          "title": "max 5 words",
          "sport": "Run" | "Rest" | "Ride" | "Swim" | "NordicSki" | "Hike" | "Workout",
          "workoutType": "recovery" | "easy" | "aerobic" | "tempo" | "threshold" | "intervals" | "long_run" | "race_pace" | "rest" | "cross",
          "targetDistanceKm": 10,
          "targetDurationMin": 55,
          "description": "purpose and how it should feel, max 25 words",
          "steps": [
            { "kind": "warmup", "intensity": "easy", "durationMin": 15 },
            { "repeat": 5, "steps": [
              { "kind": "work", "intensity": "interval", "distanceKm": 1 },
              { "kind": "recovery", "intensity": "recovery", "durationMin": 2 }
            ] },
            { "kind": "cooldown", "intensity": "easy", "durationMin": 10 }
          ],
          "ifTired": "an easier option for a tired day, max 15 words",
          "coachNotes": "one practical tip, max 20 words, optional"
        }
      ]
    }
  ]
}`;

// Session library, adapted from endurance-coach-skill's run templates (templates/run/*.yaml, MIT)
const SESSION_TYPES = `Session types (step intensities: recovery, easy, marathon, threshold, interval, repetition):
- Easy run: 30-75 min easy. Recovery run: 20-40 min recovery.
- Long run: 60-210 min easy. In Build and Peak for half marathon and longer, the last 15-40 min may be at marathon pace.
- Strides: an easy run, then 4-8 x 20-30 s repetition with 90 s easy jog. Good in Base, recovery weeks and race week.
- Tempo: 10-15 min easy, 15-40 min marathon or threshold, 10 min easy.
- Threshold: 15 min easy, 3-5 x 6-10 min threshold with 2 min recovery (or 20-40 min continuous), 10 min easy.
- VO2max intervals: 15 min easy, 5-8 x 800-1000 m interval with 2-3 min recovery, or 8-12 x 400 m with 90 s recovery, 10 min easy.
- Hills: 10 min easy, 6-10 x 60-90 s uphill at repetition effort, jog down, 10 min easy.
- Fartlek: 10 min easy, 8-12 x 1 min interval with 2 min easy, 10 min easy.
- Progression: 40% easy, 30% marathon, 30% threshold.
- Marathon-pace run: 15 min easy, 8-16 km marathon, 10 min easy.
- Race week: short easy runs of 25-30 min with 4-6 strides; rest or a 15-20 min shakeout the day before the race.`;

// Race-day pacing and fueling, from endurance-coach-skill reference/race-day.md (MIT)
const RACE_GUIDANCE = `Race-day workout description: a pacing plan and fueling. Pacing: under 60 min a negative split; 60-90 min even; 2-4 h even with a controlled start (marathon: first half 5-10 s/km slower than goal pace); over 4 h a conservative start. Carbohydrate per hour: under 75 min 0-30 g, 1-2.5 h 30-60 g, 2.5-4 h 60-90 g (a gel every 45-60 min from minute 45), over 4 h 80-120 g. Nothing new on race day.`;

function raceNote(goal: Goal, race: { weekIndex: number; dayOffset: number } | null) {
  if (!race) return 'The race date is not inside this plan.';
  const day = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][race.dayOffset];
  return `Week ${race.weekIndex + 1} is race week. The race (${goal.title}) is on ${day} of that week (dayOffset ${race.dayOffset}); plan it as a race_pace workout titled "${goal.title}" with the race distance, and only rest after it.`;
}

// Caps keep a bad response short: a block of three weeks with steps needs about 6k output tokens
const THINKING_BUDGET = 1024;
const MAX_OUTPUT_TOKENS = 16000;

async function generateJson<T>(prompt: string, format: string, label: string): Promise<T> {
  const response = await generate(
    `${prompt}\n\n## Output\nReturn only JSON in exactly this format, and respect the word limits:\n${format}`,
    {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      thinkingConfig: { thinkingBudget: THINKING_BUDGET },
    },
    label
  );
  const raw = response.text || '{}';
  try {
    return parseFirstJson<T>(raw);
  } catch (err: any) {
    // Show where the output went wrong (usually a runaway string) without logging the whole response
    throw new Error(`${err.message}; finish reason ${response.candidates?.[0]?.finishReason}; output ends with: ${JSON.stringify(raw.slice(-160))}`);
  }
}

// Parses the first complete JSON object; the model sometimes adds stray text after it
export function parseFirstJson<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    const start = raw.indexOf('{');
    let depth = 0;
    let inString = false;
    for (let i = start; start >= 0 && i < raw.length; i++) {
      const c = raw[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return JSON.parse(raw.slice(start, i + 1)) as T;
    }
    throw err;
  }
}

// ---------- Workouts from the model ----------

const SPORTS: SportType[] = ['Run', 'Rest', 'Ride', 'Swim', 'Walk', 'Hike', 'NordicSki', 'Workout'];
const WORKOUT_TYPES: WorkoutIntensity[] = ['recovery', 'easy', 'aerobic', 'tempo', 'threshold', 'intervals', 'long_run', 'race_pace', 'rest', 'cross'];
const HR_ZONE_FOR: Record<StepIntensity, number> = { recovery: 0, easy: 1, marathon: 2, threshold: 3, interval: 4, repetition: 4 };
const round1 = (n: number) => Math.round(n * 10) / 10;

// The intensity a session is about: its hardest work when there are at least 5 minutes of it, so an easy run
// with a few strides counts as easy
function mainIntensity(steps: WorkoutStep[], athlete: DatabaseSchema['athlete']): StepIntensity {
  const order: StepIntensity[] = ['recovery', 'easy', 'marathon', 'threshold', 'interval', 'repetition'];
  const minutes = new Map<StepIntensity, number>();
  const visit = (list: WorkoutStep[], times: number) => {
    for (const step of list) {
      if (step.steps) visit(step.steps, times * (step.repeat ?? 1));
      else if (step.kind === 'work' || step.kind === 'steady') {
        const stepMinutes = step.durationMin ?? ((step.distanceKm ?? 0) * stepPaceSec(step.intensity, athlete)) / 60;
        minutes.set(step.intensity, (minutes.get(step.intensity) ?? 0) + stepMinutes * times);
      }
    }
  };
  visit(steps, 1);
  const hard = [...minutes].filter(([, m]) => m >= 5).sort((a, b) => order.indexOf(b[0]) - order.indexOf(a[0]));
  return hard[0]?.[0] ?? 'easy';
}

// After the athlete changes their zones: upcoming runs get their step targets, main pace and heart-rate zone
// from the new profile. The race keeps its goal pace. Returns how many workouts changed.
export function refreshPlanTargets(plan: TrainingPlan, athlete: DatabaseSchema['athlete'], fromDate: string, raceDate?: string): number {
  const retarget = (steps: WorkoutStep[]): WorkoutStep[] =>
    steps.map(step => (step.steps ? { ...step, steps: retarget(step.steps) } : { ...step, ...targetsForStep(step, athlete) }));
  let changed = 0;
  for (const workout of plan.weeks.flatMap(w => w.workouts)) {
    if (workout.date < fromDate || workout.date === raceDate || workout.sport !== 'Run' || !workout.steps?.length) continue;
    workout.steps = retarget(workout.steps);
    const main = mainIntensity(workout.steps, athlete);
    const targets = stepTargets(main, athlete);
    // Hill sessions go by effort (see targetsForStep)
    if (hasTerrainSteps(workout.steps)) {
      workout.targetPace = '';
      workout.targetHrZone = '';
    } else {
      workout.targetPace = targets.targetPace ? `${targets.targetPace} min/km` : workout.targetPace;
      workout.targetHrZone = heartRateZones(athlete)[HR_ZONE_FOR[main]] ?? workout.targetHrZone;
    }
    changed++;
  }
  return changed;
}

// "1 km easy, 2 km easy, 1 km easy" is one easy run
function mergeEasySteps(steps: WorkoutStep[]): WorkoutStep[] {
  if (steps.length < 2 || steps.some(s => s.steps || s.intensity !== 'easy')) return steps;
  const byDistance = steps.every(s => s.distanceKm);
  const total = steps.reduce((sum, s) => sum + (byDistance ? s.distanceKm ?? 0 : s.durationMin ?? 0), 0);
  return [{ ...steps[0], kind: 'steady', ...(byDistance ? { distanceKm: round1(total), durationMin: undefined } : { durationMin: Math.round(total), distanceKm: undefined }) }];
}

function toDraft(raw: any, dayOffset: number, athlete: DatabaseSchema['athlete']): DraftWorkout {
  const sport: SportType = SPORTS.includes(raw?.sport) ? raw.sport : 'Run';
  const workoutType: WorkoutIntensity = WORKOUT_TYPES.includes(raw?.workoutType) ? raw.workoutType : 'easy';
  if (sport === 'Rest' || workoutType === 'rest') {
    return { dayOffset, title: raw?.title || 'Rest', sport: 'Rest', workoutType: 'rest', targetDistanceKm: 0, targetDurationMin: 0, targetPace: '-', targetHrZone: 'Rest', description: raw?.description || 'Rest day.' };
  }
  let km = Number(raw?.targetDistanceKm) || 0;
  let minutes = Number(raw?.targetDurationMin) || 0;
  const normalized = sport === 'Run' ? normalizeSteps(raw?.steps, athlete) : undefined;
  const steps = normalized && mergeEasySteps(normalized);
  let targetPace = '';
  let targetHrZone = heartRateZones(athlete)[1] ?? '';
  if (steps) {
    // The steps are the session; their totals win when they roughly agree with the model's own numbers
    const totals = stepTotals(steps, athlete);
    if (!minutes || Math.abs(totals.minutes - minutes) <= minutes * 0.25) {
      minutes = Math.round(totals.minutes);
      km = round1(totals.km);
    }
    const main = mainIntensity(steps, athlete);
    const targets = stepTargets(main, athlete);
    targetPace = targets.targetPace ? `${targets.targetPace} min/km` : '';
    targetHrZone = heartRateZones(athlete)[HR_ZONE_FOR[main]] ?? targetHrZone;
  }
  return {
    dayOffset,
    title: String(raw?.title || 'Run'),
    sport,
    workoutType,
    targetDistanceKm: round1(km),
    targetDurationMin: Math.round(minutes),
    targetPace,
    targetHrZone,
    description: String(raw?.description || ''),
    coachNotes: raw?.coachNotes || undefined,
    ifTired: raw?.ifTired || undefined,
    steps,
  };
}

export function parseDuration(hms: string): number | null {
  const parts = hms.split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n))) return null;
  const seconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts.length === 2 ? parts[0] * 60 + parts[1] : null;
  return seconds && seconds > 0 ? seconds : null;
}

// The race itself, paced from the goal time when there is one
function raceWorkout(goal: Goal, model: DraftWorkout | undefined, athlete: DatabaseSchema['athlete']): DraftWorkout {
  const km = RACE_DISTANCE_KM[goal.eventType] ?? model?.targetDistanceKm ?? 0;
  const seconds = goal.targetTime ? parseDuration(goal.targetTime) : null;
  const pace = seconds && km ? formatPaceSec(seconds / km) : undefined;
  const intensity: StepIntensity = km >= 30 ? 'marathon' : km >= 15 ? 'threshold' : 'interval';
  return {
    dayOffset: model?.dayOffset ?? 0,
    title: goal.title,
    sport: 'Run',
    workoutType: 'race_pace',
    targetDistanceKm: km,
    targetDurationMin: seconds ? Math.round(seconds / 60) : model?.targetDurationMin ?? 0,
    targetPace: pace ? `${pace} min/km` : model?.targetPace ?? '',
    targetHrZone: model?.targetHrZone ?? '',
    description: model?.description || 'Race day. Start controlled, settle into goal pace, and fuel early.',
    coachNotes: model?.coachNotes,
    steps: km ? [{ kind: 'steady', intensity, distanceKm: km, ...(pace ? { targetPace: pace } : stepTargets(intensity, athlete)) }] : undefined,
    locked: true,
    isRace: true,
  };
}

// ---------- Fallback ----------

// Template week used when Gemini can't produce one; paces and zones come from the athlete profile
function templateWeek(db: DatabaseSchema, week: OutlineWeek): DraftWorkout[] {
  const athlete = db.athlete;
  const easyPace = stepPaceSec('easy', athlete);
  const minutesFor = (km: number) => Math.round((km * easyPace) / 60);
  const long = Math.max(5, week.longRunKm || Math.round(week.targetVolumeKm * 0.35));
  const rest = (dayOffset: number): DraftWorkout => ({ dayOffset, title: 'Rest', sport: 'Rest', workoutType: 'rest', targetDistanceKm: 0, targetDurationMin: 0, targetPace: '-', targetHrZone: 'Rest', description: 'Rest day. Light mobility work is fine.' });
  const easy = (dayOffset: number, km: number, title = 'Easy run'): DraftWorkout => ({
    dayOffset,
    title,
    sport: 'Run',
    workoutType: 'easy',
    targetDistanceKm: km,
    targetDurationMin: minutesFor(km),
    targetPace: `${stepTargets('easy', athlete).targetPace} min/km`,
    targetHrZone: heartRateZones(athlete)[1] ?? '',
    description: 'Relaxed, conversational running.',
    steps: [{ kind: 'steady', intensity: 'easy', durationMin: minutesFor(km), ...stepTargets('easy', athlete) }],
    ifTired: 'Shorten to 30 minutes or rest.',
  });
  const remaining = Math.max(9, week.targetVolumeKm - long);
  const quality: DraftWorkout =
    week.phase === 'Base' || week.phase === 'Recovery' || week.phase === 'Taper'
      ? { ...easy(1, Math.round(remaining * 0.35), 'Easy run with strides'), description: 'Easy running, then 6 x 20 s strides with full recovery.' }
      : {
          dayOffset: 1,
          title: 'Threshold intervals',
          sport: 'Run',
          workoutType: 'threshold',
          targetDistanceKm: 0,
          targetDurationMin: 0,
          description: '4 x 8 min at threshold with 2 min easy jog.',
          ifTired: 'Run 40 minutes easy instead.',
          steps: normalizeSteps(
            [
              { kind: 'warmup', intensity: 'easy', durationMin: 15 },
              { repeat: 4, steps: [{ kind: 'work', intensity: 'threshold', durationMin: 8 }, { kind: 'recovery', intensity: 'recovery', durationMin: 2 }] },
              { kind: 'cooldown', intensity: 'easy', durationMin: 10 },
            ],
            athlete
          ),
        };
  if (quality.steps && !quality.targetDurationMin) {
    const totals = stepTotals(quality.steps, athlete);
    quality.targetDurationMin = Math.round(totals.minutes);
    quality.targetDistanceKm = round1(totals.km);
    quality.targetPace = `${stepTargets('threshold', athlete).targetPace} min/km`;
    quality.targetHrZone = heartRateZones(athlete)[3] ?? '';
  }
  return [
    rest(0),
    quality,
    easy(2, Math.round(remaining * 0.35)),
    rest(3),
    easy(4, Math.round(remaining * 0.3), 'Steady run'),
    rest(5),
    { ...easy(6, long, 'Long run'), workoutType: 'long_run', description: 'Easy long run. Practise fuelling every 40-45 minutes.' },
  ];
}

// ---------- Generation ----------

type BlockResult = { weeks: { weekNumber: number; workouts: any[] }[] };
type RaceSlot = { weekIndex: number; dayOffset: number } | null;

// Everything needed to write and check weeks of one plan: the athlete's assessment, the rules, the prompt
// inputs, and the fixed days and race placed by code. Used for new plans and for rewriting weeks.
function createPlanner(db: DatabaseSchema, goal: Goal, preferences: PlanPreferences, planStart: Date, totalWeeks: number, race: RaceSlot) {
  const athlete = db.athlete;
  const assessment = assessAthlete(db);
  const rules = planRules(goal, assessment, totalWeeks, athlete);
  const brief = JSON.stringify(athleteBrief(db, goal, preferences, assessment));
  const fixedDays = fixedDaysInPlan(preferences.fixedPeriods, planStart, totalWeeks);
  const raceYMD = race ? toLocalYMD(addDays(planStart, race.weekIndex * 7 + race.dayOffset)) : null;
  const raceDayIndex = race ? race.weekIndex * 7 + race.dayOffset : null;
  const longRunDay = assessment.longRunDay ?? 'Sunday';

  const fixedDaysNote = (from: number, to: number) => {
    const lines: string[] = [];
    for (let week = from; week <= to; week++) {
      for (let day = 0; day < 7; day++) {
        const date = addDays(planStart, (week - 1) * 7 + day);
        const period = fixedDays.get(toLocalYMD(date));
        if (period) lines.push(`Week ${week} dayOffset ${day} (${dayLabel(date)}): ${period.sport}${period.note ? `, ${period.note}` : ''}`);
      }
    }
    return lines.length ? `\nFixed days in these weeks (use exactly this sport on these days):\n${lines.join('\n')}` : '';
  };

  // Seven days per week, with the athlete's fixed days and the race put in place by code
  const toDraftWeek = (weekNumber: number, raw: any[]): DraftWeek => {
    const index = weekNumber - 1;
    const workouts = Array.from({ length: 7 }, (_, dayOffset) => {
      const date = toLocalYMD(addDays(planStart, index * 7 + dayOffset));
      const fromModel = raw.find(w => Number(w?.dayOffset) === dayOffset);
      let draft = fromModel ? toDraft(fromModel, dayOffset, athlete) : toDraft({ sport: 'Rest', workoutType: 'rest' }, dayOffset, athlete);
      if (date === raceYMD) return { ...raceWorkout(goal, draft, athlete), dayOffset };
      const fixed = fixedDays.get(date);
      if (fixed) {
        if (draft.sport !== fixed.sport) {
          const planned = fixedWorkout(db, fixed);
          draft = { ...toDraft(planned, dayOffset, athlete), description: planned.description };
        }
        draft.locked = true;
      }
      return draft;
    });
    return { weekNumber, workouts };
  };

  const raceInWeeks = (from: number, to: number) => race !== null && race.weekIndex + 1 >= from && race.weekIndex + 1 <= to;

  // Writes weeks from..to in detail, checks them and lets Gemini fix what breaks the rules, once.
  // Returns null if Gemini fails twice.
  const writeWeeks = async (from: number, to: number, outline: OutlineWeek[], extra = ''): Promise<{ weeks: DraftWeek[]; repaired: boolean } | null> => {
    const prompt = `## Task
Write the detailed workouts for weeks ${from}-${to}.

## Outline (all weeks; follow it for these weeks)
${JSON.stringify(outline)}
${raceNote(goal, race)}

## Calendar of these weeks (dayOffset = date)
${dayCalendar(planStart, from, to)}${fixedDaysNote(from, to)}

## Athlete, assessment, training load and goal
${brief}
${extra ? `\n${extra}\n` : ''}
## Constraints
- Exactly 7 workouts per week, dayOffset 0 (Monday) to 6 (Sunday); rest days use sport "Rest" and workoutType "rest".
- Each week's running (the sum of targetDistanceKm of runs) matches the outline's targetVolumeKm within 10%, and the long run matches longRunKm and falls on ${longRunDay} unless fixed days or the athlete's preferences say otherwise.
- Use the outline's run days and key sessions. Quality sessions (tempo, threshold, intervals, race pace) at most 2 a week, never on consecutive days and never the day after the long run. Recovery weeks have none (strides are fine). At least one rest or recovery day a week.
- Every run has steps whose durations and distances add up to its targetDurationMin and targetDistanceKm; warm-ups and cool-downs are part of the steps. Other sports have no steps.
- Other sports use their own sport value ("NordicSki" for cross-country skiing, "Ride", "Swim", "Hike", "Workout" for strength or anything else) and workoutType "cross" unless they are hard.
- Every session except rest has an ifTired option: shorter, easier or rest.
- ${DATE_RULES}

${SESSION_TYPES}
${raceInWeeks(from, to) ? `\n${RACE_GUIDANCE}` : ''}`;

    const parse = (result: BlockResult) =>
      (result.weeks ?? [])
        .filter(w => w.weekNumber >= from && w.weekNumber <= to && Array.isArray(w.workouts) && w.workouts.length)
        .map(w => toDraftWeek(w.weekNumber, w.workouts));

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const result = await generateJson<BlockResult>(prompt, BLOCK_FORMAT, `plan weeks ${from}-${to}`);
        let weeks = parse(result);
        if (weeks.length === 0) throw new Error('No weeks in the response');
        let repaired = false;
        const issues = findIssues(weeks, outline, rules, raceDayIndex);
        if (issues.length > 0) {
          try {
            const second = parse(
              await generateJson<BlockResult>(
                `${prompt}

## Fix your previous answer
Your previous answer for these weeks was:
${JSON.stringify(result)}
It breaks these rules:
${issues.map(i => `- Week ${i.weekNumber} ${i.message}.`).join('\n')}
Write the weeks again with these problems fixed and everything else kept as it was.`,
                BLOCK_FORMAT,
                `plan weeks ${from}-${to} (repair)`
              )
            );
            if (second.length === weeks.length && findIssues(second, outline, rules, raceDayIndex).length < issues.length) {
              weeks = second;
              repaired = true;
            }
          } catch (err: any) {
            if (err instanceof LimitError) throw err;
            console.warn(`Repairing plan weeks ${from}-${to} failed:`, err?.message);
          }
        }
        return { weeks, repaired };
      } catch (err: any) {
        if (err instanceof LimitError) throw err;
        console.warn(`Plan weeks ${from}-${to} attempt ${attempt} failed:`, err?.message);
      }
    }
    return null;
  };

  // Fixes in code what the model still got wrong, and reports what is left
  const finalChecks = (draftWeeks: DraftWeek[], outline: OutlineWeek[]): PlanCheck[] => {
    const checks = fixInCode(draftWeeks, outline, rules, raceDayIndex, athlete);
    for (const issue of findIssues(draftWeeks, outline, rules, raceDayIndex)) {
      checks.push({ rule: 'Plan check', status: 'warning', detail: `Week ${issue.weekNumber} ${issue.message}.` });
    }
    return checks;
  };

  const toTrainingWeek = (draft: DraftWeek, info: Pick<OutlineWeek, 'phase' | 'focus'>): TrainingWeek => {
    const index = draft.weekNumber - 1;
    const weekStart = addDays(planStart, index * 7);
    const workouts: PlannedWorkout[] = [...draft.workouts]
      .sort((a, b) => a.dayOffset - b.dayOffset)
      .map(w => {
        const isRestDay = w.workoutType === 'rest' || w.sport === 'Rest';
        return {
          id: `wkt-${index + 1}-${w.dayOffset + 1}`,
          date: toLocalYMD(addDays(weekStart, w.dayOffset)),
          title: w.title || (isRestDay ? 'Rest' : 'Run'),
          sport: (isRestDay ? 'Rest' : w.sport) as SportType,
          workoutType: (isRestDay ? 'rest' : w.workoutType) as WorkoutIntensity,
          targetDistanceKm: isRestDay ? 0 : w.targetDistanceKm,
          targetDurationMin: isRestDay ? 0 : w.targetDurationMin,
          targetPace: isRestDay ? '-' : w.targetPace || '',
          targetHrZone: isRestDay ? 'Rest' : w.targetHrZone || '',
          description: w.description || '',
          warmup: w.warmup || undefined,
          cooldown: w.cooldown || undefined,
          coachNotes: w.coachNotes || undefined,
          steps: isRestDay ? undefined : w.steps,
          ifTired: isRestDay ? undefined : w.ifTired,
          status: 'planned',
        };
      });
    const runKmTotal = workouts.filter(w => w.sport === 'Run').reduce((sum, w) => sum + w.targetDistanceKm, 0);
    return {
      weekNumber: index + 1,
      startDate: toLocalYMD(weekStart),
      endDate: toLocalYMD(addDays(weekStart, 6)),
      phase: (['Base', 'Build', 'Peak', 'Taper', 'Race Week', 'Recovery'].includes(info.phase) ? info.phase : 'Build') as TrainingWeek['phase'],
      focus: info.focus,
      targetVolumeKm: round1(runKmTotal),
      workouts,
    };
  };

  // Fitness ramp and race-day form the plan produces
  const loadChecks = (plan: TrainingPlan): PlanCheck[] => {
    const checks: PlanCheck[] = [];
    const projection = projectPlanLoad(db, plan);
    if (projection.length > 7) {
      let steepest = 0;
      for (let i = 7; i < projection.length; i++) steepest = Math.max(steepest, projection[i].ctl - projection[i - 7].ctl);
      const ramp = `Fitness rises by at most ${rules.maxFitnessRampPerWeek} a week`;
      checks.push(
        steepest > rules.maxFitnessRampPerWeek + 0.5
          ? { rule: ramp, status: 'warning', detail: `The steepest week adds ${round1(steepest)}. Take it easier if you feel run down.` }
          : { rule: ramp, status: 'ok', detail: `Steepest week +${round1(steepest)}.` }
      );
    }
    const raceDay = raceYMD ? projection.find(p => p.date === raceYMD) : undefined;
    if (raceDay) {
      const [low, high] = rules.raceDayForm;
      const rule = `Race-day form between +${low} and +${high}`;
      const value = Math.round(raceDay.tsb);
      checks.push(
        raceDay.tsb >= low - 2 && raceDay.tsb <= high + 2
          ? { rule, status: 'ok', detail: `Projected ${value >= 0 ? '+' : ''}${value}.` }
          : { rule, status: 'warning', detail: `Projected ${value >= 0 ? '+' : ''}${value}: ${raceDay.tsb < low ? 'the taper may leave you tired' : 'the taper may cost some fitness'}.` }
      );
    }
    return checks;
  };

  return { athlete, assessment, rules, brief, raceDayIndex, toDraftWeek, writeWeeks, finalChecks, toTrainingWeek, loadChecks };
}

export async function generateTrainingPlan(
  db: DatabaseSchema,
  goal: Goal,
  options: { customWeeks?: number; preferences?: PlanPreferences },
  onProgress: (progress: BuildProgress) => void
): Promise<{ plan: TrainingPlan; usedFallback: boolean }> {
  const { planStart, totalWeeks, race } = planWindow(goal, options.customWeeks);
  const preferences = options.preferences ?? {};
  const planner = createPlanner(db, goal, preferences, planStart, totalWeeks, race);
  const { assessment, rules } = planner;
  const blockCount = Math.ceil(totalWeeks / WEEKS_PER_BLOCK);
  const total = blockCount + 2;
  let done = 0;
  let usedFallback = false;

  onProgress({ done, total, step: 'Outlining your plan' });

  // ---- Outline: the map of the season, then capped by the rules ----
  let title = `${totalWeeks} weeks to ${goal.title}`;
  let proposed: OutlineWeek[] = [];
  try {
    const result = await generateJson<{ title: string; weeks: OutlineWeek[] }>(
      `## Task
Outline a ${totalWeeks}-week plan: the map of the season (phases, weekly volume, long run, key sessions), not daily workouts.

## Calendar
${weekCalendar(planStart, totalWeeks)}
${raceNote(goal, race)}

## Guardrails
${guardrails(rules, assessment.fitness)}

## Athlete, assessment, training load and goal
${planner.brief}

## Constraints
- Phases: Base for about 40-50% of the weeks before the taper, Build 30-40%, Peak 10-15%, then Taper and Race Week. Short plans may start in Build.
- targetVolumeKm is running only and does not count the race itself.
- Continue from the athlete's current training rather than jumping to a new level; weeks with fixed days of other sports have less running.
- ${DATE_RULES}

Return one entry per week (weekNumber 1-${totalWeeks}).`,
      OUTLINE_FORMAT,
      'plan outline'
    );
    title = result.title || title;
    proposed = (result.weeks ?? []).map(w => ({
      ...w,
      targetVolumeKm: Math.max(0, Number(w.targetVolumeKm) || 0),
      longRunKm: Math.max(0, Number(w.longRunKm) || 0),
      runDays: Number(w.runDays) || 4,
    }));
  } catch (err: any) {
    if (err instanceof LimitError) throw err;
    console.warn('Plan outline failed, using template weeks:', err?.message);
  }
  done++;

  // Missing outline weeks get a simple progression; the rules below shape it like the rest
  const outlineFor = (index: number): OutlineWeek => {
    const found = proposed.find(w => w.weekNumber === index + 1);
    if (found) return found;
    usedFallback = true;
    const volume = Math.round(rules.firstWeekMaxKm * Math.pow(1 + rules.maxWeeklyIncrease, index));
    return { weekNumber: index + 1, phase: index < 3 ? 'Base' : 'Build', focus: '', targetVolumeKm: volume, longRunKm: Math.round(volume * 0.4), runDays: 4, keySessions: '' };
  };
  const enforced = enforceOutline(Array.from({ length: totalWeeks }, (_, i) => outlineFor(i)), rules, Boolean(race));
  const outline = enforced.outline;

  // ---- Weeks in detail, a few blocks at a time ----
  const detailed = new Map<number, DraftWeek>();
  const blocks = Array.from({ length: blockCount }, (_, b) => ({ from: b * WEEKS_PER_BLOCK + 1, to: Math.min(totalWeeks, (b + 1) * WEEKS_PER_BLOCK) }));
  let repairedBlocks = 0;
  let next = 0;
  let weeksWritten = 0;
  onProgress({ done, total, step: `Writing your weeks (0 of ${totalWeeks})` });
  const workers = Array.from({ length: Math.min(PARALLEL_BLOCKS, blocks.length) }, async () => {
    while (next < blocks.length) {
      const block = blocks[next++];
      const written = await planner.writeWeeks(block.from, block.to, outline);
      if (written) {
        for (const week of written.weeks) detailed.set(week.weekNumber, week);
        if (written.repaired) repairedBlocks++;
      }
      done++;
      weeksWritten += block.to - block.from + 1;
      onProgress({ done, total, step: `Writing your weeks (${weeksWritten} of ${totalWeeks})` });
    }
  });
  await Promise.all(workers);

  // A plan made only of template weeks ignores everything the athlete asked for; fail instead
  if (detailed.size === 0) throw new Error('The AI did not respond, so no plan was built.');

  onProgress({ done, total, step: 'Checking the plan' });
  const draftWeeks: DraftWeek[] = outline.map((info, index) => {
    const week = detailed.get(index + 1);
    if (week) return week;
    usedFallback = true;
    return planner.toDraftWeek(index + 1, templateWeek(db, info));
  });

  const checks: PlanCheck[] = [...enforced.checks, ...planner.finalChecks(draftWeeks, outline)];
  if (repairedBlocks > 0) {
    checks.push({ rule: 'Weeks rewritten by the coach to follow the rules', status: 'fixed', detail: `${repairedBlocks} of ${blockCount} blocks.` });
  }

  const plan: TrainingPlan = {
    id: `plan-${Date.now()}`,
    goalId: goal.id,
    goalTitle: goal.title,
    title,
    startDate: toLocalYMD(planStart),
    endDate: toLocalYMD(addDays(planStart, totalWeeks * 7 - 1)),
    createdAt: new Date().toISOString(),
    weeks: draftWeeks.map((draft, i) => planner.toTrainingWeek(draft, outline[i])),
    ...(preferences.note || preferences.fixedPeriods?.length ? { preferences } : {}),
    assessment,
  };
  plan.checks = [...checks, ...planner.loadChecks(plan)];
  return { plan, usedFallback };
}

// ---------- Adjusting upcoming weeks ----------

const ADJUST_FORMAT = `{
  "weeks": [
    { "weekNumber": 5, "phase": "Build" | "Recovery" | "Peak" | "Taper" | "Race Week" | "Base", "focus": "one sentence, max 15 words", "targetVolumeKm": 40, "longRunKm": 16, "runDays": 4, "keySessions": "max 12 words" }
  ],
  "summary": "what changes and why, max 30 words"
}`;

// The weeks of a plan as an outline, recovered from its workouts
function outlineOf(plan: TrainingPlan): OutlineWeek[] {
  return plan.weeks.map(w => {
    const runs = w.workouts.filter(x => x.sport === 'Run' && x.workoutType !== 'race_pace');
    return {
      weekNumber: w.weekNumber,
      phase: w.phase,
      focus: w.focus,
      targetVolumeKm: round1(runs.reduce((sum, x) => sum + x.targetDistanceKm, 0)),
      longRunKm: Math.max(0, ...runs.map(x => x.targetDistanceKm)),
      runDays: w.workouts.filter(x => x.sport === 'Run').length,
      keySessions: w.workouts.filter(x => ['tempo', 'threshold', 'intervals'].includes(x.workoutType)).map(x => x.title).join('; '),
    };
  });
}

// Rewrites the plan's next weeks from how training actually went: refine, don't restart. Volumes can go
// down, never above the original plan, and everything passes the same rules as a new plan.
export async function adjustUpcomingWeeks(
  db: DatabaseSchema,
  goal: Goal,
  plan: TrainingPlan,
  options: { fromWeek: number; toWeek: number; reason: string; review?: string },
  onProgress: (progress: BuildProgress) => void
): Promise<{ plan: TrainingPlan; summary: string }> {
  const planStart = new Date(`${plan.startDate}T12:00:00`);
  const totalWeeks = plan.weeks.length;
  const raceDate = new Date(`${goal.targetDate}T12:00:00`);
  const raceIndex = Math.round((raceDate.getTime() - planStart.getTime()) / DAY_MS);
  const race: RaceSlot = raceIndex >= 0 && raceIndex < totalWeeks * 7 ? { weekIndex: Math.floor(raceIndex / 7), dayOffset: raceIndex % 7 } : null;
  const planner = createPlanner(db, goal, plan.preferences ?? {}, planStart, totalWeeks, race);
  const { fromWeek, toWeek } = options;
  const original = outlineOf(plan);

  // How the last weeks went: planned against done, with the athlete's own check-ins
  const recentWeeks = plan.weeks.slice(Math.max(0, fromWeek - 4), fromWeek - 1).map(w => ({
    week: w.weekNumber,
    phase: w.phase,
    planned: w.workouts.filter(x => x.workoutType !== 'rest').map(x => {
      const done = x.matchedActivityId ? db.activities.find(a => a.id === x.matchedActivityId) : undefined;
      const analysis = done ? analyzeRun(done, x, db.athlete) : null;
      return `${x.date} ${x.title} ${x.targetDistanceKm} km: ${x.status}${analysis ? ` (${analysis.headline})` : ''}`;
    }),
  }));
  const since = plan.weeks[Math.max(0, fromWeek - 4)]?.startDate ?? plan.startDate;
  const checkIns = db.activities
    .filter(a => a.feedback && a.start_date_local.slice(0, 10) >= since)
    .map(a => ({ date: a.start_date_local.slice(0, 10), activity: a.name, effort: a.feedback?.effort, feeling: a.feedback?.feeling, note: a.feedback?.note }));
  const context = `## How training went (refine the plan, don't restart it)
${JSON.stringify({ recentWeeks, checkIns, reason: options.reason, weeklyReview: options.review })}
We have an existing plan. Do NOT start from scratch: keep its phase structure and adjust only what this information calls for. Use the recent training to continue the current flow.`;

  const total = 3;
  onProgress({ done: 0, total, step: 'Looking at how training went' });

  // New numbers for the weeks, capped at the original plan
  let adjusted = original.slice(fromWeek - 1, toWeek);
  let summary = options.reason;
  try {
    const result = await generateJson<{ weeks: OutlineWeek[]; summary?: string }>(
      `## Task
Adjust weeks ${fromWeek}-${toWeek} of this outline to how training went. Lower volume or intensity when the athlete missed sessions, reports fatigue or is overreaching; keep it when training went well. Never plan more than the original.

## Current outline
${JSON.stringify(original)}

${context}

## Athlete, assessment, training load and goal
${planner.brief}`,
      ADJUST_FORMAT,
      'plan adjustment outline'
    );
    adjusted = adjusted.map(week => {
      const proposal = result.weeks?.find(w => Number(w.weekNumber) === week.weekNumber);
      if (!proposal) return week;
      const volume = Number(proposal.targetVolumeKm) || week.targetVolumeKm;
      const long = Number(proposal.longRunKm) || week.longRunKm;
      return {
        ...week,
        phase: proposal.phase || week.phase,
        focus: proposal.focus || week.focus,
        keySessions: proposal.keySessions || week.keySessions,
        runDays: Number(proposal.runDays) || week.runDays,
        // Never above the original plan, never below half of it
        targetVolumeKm: Math.round(Math.min(week.targetVolumeKm, Math.max(week.targetVolumeKm * 0.5, volume))),
        longRunKm: Math.round(Math.min(week.longRunKm, Math.max(week.longRunKm * 0.5, long))),
      };
    });
    summary = result.summary || summary;
  } catch (err: any) {
    if (err instanceof LimitError) throw err;
    console.warn('Adjusting the outline failed, keeping it:', err?.message);
  }
  const outline = original.map(w => adjusted.find(a => a.weekNumber === w.weekNumber) ?? w);
  onProgress({ done: 1, total, step: `Rewriting weeks ${fromWeek}-${toWeek}` });

  const written = await planner.writeWeeks(fromWeek, toWeek, outline, context);
  if (!written) throw new Error('The AI did not respond, so the weeks were not changed.');
  onProgress({ done: 2, total, step: 'Checking the new weeks' });
  const checks = planner.finalChecks(written.weeks, outline);

  const weeks = plan.weeks.map(w => {
    const draft = written.weeks.find(d => d.weekNumber === w.weekNumber);
    return draft ? planner.toTrainingWeek(draft, outline[w.weekNumber - 1]) : w;
  });
  const updated: TrainingPlan = { ...plan, weeks };
  const adjustment: PlanCheck = {
    rule: `Weeks ${fromWeek}-${toWeek} adjusted on ${toLocalYMD(new Date())}`,
    status: 'fixed',
    detail: summary,
  };
  // Earlier load checks are replaced by the new projection; warnings for the rewritten weeks are added
  const kept = (plan.checks ?? []).filter(c => !/^Fitness rises|^Race-day form/.test(c.rule));
  updated.checks = [...kept, adjustment, ...checks.filter(c => c.status !== 'ok'), ...planner.loadChecks(updated)];
  return { plan: updated, summary };
}
