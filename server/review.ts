// Weekly review: what was planned against what was done, the training load and the athlete's check-ins,
// summarized by Gemini once per week. The layout (signals, evidence, implications, uncertainty) follows
// garmin-ai-coach's expert outputs (MIT, (c) 2024 Zett).
import { DatabaseSchema, StravaActivity, WeeklyReview } from './types.js';
import { generate } from './gemini.js';
import { loadHistory } from './load.js';
import { useAllowance } from './usage.js';
import { analyzeRun, isRun } from './runAnalysis.js';
import { fetchMissingDetails } from './strava.js';
import { formatRaceTime, predictRaces } from './prediction.js';

const MAX_STORED = 12;
const RUNS = new Set(['Run', 'TrailRun', 'VirtualRun']);
const DAY_MS = 86400000;

const toYMD = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const round1 = (n: number) => Math.round(n * 10) / 10;

// Monday of last week: the most recent complete week
export function lastWeekStart(today = new Date()): string {
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7) - 7, 12);
  return toYMD(monday);
}

function activitySummary(a: StravaActivity) {
  return {
    date: a.start_date_local.slice(0, 10),
    name: a.name,
    sport: a.sport_type || a.type,
    km: round1(a.distance / 1000),
    minutes: Math.round(a.moving_time / 60),
    avgHr: a.average_heartrate ? Math.round(a.average_heartrate) : undefined,
    checkIn: a.feedback ? { effort: a.feedback.effort, feeling: a.feedback.feeling, note: a.feedback.note } : undefined,
  };
}

// The facts of one week, computed in code so the model only interprets them
export function weekFacts(db: DatabaseSchema, weekStart: string, today = new Date()) {
  const start = new Date(`${weekStart}T12:00:00`);
  const end = toYMD(new Date(start.getTime() + 6 * DAY_MS));
  const nextStart = toYMD(new Date(start.getTime() + 7 * DAY_MS));
  const inWeek = (ymd: string) => ymd >= weekStart && ymd <= end;
  const activities = db.activities.filter(a => inWeek(a.start_date_local.slice(0, 10)));
  const planWeek = db.trainingPlan?.weeks.find(w => w.startDate === weekStart);
  const nextWeek = db.trainingPlan?.weeks.find(w => w.startDate === nextStart);
  const planned = planWeek?.workouts.filter(w => w.workoutType !== 'rest') ?? [];
  const byId = new Map(db.activities.map(a => [a.id, a]));

  const history = loadHistory(db, 21, today);
  const atStart = history.find(p => p.date === toYMD(new Date(start.getTime() - DAY_MS)));
  const atEnd = history.find(p => p.date === end);

  const stats = {
    plannedSessions: planned.length,
    doneSessions: planned.filter(w => w.status === 'completed').length,
    plannedRunKm: round1(planned.filter(w => w.sport === 'Run').reduce((sum, w) => sum + w.targetDistanceKm, 0)),
    actualRunKm: round1(activities.filter(a => RUNS.has(a.sport_type || a.type)).reduce((sum, a) => sum + a.distance / 1000, 0)),
    fitnessChange: round1((atEnd?.ctl ?? 0) - (atStart?.ctl ?? 0)),
    form: round1((atEnd?.ctl ?? 0) - (atEnd?.atl ?? 0)),
  };

  // Race prediction at the end of the week and four weeks earlier
  const prediction = predictRaces(db, new Date(`${end}T20:00:00`));
  const planGoal = prediction.goals.find(g => g.goalId === db.trainingPlan?.goalId) ?? prediction.goals[0];

  return {
    week: `${weekStart} to ${end}`,
    racePrediction: prediction.current
      ? {
          vdot: prediction.current.vdot,
          vdotFourWeeksEarlier: prediction.trend[prediction.trend.length - 5]?.vdot,
          goal: planGoal && { title: planGoal.title, predicted: formatRaceTime(planGoal.predictedSeconds), target: planGoal.targetSeconds ? formatRaceTime(planGoal.targetSeconds) : undefined, status: planGoal.status },
        }
      : undefined,
    phase: planWeek?.phase,
    stats,
    load: { fitnessAtEnd: atEnd?.ctl, fatigueAtEnd: atEnd?.atl, weekLoad: history.filter(p => inWeek(p.date)).reduce((sum, p) => sum + p.load, 0) },
    planned: planned.map(w => {
      const done = w.matchedActivityId ? byId.get(w.matchedActivityId) : undefined;
      return {
        date: w.date,
        session: w.title,
        type: w.workoutType,
        targetKm: w.targetDistanceKm,
        targetPace: w.targetPace,
        status: w.status,
        done: done ? activitySummary(done) : undefined,
        compliance: w.compliance?.summary,
        // From the recording: reps against target pace, easy-zone discipline, drift
        execution: (() => {
          const analysis = done ? analyzeRun(done, w, db.athlete) : null;
          return analysis ? { verdict: analysis.verdict, headline: analysis.headline, findings: analysis.findings } : undefined;
        })(),
      };
    }),
    otherActivities: activities.filter(a => !planned.some(w => w.matchedActivityId === a.id)).map(activitySummary),
    nextWeek: nextWeek && {
      phase: nextWeek.phase,
      runKm: nextWeek.targetVolumeKm,
      sessions: nextWeek.workouts.filter(w => w.workoutType !== 'rest').map(w => `${w.title} ${w.targetDistanceKm} km`),
    },
  };
}

const FORMAT = `{
  "headline": "the week in max 8 words",
  "summary": "what happened, with the key numbers, max 45 words",
  "wins": ["max 3 items, max 15 words each"],
  "concerns": ["max 3 items, max 15 words each, empty if none"],
  "nextWeek": "what to do with the coming week, max 30 words",
  "suggestAdjustment": true | false,
  "dataGaps": "missing data that limits this review, max 20 words, or empty"
}`;

const SYSTEM = `You are an endurance coach reviewing one week of an athlete's training.
## Principles
- Evidence first: base every statement on the numbers given (planned vs done, load, heart rate, the athlete's check-ins).
- Fatigue signals: form below -30, several sessions felt "tired" or "exhausted", or effort of 8+ on easy runs mean the athlete should back off.
- Missed sessions are information, not failure: say what they mean for the coming week.
- execution compares each run's recording with its plan (code-made). Reps faster than target or easy runs above the easy ceiling mean the week was harder than planned; mention it with the numbers.
- Suggest adjusting the coming weeks only when the plan no longer fits (several missed sessions, clear fatigue, illness or injury notes). One missed run is not a reason.
## Output
Signals (what changed), evidence (numbers), implications (the coming week), uncertainty (data gaps). Plain language, addressed to the athlete as "you".`;

const inFlight = new Map<string, Promise<WeeklyReview | null>>();

// The review of last week: stored, or written now. Null when there is nothing to review.
export async function latestReview(db: DatabaseSchema, userId: string, today = new Date()): Promise<WeeklyReview | null> {
  const weekStart = lastWeekStart(today);
  const stored = db.weeklyReviews?.find(r => r.weekStart === weekStart);
  if (stored) return stored;
  let facts = weekFacts(db, weekStart, today);
  if (facts.planned.length === 0 && facts.otherActivities.length === 0) return null;

  const running = inFlight.get(userId);
  if (running) return running;
  const job = (async () => {
    useAllowance(db, userId, 'chat');
    // Recordings of the week's runs, so the review can say how the sessions went, not only that they happened
    try {
      const end = toYMD(new Date(new Date(`${weekStart}T12:00:00`).getTime() + 6 * DAY_MS));
      const weekRuns = db.activities.filter(a => isRun(a) && a.start_date_local.slice(0, 10) >= weekStart && a.start_date_local.slice(0, 10) <= end);
      if (await fetchMissingDetails(db, { activities: weekRuns, max: 8 })) facts = weekFacts(db, weekStart, today);
    } catch (err: any) {
      console.warn('Fetching run recordings for the review failed:', err?.message);
    }
    const response = await generate(
      `## Task\nReview the week ${facts.week}.\n\n## Facts\n${JSON.stringify(facts)}\n\n## Output\nReturn only JSON in exactly this format, and respect the word limits:\n${FORMAT}`,
      { systemInstruction: SYSTEM, responseMimeType: 'application/json', maxOutputTokens: 2000, thinkingConfig: { thinkingBudget: 512 } },
      'weekly review'
    );
    const raw = JSON.parse(response.text || '{}');
    const list = (value: unknown) => (Array.isArray(value) ? value.filter(v => typeof v === 'string' && v.trim()).slice(0, 3) : []);
    const review: WeeklyReview = {
      weekStart,
      createdAt: new Date().toISOString(),
      headline: String(raw.headline || 'Your week'),
      summary: String(raw.summary || ''),
      wins: list(raw.wins),
      concerns: list(raw.concerns),
      nextWeek: String(raw.nextWeek || ''),
      suggestAdjustment: raw.suggestAdjustment === true && Boolean(db.trainingPlan),
      dataGaps: raw.dataGaps ? String(raw.dataGaps) : undefined,
      stats: facts.stats,
    };
    db.weeklyReviews = [...(db.weeklyReviews ?? []).filter(r => r.weekStart !== weekStart), review]
      .sort((a, b) => a.weekStart.localeCompare(b.weekStart))
      .slice(-MAX_STORED);
    return review;
  })();
  inFlight.set(userId, job);
  try {
    return await job;
  } finally {
    inFlight.delete(userId);
  }
}
