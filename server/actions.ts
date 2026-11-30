// Goal and training-plan operations shared by the REST routes and the AI coach's tools.
// Each function mutates the given user database in place and throws an Error with a
// user-readable message when the request is invalid.
import { randomUUID } from 'crypto';
import { AthleteProfile, DatabaseSchema, FixedPeriod, Goal, PlanSettings, PlannedWorkout, Session, SportType, StepIntensity, StravaActivity, TrainingPlan, TrainingWeek, WorkoutIntensity, WorkoutStep } from './types.js';
import { parsePace, formatPaceSec, stepTargets, stepTotals } from './zones.js';
import { cancelPlanBuild } from './planBuilds.js';
import { fixedWorkout, refreshPlanTargets, validateFixedPeriods } from './planGenerator.js';
import { buildSession, changePlanSettings, replanWeeks } from './planEngine.js';
import { LEAD_IN_WEEK, weekOneStart } from './planWeeks.js';
import { countToward, isSameSport, releaseActivity, workoutSport } from './engine.js';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${field} must be a date in YYYY-MM-DD format.`);
  }
  return value;
}

const shiftDays = (ymd: string, days: number) => new Date(new Date(`${ymd}T12:00:00Z`).getTime() + days * 86400000).toISOString().slice(0, 10);

// Today in the athlete's time zone
function athleteToday(db: DatabaseSchema, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: db.athlete.timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

// ---------- Goals ----------

export type GoalInput = Partial<Omit<Goal, 'id' | 'createdAt'>>;

export function createGoal(db: DatabaseSchema, input: GoalInput): Goal {
  if (!input.title || !input.targetDate) {
    throw new Error('Title and targetDate are required.');
  }

  const goal: Goal = {
    id: `goal-${Date.now()}`,
    title: input.title,
    eventType: input.eventType || 'marathon',
    targetDate: assertDate(input.targetDate, 'targetDate'),
    targetTime: input.targetTime || '03:30:00',
    currentFitnessLevel: input.currentFitnessLevel || 'intermediate',
    // 0: the plan suggests a peak from the athlete's history and goal time
    targetWeeklyVolumeKm: Number(input.targetWeeklyVolumeKm) || 0,
    priority: input.priority || 'A',
    notes: input.notes || '',
    createdAt: new Date().toISOString(),
  };
  db.goals.unshift(goal);
  return goal;
}

export function updateGoal(db: DatabaseSchema, goalId: string, changes: GoalInput): Goal {
  const goal = db.goals.find(g => g.id === goalId);
  if (!goal) throw new Error(`No goal with id ${goalId}.`);

  if (changes.targetDate !== undefined) goal.targetDate = assertDate(changes.targetDate, 'targetDate');
  if (changes.title) goal.title = changes.title;
  if (changes.eventType) goal.eventType = changes.eventType;
  if (changes.targetTime) goal.targetTime = changes.targetTime;
  if (changes.currentFitnessLevel) goal.currentFitnessLevel = changes.currentFitnessLevel;
  if (changes.targetWeeklyVolumeKm !== undefined) goal.targetWeeklyVolumeKm = Number(changes.targetWeeklyVolumeKm);
  if (changes.priority) goal.priority = changes.priority;
  if (changes.notes !== undefined) goal.notes = changes.notes;

  if (db.trainingPlan?.goalId === goal.id) db.trainingPlan.goalTitle = goal.title;
  return goal;
}

export function deleteGoal(db: DatabaseSchema, goalId: string): Goal {
  const goal = db.goals.find(g => g.id === goalId);
  if (!goal) throw new Error(`No goal with id ${goalId}.`);
  db.goals = db.goals.filter(g => g.id !== goalId);
  return goal;
}

// ---------- Training plan ----------

function requirePlan(db: DatabaseSchema): TrainingPlan {
  if (!db.trainingPlan) throw new Error('There is no training plan yet. Build one for a goal first.');
  return db.trainingPlan;
}

function findWorkout(plan: TrainingPlan, workoutId: string): { workout: PlannedWorkout; week: TrainingWeek } {
  for (const week of plan.weeks) {
    const workout = week.workouts.find(w => w.id === workoutId);
    if (workout) return { workout, week };
  }
  throw new Error(`No workout with id ${workoutId} in the current plan.`);
}

// The week a date belongs to. A date in the week before week 1 (from today on) starts the plan early: it
// gets a lead-in week, so a long run can go on the Sunday before the plan starts (see planWeeks.ts).
function weekForDate(db: DatabaseSchema, plan: TrainingPlan, date: string, now = new Date()): TrainingWeek {
  const found = plan.weeks.find(w => w.startDate <= date && w.endDate >= date);
  if (found) return found;
  const first = plan.weeks[0];
  const leadInStart = shiftDays(weekOneStart(plan), -7);
  if (first?.weekNumber === 1 && date >= leadInStart && date < first.startDate) {
    if (!plan.blueprint) throw new Error('This plan was written by the AI, so it cannot start early. Build a new plan to start it this week.');
    if (date < athleteToday(db, now)) throw new Error(`${date} is in the past.`);
    const week: TrainingWeek = {
      weekNumber: LEAD_IN_WEEK,
      startDate: leadInStart,
      endDate: shiftDays(first.startDate, -1),
      phase: 'Base',
      focus: 'An early start before week 1.',
      targetVolumeKm: 0,
      workouts: [],
    };
    plan.weeks.unshift(week);
    return week;
  }
  const earliest = leadInStart > athleteToday(db, now) ? leadInStart : 'today';
  throw new Error(
    `${date} is outside the training plan (${plan.startDate} to ${plan.endDate}).` +
      (date < plan.startDate ? ` It can start early from ${earliest}, in the week before week 1.` : '')
  );
}

// The plan starts with its first planned day: a lead-in week only while it has runs in it
function tidyLeadIn(plan: TrainingPlan) {
  const leadIn = plan.weeks.find(w => w.weekNumber === LEAD_IN_WEEK);
  if (leadIn && !leadIn.workouts.some(w => w.workoutType !== 'rest')) plan.weeks = plan.weeks.filter(w => w !== leadIn);
  const kept = plan.weeks.find(w => w.weekNumber === LEAD_IN_WEEK);
  plan.startDate = kept ? kept.workouts.map(w => w.date).sort()[0] : weekOneStart(plan);
}

function refreshWeek(week: TrainingWeek) {
  week.workouts.sort((a, b) => a.date.localeCompare(b.date));
  week.targetVolumeKm = Math.round(week.workouts.reduce((sum, w) => sum + w.targetDistanceKm, 0) * 10) / 10;
}

// Open swap suggestions that involve a workout the athlete changed are stale
function dismissSwapsFor(db: DatabaseSchema, workoutIds: string[]) {
  for (const swap of db.swapRecommendations) {
    if (swap.status !== 'pending') continue;
    if (workoutIds.includes(swap.proposedSwapWorkoutId) || workoutIds.includes(swap.scheduledWorkoutId)) {
      swap.status = 'dismissed';
    }
  }
}

function dismissSwapsForActivity(db: DatabaseSchema, activityId: number) {
  for (const swap of db.swapRecommendations) {
    if (swap.status === 'pending' && swap.completedActivityId === activityId) swap.status = 'dismissed';
  }
}

export function getWorkoutsInRange(db: DatabaseSchema, startDate: string, endDate: string): PlannedWorkout[] {
  const plan = requirePlan(db);
  assertDate(startDate, 'startDate');
  assertDate(endDate, 'endDate');
  return plan.weeks.flatMap(w => w.workouts).filter(w => w.date >= startDate && w.date <= endDate);
}

export type WorkoutChanges = Partial<Pick<
  PlannedWorkout,
  'title' | 'sport' | 'workoutType' | 'targetDistanceKm' | 'targetDurationMin' | 'targetPace' | 'targetHrZone' | 'description' | 'coachNotes'
>>;

export function updateWorkout(db: DatabaseSchema, workoutId: string, changes: WorkoutChanges): PlannedWorkout {
  const plan = requirePlan(db);
  const { workout, week } = findWorkout(plan, workoutId);
  if (workout.status === 'completed') {
    throw new Error(`"${workout.title}" on ${workout.date} is already completed and cannot be changed.`);
  }

  if (changes.title) workout.title = changes.title;
  if (changes.description !== undefined) workout.description = changes.description;
  if (changes.coachNotes !== undefined) workout.coachNotes = changes.coachNotes;
  if (changes.targetPace) workout.targetPace = changes.targetPace;
  if (changes.targetHrZone) workout.targetHrZone = changes.targetHrZone;
  if (changes.targetDistanceKm !== undefined) workout.targetDistanceKm = Math.max(0, Number(changes.targetDistanceKm));
  if (changes.targetDurationMin !== undefined) workout.targetDurationMin = Math.max(0, Number(changes.targetDurationMin));

  if (changes.workoutType === 'rest' || changes.sport === 'Rest') {
    workout.workoutType = 'rest';
    workout.sport = 'Rest';
    workout.targetDistanceKm = 0;
    workout.targetDurationMin = 0;
    workout.targetPace = '-';
    workout.targetHrZone = 'Rest';
  } else {
    if (changes.workoutType) workout.workoutType = changes.workoutType as WorkoutIntensity;
    if (changes.sport) workout.sport = changes.sport as SportType;
    // Turning a rest day into a session needs an active sport
    else if (workout.sport === 'Rest' && workout.workoutType !== 'rest') workout.sport = 'Run';
  }

  if (workout.sport === 'Run' && workout.workoutType !== 'rest') keepStepsInLine(workout, changes, db.athlete);
  else if (workout.sport !== 'Run') workout.steps = undefined;

  refreshWeek(week);
  dismissSwapsFor(db, [workout.id]);
  return workout;
}

// Moves a workout to another date in the plan; whatever was planned on that date takes its old slot
const SINGLE_STEP_TYPES: Partial<Record<WorkoutIntensity, StepIntensity>> = { easy: 'easy', recovery: 'recovery', aerobic: 'easy', long_run: 'easy' };

// A run's steps (what the watch gets) follow a new distance or type. Simple runs become one step of the new
// length; structured sessions keep their hard parts and stretch or shorten the easy ones.
function keepStepsInLine(workout: PlannedWorkout, changes: WorkoutChanges, athlete: AthleteProfile) {
  const single = SINGLE_STEP_TYPES[workout.workoutType];
  const lengthChanged = changes.targetDistanceKm !== undefined || changes.targetDurationMin !== undefined;
  const isSimple = !workout.steps?.length || (workout.steps.length === 1 && !workout.steps[0].repeat);
  if (single && (changes.workoutType || isSimple)) {
    const amount =
      changes.targetDistanceKm !== undefined || (changes.targetDurationMin === undefined && workout.targetDistanceKm > 0)
        ? { distanceKm: workout.targetDistanceKm }
        : { durationMin: workout.targetDurationMin };
    if (!amount.distanceKm && !amount.durationMin) return;
    workout.steps = [{ kind: 'steady', intensity: single, ...amount, ...stepTargets(single, athlete) }];
  } else if (lengthChanged && workout.steps?.length && changes.targetDistanceKm !== undefined) {
    const easyPart = (steps: WorkoutStep[]) => steps.filter(s => !s.repeat && (s.intensity === 'easy' || s.intensity === 'recovery'));
    const totals = stepTotals(workout.steps, athlete);
    const easyKm = stepTotals(easyPart(workout.steps), athlete).km;
    if (easyKm > 0) {
      const factor = Math.max(0.3, (easyKm + workout.targetDistanceKm - totals.km) / easyKm);
      workout.steps = workout.steps.map(s =>
        easyPart([s]).length
          ? {
              ...s,
              ...(s.distanceKm ? { distanceKm: Math.round(s.distanceKm * factor * 10) / 10 } : {}),
              ...(s.durationMin ? { durationMin: Math.round(s.durationMin * factor) } : {}),
            }
          : s
      );
    }
  } else {
    return;
  }
  const totals = stepTotals(workout.steps!, athlete);
  workout.targetDistanceKm = Math.round(totals.km * 10) / 10;
  workout.targetDurationMin = Math.round(totals.minutes);
}

export function moveWorkout(
  db: DatabaseSchema,
  workoutId: string,
  newDate: string,
  now = new Date()
): { moved: PlannedWorkout; swappedWith?: PlannedWorkout } {
  const plan = requirePlan(db);
  assertDate(newDate, 'newDate');
  const source = findWorkout(plan, workoutId);
  const { workout } = source;

  if (workout.date === newDate) throw new Error(`"${workout.title}" is already on ${newDate}.`);
  if (workout.status === 'completed') {
    throw new Error(`"${workout.title}" on ${workout.date} is already completed and cannot be moved.`);
  }

  const targetWeek = weekForDate(db, plan, newDate, now);
  const other = targetWeek.workouts.find(w => w.date === newDate);
  if (other?.status === 'completed') {
    throw new Error(`"${other.title}" on ${newDate} is already completed, so nothing can be moved onto that day.`);
  }

  const oldDate = workout.date;
  workout.date = newDate;
  if (other) other.date = oldDate;

  // Keep each workout in the week that contains its date
  if (targetWeek !== source.week) {
    source.week.workouts = source.week.workouts.filter(w => w !== workout);
    targetWeek.workouts.push(workout);
    if (other) {
      targetWeek.workouts = targetWeek.workouts.filter(w => w !== other);
      source.week.workouts.push(other);
    }
  }
  refreshWeek(source.week);
  refreshWeek(targetWeek);
  tidyLeadIn(plan);
  dismissSwapsFor(db, other ? [workout.id, other.id] : [workout.id]);

  return { moved: workout, swappedWith: other };
}

export interface ActivityLink {
  activity: StravaActivity;
  // The workout it counts toward now; none when the athlete said it was none of them
  workout?: PlannedWorkout;
  // The workout it counted toward before
  previous?: PlannedWorkout;
  // Set when the workout moved to the activity's day, with the workout it swapped places with
  movedFrom?: string;
  swappedWith?: PlannedWorkout;
}

// The athlete says which planned workout an activity was, or that it was none of them (workoutId null). A
// workout from another day moves to the activity's day, swapping with what was planned there, the way the
// day-swap suggestions do. Matching leaves links set this way alone.
export function linkActivity(db: DatabaseSchema, activityId: number, workoutId: string | null, now = new Date()): ActivityLink {
  const plan = requirePlan(db);
  const activity = db.activities.find(a => a.id === activityId);
  if (!activity) throw new Error(`No activity with id ${activityId}.`);
  const previous = activity.matchedWorkoutId ? plan.weeks.flatMap(w => w.workouts).find(w => w.id === activity.matchedWorkoutId) : undefined;
  const date = activity.start_date_local.slice(0, 10);

  if (workoutId === null) {
    releaseActivity(db, activity);
    activity.matchLocked = true;
    dismissSwapsForActivity(db, activity.id);
    return { activity, previous };
  }

  const { workout } = findWorkout(plan, workoutId);
  if (workout.id === previous?.id) {
    activity.matchLocked = true;
    return { activity, workout, previous };
  }
  if (!isSameSport(activity, workoutSport(workout))) {
    throw new Error(
      workout.workoutType === 'rest'
        ? `${workout.date} is a rest day, so there is nothing to count ${activity.name} toward.`
        : `${activity.name} is a ${activity.sport_type || activity.type}, so it can't count as ${workout.title} (${workout.sport}).`
    );
  }

  // Changed only once everything worked: moving can still fail, e.g. onto a day completed by another activity
  const planBefore = structuredClone(plan);
  const linksBefore = db.activities.map(a => [a, a.matchedWorkoutId, a.matchLocked] as const);
  try {
    releaseActivity(db, activity);
    // Activities of the same day still count alongside (a double run day); ones from another day no longer do
    const sameDay: StravaActivity[] = [];
    for (const other of db.activities.filter(a => a.matchedWorkoutId === workout.id)) {
      if (other.start_date_local.slice(0, 10) === date) sameDay.push(other);
      else other.matchedWorkoutId = undefined;
    }
    workout.status = 'planned';
    workout.matchedActivityId = undefined;
    workout.matchedActivityIds = undefined;
    workout.compliance = undefined;

    let movedFrom: string | undefined;
    let swappedWith: PlannedWorkout | undefined;
    if (workout.date !== date) {
      movedFrom = workout.date;
      swappedWith = moveWorkout(db, workout.id, date, now).swappedWith;
    }
    countToward(db, workout, [...sameDay, activity]);
    activity.matchLocked = true;
    dismissSwapsForActivity(db, activity.id);
    return { activity, workout, previous, movedFrom, swappedWith };
  } catch (err) {
    db.trainingPlan = planBefore;
    for (const [a, matchedWorkoutId, matchLocked] of linksBefore) Object.assign(a, { matchedWorkoutId, matchLocked });
    throw err;
  }
}

// The workouts an activity could count toward: those of its sport in its plan week
export function linkOptions(db: DatabaseSchema, activityId: number): { workouts: PlannedWorkout[]; inPlan: boolean } {
  const activity = db.activities.find(a => a.id === activityId);
  const date = activity?.start_date_local.slice(0, 10);
  const week = date ? db.trainingPlan?.weeks.find(w => w.startDate <= date && w.endDate >= date) : undefined;
  if (!activity || !week) return { workouts: [], inPlan: false };
  return { workouts: week.workouts.filter(w => isSameSport(activity, workoutSport(w))), inPlan: true };
}

export interface NewWorkout {
  date: string;
  // A run, built in code like set_workout_session
  session?: Session;
  // Or another sport
  sport?: SportType;
  title?: string;
  durationMin?: number;
  distanceKm?: number;
  description?: string;
}

const OTHER_SPORTS: SportType[] = ['Ride', 'Swim', 'Walk', 'Hike', 'NordicSki', 'Workout'];

// Adds a session on a day with nothing planned (or a rest day), from today on. A day in the week before the
// plan starts the plan early.
export function addWorkout(db: DatabaseSchema, input: NewWorkout, now = new Date()): PlannedWorkout {
  const plan = requirePlan(db);
  const date = assertDate(input.date, 'date');
  if (date < athleteToday(db, now)) throw new Error(`${date} is in the past.`);
  const week = weekForDate(db, plan, date, now);
  const sameDay = week.workouts.filter(w => w.date === date);
  const busy = sameDay.find(w => w.workoutType !== 'rest' && w.sport !== 'Rest');
  if (busy) {
    tidyLeadIn(plan);
    throw new Error(`"${busy.title}" is already planned on ${date}. Change it with set_workout_session or update_workout, or move it.`);
  }

  const base = { id: `add-${randomUUID().slice(0, 8)}`, date, status: 'planned' as const };
  let workout: PlannedWorkout;
  if (input.session) {
    const goal = db.goals.find(g => g.id === plan.goalId);
    workout = { ...base, sport: 'Run', ...buildSession(validateSession(input.session), db.athlete, goal) };
  } else {
    if (!input.sport || !OTHER_SPORTS.includes(input.sport)) {
      throw new Error(`Give a run as a session, or another sport: ${OTHER_SPORTS.join(', ')}.`);
    }
    const minutes = Math.round(Number(input.durationMin));
    if (!Number.isFinite(minutes) || minutes < 10 || minutes > 600) throw new Error('durationMin must be between 10 and 600.');
    workout = {
      ...base,
      sport: input.sport,
      title: input.title?.trim() || input.sport,
      workoutType: 'cross',
      targetDistanceKm: Math.max(0, Number(input.distanceKm) || 0),
      targetDurationMin: minutes,
      description: input.description?.trim() || '',
    };
  }
  week.workouts = [...week.workouts.filter(w => !sameDay.includes(w)), workout];
  refreshWeek(week);
  tidyLeadIn(plan);
  dismissSwapsFor(db, sameDay.map(w => w.id));
  return workout;
}

// ---------- Athlete profile ----------

export type ProfileChanges = Partial<Pick<AthleteProfile, 'maxHeartRate' | 'restingHeartRate' | 'thresholdPaceMinKm'>>;

export function updateAthleteProfile(db: DatabaseSchema, changes: ProfileChanges): AthleteProfile {
  const athlete = db.athlete;
  const next = { ...athlete };
  if (changes.maxHeartRate !== undefined) next.maxHeartRate = Math.round(Number(changes.maxHeartRate));
  if (changes.restingHeartRate !== undefined) next.restingHeartRate = Math.round(Number(changes.restingHeartRate));
  if (changes.thresholdPaceMinKm !== undefined) {
    const seconds = parsePace(String(changes.thresholdPaceMinKm));
    if (!seconds || seconds < 150 || seconds > 600) throw new Error('Threshold pace must look like 4:45 (minutes:seconds per km).');
    next.thresholdPaceMinKm = formatPaceSec(seconds);
  }
  if (!(next.maxHeartRate >= 120 && next.maxHeartRate <= 230)) throw new Error('Max heart rate must be between 120 and 230 bpm.');
  if (!(next.restingHeartRate >= 30 && next.restingHeartRate <= 100)) throw new Error('Resting heart rate must be between 30 and 100 bpm.');
  if (next.restingHeartRate >= next.maxHeartRate - 40) throw new Error('Resting heart rate must be well below max heart rate.');

  const zonesChanged =
    next.maxHeartRate !== athlete.maxHeartRate || next.restingHeartRate !== athlete.restingHeartRate || next.thresholdPaceMinKm !== athlete.thresholdPaceMinKm;
  Object.assign(athlete, next, { profileUpdatedAt: new Date().toISOString() });
  // Upcoming workouts follow the new zones; past ones keep the targets they were run against
  if (zonesChanged && db.trainingPlan) {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const raceDate = db.goals.find(g => g.id === db.trainingPlan!.goalId)?.targetDate;
    refreshPlanTargets(db.trainingPlan, athlete, today, raceDate);
  }
  return athlete;
}

// ---------- Undo for the coach's changes ----------

export type UndoSnapshot = Omit<NonNullable<DatabaseSchema['coachUndo']>, 'messageId'>;

// Taken before a coach turn; stored as db.coachUndo only if the turn changed something
export function takeUndoSnapshot(db: DatabaseSchema): UndoSnapshot {
  const { maxHeartRate, restingHeartRate, thresholdPaceMinKm, profileUpdatedAt } = db.athlete;
  return {
    goals: structuredClone(db.goals),
    trainingPlan: structuredClone(db.trainingPlan),
    swapRecommendations: structuredClone(db.swapRecommendations),
    profile: { maxHeartRate, restingHeartRate, thresholdPaceMinKm, profileUpdatedAt },
  };
}

// Only the latest coach turn's changes can be undone
export function storeUndoSnapshot(db: DatabaseSchema, messageId: string, snapshot: UndoSnapshot) {
  invalidateCoachUndo(db);
  db.coachUndo = { messageId, ...snapshot };
}

// Any change made outside the coach makes the stored snapshot unsafe to restore
export function invalidateCoachUndo(db: DatabaseSchema) {
  if (!db.coachUndo) return;
  const message = db.chatMessages.find(m => m.id === db.coachUndo!.messageId);
  if (message) message.undoable = false;
  db.coachUndo = undefined;
}

export function undoCoachChanges(db: DatabaseSchema, messageId: string) {
  const undo = db.coachUndo;
  if (db.chatMessages.find(m => m.id === messageId)?.undone) {
    throw new Error('These changes were already undone.');
  }
  if (!undo || undo.messageId !== messageId) {
    throw new Error('These changes can no longer be undone, because the plan has changed since.');
  }
  cancelPlanBuild(db);
  db.goals = undo.goals;
  db.trainingPlan = undo.trainingPlan;
  db.swapRecommendations = undo.swapRecommendations;
  Object.assign(db.athlete, undo.profile);

  // Activity links follow the restored plan
  const matchedBy = new Map<number, string>();
  for (const workout of db.trainingPlan?.weeks.flatMap(w => w.workouts) ?? []) {
    for (const id of workout.matchedActivityIds ?? (workout.matchedActivityId ? [workout.matchedActivityId] : [])) {
      matchedBy.set(id, workout.id);
    }
  }
  for (const act of db.activities) {
    const workoutId = matchedBy.get(act.id);
    // A link the athlete set and the undo took back is the engine's again
    if (act.matchedWorkoutId !== workoutId) act.matchLocked = undefined;
    act.matchedWorkoutId = workoutId;
  }

  const message = db.chatMessages.find(m => m.id === messageId);
  if (message) {
    message.undoable = false;
    message.undone = true;
  }
  db.coachUndo = undefined;
}

// ---------- Changing the plan without rebuilding it ----------

function planGoal(db: DatabaseSchema, plan: TrainingPlan): Goal {
  const goal = db.goals.find(g => g.id === plan.goalId);
  if (!goal) throw new Error("The plan's goal no longer exists.");
  return goal;
}

function weekNumbersBetween(plan: TrainingPlan, startDate: string, endDate: string): number[] {
  return plan.weeks.filter(w => w.endDate >= startDate && w.startDate <= endDate).map(w => w.weekNumber);
}

function afterPlanChange(db: DatabaseSchema, plan: TrainingPlan, weekNumbers: number[]) {
  const ids = plan.weeks.filter(w => weekNumbers.includes(w.weekNumber)).flatMap(w => w.workouts.map(x => x.id));
  dismissSwapsFor(db, ids);
}

// One workout becomes a different session, with steps, distance and paces worked out in code
export function setWorkoutSession(db: DatabaseSchema, workoutId: string, session: Session): PlannedWorkout {
  const plan = requirePlan(db);
  const { workout, week } = findWorkout(plan, workoutId);
  if (workout.status === 'completed') throw new Error(`"${workout.title}" on ${workout.date} is already completed and cannot be changed.`);
  const goal = db.goals.find(g => g.id === plan.goalId);
  const built = buildSession(validateSession(session), db.athlete, goal);
  Object.assign(workout, { sport: 'Run' as SportType, ...built, warmup: undefined, cooldown: undefined, mainSet: undefined });
  if (!built.coachNotes) workout.coachNotes = undefined;
  refreshWeek(week);
  dismissSwapsFor(db, [workout.id]);
  return workout;
}

const SESSION_TYPES: Session['type'][] = ['easy', 'recovery', 'long', 'medium_long', 'threshold', 'intervals', 'reps', 'hills', 'steady', 'marathon_pace', 'race_pace', 'tuneup', 'shakeout'];

// Sessions from the coach, checked so a typo can't make a 300 km run
export function validateSession(raw: any): Session {
  if (!raw || !SESSION_TYPES.includes(raw.type)) throw new Error(`Unknown session type. Use one of: ${SESSION_TYPES.join(', ')}.`);
  const num = (value: unknown, low: number, high: number, name: string, fallback?: number) => {
    const n = Number(value ?? fallback);
    if (!Number.isFinite(n) || n < low || n > high) throw new Error(`${name} must be between ${low} and ${high}.`);
    return n;
  };
  switch (raw.type as Session['type']) {
    case 'easy':
      return { type: 'easy', km: num(raw.km, 2, 30, 'km'), ...(raw.strides ? { strides: num(raw.strides, 2, 10, 'strides') } : {}) };
    case 'recovery':
      return { type: 'recovery', km: num(raw.km, 2, 15, 'km') };
    case 'long':
      return {
        type: 'long',
        km: num(raw.km, 8, 45, 'km'),
        ...(raw.mpKm ? { mpKm: num(raw.mpKm, 2, 25, 'mpKm') } : {}),
        ...(raw.finishKm ? { finishKm: num(raw.finishKm, 1, 15, 'finishKm') } : {}),
      };
    case 'medium_long':
      return { type: 'medium_long', km: num(raw.km, 8, 28, 'km') };
    case 'threshold':
      return { type: 'threshold', reps: num(raw.reps, 1, 8, 'reps', 1), repMin: num(raw.repMin, 3, 50, 'repMin'), ...(raw.recoveryMin ? { recoveryMin: num(raw.recoveryMin, 0.5, 5, 'recoveryMin') } : {}) };
    case 'intervals':
      return { type: 'intervals', reps: num(raw.reps, 2, 20, 'reps'), repKm: num(raw.repKm, 0.2, 3, 'repKm'), ...(raw.recoveryMin ? { recoveryMin: num(raw.recoveryMin, 0.5, 6, 'recoveryMin') } : {}) };
    case 'reps':
      return { type: 'reps', reps: num(raw.reps, 4, 30, 'reps'), repKm: num(raw.repKm, 0.1, 0.6, 'repKm'), ...(raw.recoveryMin ? { recoveryMin: num(raw.recoveryMin, 0.5, 5, 'recoveryMin') } : {}) };
    case 'hills':
      return { type: 'hills', reps: num(raw.reps, 4, 16, 'reps'), repSec: num(raw.repSec, 10, 180, 'repSec', 60) };
    case 'steady':
      return { type: 'steady', minutes: num(raw.minutes, 10, 90, 'minutes') };
    case 'marathon_pace':
      return { type: 'marathon_pace', km: num(raw.km, 3, 25, 'km') };
    case 'race_pace':
      return { type: 'race_pace', km: num(raw.km, 1, 21, 'km') };
    case 'tuneup':
      return { type: 'tuneup', reps: num(raw.reps, 1, 6, 'reps', 2), repKm: num(raw.repKm, 0.2, 3, 'repKm', 1) };
    case 'shakeout':
      return { type: 'shakeout', minutes: num(raw.minutes, 10, 40, 'minutes', 20) };
  }
}

// Days the athlete can't run or spends in another sport. Engine plans re-plan the weeks around them; plans
// written by the AI get the days set and keep the rest of the week.
export function blockDays(db: DatabaseSchema, input: unknown): { period: FixedPeriod; weeks: number[] } {
  const plan = requirePlan(db);
  const [period] = validateFixedPeriods([input]);
  const periods = [...(plan.preferences?.fixedPeriods ?? []), period];
  plan.preferences = { ...plan.preferences, fixedPeriods: validateFixedPeriods(periods) };
  const weeks = weekNumbersBetween(plan, period.startDate, period.endDate);
  if (weeks.length === 0) throw new Error(`${period.startDate} to ${period.endDate} is outside the plan (${plan.startDate} to ${plan.endDate}).`);
  if (plan.blueprint) {
    replanWeeks(db, plan, planGoal(db, plan), weeks);
  } else {
    for (const week of plan.weeks.filter(w => weeks.includes(w.weekNumber))) {
      for (const w of week.workouts) {
        if (w.date < period.startDate || w.date > period.endDate || w.status === 'completed') continue;
        const fixed = fixedWorkout(db, period);
        Object.assign(w, { ...fixed, sport: fixed.sport as SportType, workoutType: fixed.workoutType as WorkoutIntensity, targetPace: fixed.sport === 'Rest' ? '-' : '', targetHrZone: fixed.sport === 'Rest' ? 'Rest' : '', steps: undefined, ifTired: undefined });
      }
      refreshWeek(week);
    }
  }
  afterPlanChange(db, plan, weeks);
  return { period, weeks };
}

// Frees blocked days again; engine plans fill them with training
export function unblockDays(db: DatabaseSchema, startDate: string, endDate: string): { removed: number; weeks: number[] } {
  const plan = requirePlan(db);
  assertDate(startDate, 'startDate');
  assertDate(endDate, 'endDate');
  const before = plan.preferences?.fixedPeriods ?? [];
  const after: FixedPeriod[] = [];
  for (const p of before) {
    if (p.endDate < startDate || p.startDate > endDate) {
      after.push(p);
      continue;
    }
    // Keep the parts outside the freed range
    const dayBefore = (ymd: string) => new Date(new Date(`${ymd}T12:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
    const dayAfter = (ymd: string) => new Date(new Date(`${ymd}T12:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);
    if (p.startDate < startDate) after.push({ ...p, endDate: dayBefore(startDate) });
    if (p.endDate > endDate) after.push({ ...p, startDate: dayAfter(endDate) });
  }
  const removed = before.length - after.filter(p => before.includes(p)).length;
  if (removed === 0) throw new Error(`No blocked days between ${startDate} and ${endDate}.`);
  plan.preferences = { ...plan.preferences, fixedPeriods: after };
  const weeks = weekNumbersBetween(plan, startDate, endDate);
  if (plan.blueprint) replanWeeks(db, plan, planGoal(db, plan), weeks);
  afterPlanChange(db, plan, weeks);
  return { removed, weeks };
}

// Plans weeks again, lighter or heavier (engine plans only); past and completed days stay
export function replanPlanWeeks(db: DatabaseSchema, startDate: string, endDate: string, volumeFactor = 1): number[] {
  const plan = requirePlan(db);
  assertDate(startDate, 'startDate');
  assertDate(endDate, 'endDate');
  if (!plan.blueprint) throw new Error('This plan was written by the AI; use adjust_upcoming_weeks to change its next weeks.');
  const factor = Math.min(1.15, Math.max(0.4, Number(volumeFactor) || 1));
  const weeks = replanWeeks(db, plan, planGoal(db, plan), weekNumbersBetween(plan, startDate, endDate), { volumeFactor: factor });
  if (weeks.length === 0) throw new Error('No upcoming weeks in that range.');
  afterPlanChange(db, plan, weeks);
  return weeks;
}

// New run days, long-run day, days without running or peak volume, from this week on
export function updatePlanSettings(db: DatabaseSchema, changes: Partial<PlanSettings>): { settings: PlanSettings; weeks: number[] } {
  const plan = requirePlan(db);
  if (!plan.blueprint) throw new Error('This plan was written by the AI. Build a new plan to change how many days you run or your long-run day.');
  const weeks = changePlanSettings(db, plan, planGoal(db, plan), changes);
  afterPlanChange(db, plan, weeks);
  return { settings: plan.blueprint.settings, weeks };
}
