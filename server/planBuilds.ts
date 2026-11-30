// Background plan builds. Generation takes up to a minute, so it runs outside the request that
// started it; progress is stored on the user (db.planBuild) and the app polls /api/status.
import { DatabaseSchema, PlanBuildStatus, PlanPreferences, PlanSettings, TrainingPlan } from './types.js';
import { adjustUpcomingWeeks, generateTrainingPlan, planWindow, validateFixedPeriods } from './planGenerator.js';
import { buildEnginePlan, engineSupports, replanWeeks } from './planEngine.js';
import { numberedWeeks, weekByNumber } from './planWeeks.js';
import { loadSummary } from './load.js';
import { saveUserDatabase } from './db.js';
import { runMatchingAndSwapEngine } from './engine.js';
import { LimitError, refundAllowance, useAllowance } from './usage.js';

// Build running in this server process, per user. A cancelled build may still be finishing in the
// background, but only the build in db.planBuild counts as running.
const runningBuilds = new Map<string, string>();

export function applyPlan(db: DatabaseSchema, plan: TrainingPlan) {
  db.trainingPlan = plan;
  // Workout IDs repeat across plans, so matches and swaps from the old plan must not carry over
  db.swapRecommendations = [];
  for (const act of db.activities) {
    act.matchedWorkoutId = undefined;
    act.matchLocked = undefined;
  }
  runMatchingAndSwapEngine(db);
}

// A build stored as running that this process isn't running was cut off by a restart
export function reconcilePlanBuild(userId: string, db: DatabaseSchema): void {
  if (db.planBuild?.status === 'running' && runningBuilds.get(userId) !== db.planBuild.id) {
    db.planBuild = {
      ...db.planBuild,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      error: 'The plan build was interrupted. Please start it again.',
    };
    saveUserDatabase(userId, db);
  }
}

// Settings for the plan engine from the app or the coach; anything invalid is left to the defaults
export function validatePlanSettings(input: unknown): Partial<PlanSettings> {
  if (!input || typeof input !== 'object') return {};
  const raw = input as Record<string, unknown>;
  const settings: Partial<PlanSettings> = {};
  const int = (v: unknown, low: number, high: number) => (Number.isInteger(Number(v)) && Number(v) >= low && Number(v) <= high ? Number(v) : undefined);
  const runDays = int(raw.runDays, 3, 7);
  const longRunDay = int(raw.longRunDay, 0, 6);
  const peak = Number(raw.peakWeeklyKm);
  if (runDays !== undefined) settings.runDays = runDays;
  if (longRunDay !== undefined) settings.longRunDay = longRunDay;
  if (Array.isArray(raw.noRunDays)) settings.noRunDays = [...new Set(raw.noRunDays.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))];
  if (Number.isFinite(peak) && peak >= 10 && peak <= 250) settings.peakWeeklyKm = Math.round(peak);
  return settings;
}

export function startPlanBuild(
  userId: string,
  db: DatabaseSchema,
  goalId: string,
  // Leaving focusNote, fixedPeriods or settings out keeps those of the current plan for the same goal
  options: { customWeeks?: number; focusNote?: string; fixedPeriods?: unknown; settings?: unknown } = {}
): PlanBuildStatus {
  if (db.planBuild?.status === 'running' && runningBuilds.get(userId) === db.planBuild.id) {
    throw new Error('A plan is already being built. It appears on the Plan tab when it is ready.');
  }
  const goal = db.goals.find(g => g.id === goalId);
  if (!goal) throw new Error(`No goal with id ${goalId}.`);
  const previous = db.trainingPlan?.goalId === goal.id ? db.trainingPlan.preferences : undefined;
  const note = options.focusNote !== undefined ? String(options.focusNote).trim().slice(0, 1000) : previous?.note;
  const fixedPeriods = options.fixedPeriods !== undefined ? validateFixedPeriods(options.fixedPeriods) : previous?.fixedPeriods;
  const settings = options.settings !== undefined ? validatePlanSettings(options.settings) : previous?.settings;
  const preferences: PlanPreferences = {
    ...(note ? { note } : {}),
    ...(fixedPeriods?.length ? { fixedPeriods } : {}),
    ...(settings && Object.keys(settings).length ? { settings } : {}),
  };

  // Road races up to the marathon: built in code, right away and without using the AI
  if (engineSupports(goal)) {
    const plan = buildEnginePlan(db, goal, preferences);
    applyPlan(db, plan);
    const now = new Date().toISOString();
    db.planBuild = {
      id: `build-${Date.now()}`,
      status: 'done',
      goalId: goal.id,
      goalTitle: goal.title,
      weeks: plan.weeks.length,
      startedAt: now,
      finishedAt: now,
      step: 'Done',
      done: 1,
      total: 1,
      preferences: plan.preferences,
    };
    saveUserDatabase(userId, db);
    return db.planBuild;
  }

  useAllowance(db, userId, 'planBuild');

  const build: PlanBuildStatus = {
    id: `build-${Date.now()}`,
    status: 'running',
    goalId: goal.id,
    goalTitle: goal.title,
    weeks: planWindow(goal, options.customWeeks).totalWeeks,
    startedAt: new Date().toISOString(),
    step: 'Starting',
    done: 0,
    total: 1,
    preferences,
  };
  db.planBuild = build;
  runningBuilds.set(userId, build.id);
  saveUserDatabase(userId, db);

  // Another build or an undo replaces db.planBuild; a superseded build must not apply its plan
  const isCurrent = () => db.planBuild?.id === build.id && db.planBuild.status === 'running';

  void (async () => {
    try {
      const { plan, usedFallback } = await generateTrainingPlan(db, goal, { customWeeks: options.customWeeks, preferences }, progress => {
        if (!isCurrent()) return;
        db.planBuild = { ...db.planBuild!, ...progress };
        saveUserDatabase(userId, db);
      });
      if (!isCurrent()) return;
      applyPlan(db, plan);
      db.planBuild = { ...db.planBuild!, status: 'done', finishedAt: new Date().toISOString(), step: 'Done', usedFallback };
    } catch (err: any) {
      console.error(`Plan build failed for user ${userId}:`, err);
      refundAllowance(db, 'planBuild');
      if (isCurrent()) {
        db.planBuild = {
          ...db.planBuild!,
          status: 'failed',
          finishedAt: new Date().toISOString(),
          error: err instanceof LimitError ? err.message : `${err?.message?.startsWith('The AI did not respond') ? err.message : 'Building the plan failed.'} Please try again.`,
        };
      }
    } finally {
      if (runningBuilds.get(userId) === build.id) runningBuilds.delete(userId);
      saveUserDatabase(userId, db);
    }
  })();

  return build;
}

export function cancelPlanBuild(db: DatabaseSchema): void {
  if (db.planBuild?.status === 'running') {
    db.planBuild = { ...db.planBuild, status: 'failed', finishedAt: new Date().toISOString(), error: 'Cancelled.' };
  }
}

const toYMD = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Rewrites the plan's next weeks (starting next Monday) in the background, like a plan build
// How much to hold back when adjusting an engine plan: less running after a run of missed sessions, tired
// check-ins or a deep training-load hole; the coach can pass its own factor
function adjustmentFactor(db: DatabaseSchema, plan: TrainingPlan, today: string): number {
  const recent = plan.weeks.filter(w => w.endDate < today).slice(-2).flatMap(w => w.workouts).filter(w => w.sport === 'Run' && w.workoutType !== 'rest');
  const planned = recent.reduce((sum, w) => sum + w.targetDistanceKm, 0);
  const done = recent.filter(w => w.status === 'completed').reduce((sum, w) => sum + w.targetDistanceKm, 0);
  const twoWeeksAgo = toYMD(new Date(Date.now() - 14 * 86400000));
  const tired = db.activities.filter(a => {
    const f = a.feedback;
    return f && a.start_date_local.slice(0, 10) >= twoWeeksAgo && (f.feeling === 'tired' || f.feeling === 'exhausted' || (f.effort ?? 0) >= 9);
  }).length;
  const form = loadSummary(db).form;
  let factor = 1;
  if (planned > 0 && done / planned < 0.7) factor = 0.85;
  if (tired >= 2 || form < -30) factor = Math.min(factor, 0.8);
  return factor;
}

export function startPlanAdjustment(
  userId: string,
  db: DatabaseSchema,
  options: { weeks?: number; reason: string; review?: string; volumeFactor?: number }
): PlanBuildStatus {
  if (db.planBuild?.status === 'running' && runningBuilds.get(userId) === db.planBuild.id) {
    throw new Error('The plan is already being changed. Please wait until that is done.');
  }
  const plan = db.trainingPlan;
  if (!plan) throw new Error('There is no plan to adjust yet.');
  const goal = db.goals.find(g => g.id === plan.goalId);
  if (!goal) throw new Error("The plan's goal no longer exists, so build a new plan instead.");
  const today = toYMD(new Date());
  // By week number: a lead-in week before week 1 (see planWeeks.ts) shifts the positions
  const upcoming = numberedWeeks(plan).find(w => w.startDate > today);
  if (!upcoming) throw new Error('There are no upcoming weeks left in the plan to adjust.');
  const count = Math.min(Math.max(Math.round(options.weeks ?? 3), 1), 4);
  const fromWeek = upcoming.weekNumber;
  const toWeek = Math.min(numberedWeeks(plan).at(-1)!.weekNumber, fromWeek + count - 1);

  // Engine plans: the weeks are planned again in code, a little lighter when training fell behind
  if (plan.blueprint) {
    const factor = Number.isFinite(options.volumeFactor) ? Math.min(1.1, Math.max(0.5, Number(options.volumeFactor))) : adjustmentFactor(db, plan, today);
    const weeks = Array.from({ length: toWeek - fromWeek + 1 }, (_, i) => fromWeek + i);
    replanWeeks(db, plan, goal, weeks, { volumeFactor: factor });
    const firstChanged = weekByNumber(plan, fromWeek)!.startDate;
    db.swapRecommendations = db.swapRecommendations.filter(s => s.status !== 'pending' || s.proposedSwapDate < firstChanged);
    runMatchingAndSwapEngine(db);
    const now = new Date().toISOString();
    const label = fromWeek === toWeek ? `Adjusted week ${fromWeek}` : `Adjusted weeks ${fromWeek}-${toWeek}`;
    plan.checks = [
      ...(plan.checks ?? []),
      { rule: `${label} on ${today}`, status: 'fixed', detail: factor < 1 ? `${Math.round((1 - factor) * 100)}% less running: ${options.reason}` : options.reason },
    ];
    db.planBuild = { id: `build-${Date.now()}`, status: 'done', goalId: goal.id, goalTitle: goal.title, weeks: weeks.length, startedAt: now, finishedAt: now, step: 'Done', done: 1, total: 1, label };
    saveUserDatabase(userId, db);
    return db.planBuild;
  }

  useAllowance(db, userId, 'planBuild');

  const label = fromWeek === toWeek ? `Adjusting week ${fromWeek}` : `Adjusting weeks ${fromWeek}-${toWeek}`;
  const build: PlanBuildStatus = {
    id: `build-${Date.now()}`,
    status: 'running',
    goalId: goal.id,
    goalTitle: goal.title,
    weeks: toWeek - fromWeek + 1,
    startedAt: new Date().toISOString(),
    step: 'Starting',
    done: 0,
    total: 1,
    label,
  };
  db.planBuild = build;
  runningBuilds.set(userId, build.id);
  saveUserDatabase(userId, db);
  const isCurrent = () => db.planBuild?.id === build.id && db.planBuild.status === 'running';

  void (async () => {
    try {
      const { plan: updated } = await adjustUpcomingWeeks(db, goal, plan, { fromWeek, toWeek, reason: options.reason, review: options.review }, progress => {
        if (!isCurrent()) return;
        db.planBuild = { ...db.planBuild!, ...progress };
        saveUserDatabase(userId, db);
      });
      // A plan rebuilt or changed in the meantime wins
      if (!isCurrent() || db.trainingPlan?.id !== plan.id) return;
      db.trainingPlan = updated;
      // Pending swap suggestions may point at workouts that changed
      const firstChanged = weekByNumber(updated, fromWeek)!.startDate;
      db.swapRecommendations = db.swapRecommendations.filter(s => s.status !== 'pending' || s.proposedSwapDate < firstChanged);
      runMatchingAndSwapEngine(db);
      db.planBuild = { ...db.planBuild!, status: 'done', finishedAt: new Date().toISOString(), step: 'Done' };
    } catch (err: any) {
      console.error(`Plan adjustment failed for user ${userId}:`, err);
      refundAllowance(db, 'planBuild');
      if (isCurrent()) {
        db.planBuild = {
          ...db.planBuild!,
          status: 'failed',
          finishedAt: new Date().toISOString(),
          error: err instanceof LimitError ? err.message : 'Adjusting the plan failed. Please try again.',
        };
      }
    } finally {
      if (runningBuilds.get(userId) === build.id) runningBuilds.delete(userId);
      saveUserDatabase(userId, db);
    }
  })();

  return build;
}
