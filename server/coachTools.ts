// Tools the AI coach can call to read and change the athlete's goals and training plan.
import { FunctionDeclaration, Type } from '@google/genai';
import { ClimbedPeak, CoachAction, DatabaseSchema, PlannedWorkout } from './types.js';
import {
  createGoal,
  updateGoal,
  deleteGoal,
  getWorkoutsInRange,
  updateWorkout,
  moveWorkout,
  updateAthleteProfile,
  setWorkoutSession,
  addWorkout,
  type NewWorkout,
  blockDays,
  unblockDays,
  replanPlanWeeks,
  updatePlanSettings,
  linkActivity,
  GoalInput,
  WorkoutChanges,
  ProfileChanges,
} from './actions.js';
import { describeSteps } from './calendar.js';
import { startPlanAdjustment, startPlanBuild } from './planBuilds.js';
import { SUMMIT_RADIUS_M, findClimbedPeaks, findKnownPeaks, peakNameMatches, peaksNear } from './peaks.js';
import { containsWords } from './text.js';
import { formatSpeedToPace, rematchActivities } from './engine.js';
import { analyzeRun, isRun, workoutFor } from './runAnalysis.js';
import { fetchRunDetail, needsDetail } from './strava.js';

const EVENT_TYPES = ['marathon', 'half_marathon', '10k', '5k', 'triathlon_70_3', 'gran_fondo', 'ultra', 'custom'];
const FITNESS_LEVELS = ['beginner', 'intermediate', 'advanced', 'elite'];
const WORKOUT_TYPES = ['recovery', 'easy', 'aerobic', 'tempo', 'threshold', 'intervals', 'long_run', 'race_pace', 'rest', 'cross'];
const SPORTS = ['Run', 'Ride', 'Swim', 'Walk', 'Hike', 'NordicSki', 'Workout', 'Rest'];
const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const PLAN_SETTINGS_SCHEMA = {
  type: Type.OBJECT,
  description: 'How the athlete wants to train. Leave out what they did not say; defaults come from their Strava history.',
  properties: {
    runDays: { type: Type.INTEGER, description: 'Runs a week, 3-7.' },
    longRunDay: { type: Type.INTEGER, description: 'Day of the long run: 0 = Monday ... 6 = Sunday.' },
    noRunDays: { type: Type.ARRAY, items: { type: Type.INTEGER }, description: 'Weekdays the athlete can never run, 0 = Monday ... 6 = Sunday.' },
    peakWeeklyKm: { type: Type.NUMBER, description: 'Highest weekly running volume the plan builds to, in km.' },
  },
};

const SESSION_SCHEMA = {
  type: Type.OBJECT,
  description:
    'The new session. type and its fields: easy {km, strides?}, recovery {km}, long {km, mpKm? (block at marathon pace), finishKm? (fast finish)}, ' +
    'medium_long {km}, threshold {reps, repMin, recoveryMin?} (reps 1 = one continuous tempo), intervals {reps, repKm, recoveryMin?} (VO2max), ' +
    'reps {reps, repKm} (200-400 m speed), hills {reps, repSec}, steady {minutes} (marathon effort), marathon_pace {km}, race_pace {km} (goal race pace), ' +
    'tuneup {reps, repKm} (race week), shakeout {minutes}. Warm-up, cool-down, paces and heart rates are added in code.',
  properties: {
    type: { type: Type.STRING, enum: ['easy', 'recovery', 'long', 'medium_long', 'threshold', 'intervals', 'reps', 'hills', 'steady', 'marathon_pace', 'race_pace', 'tuneup', 'shakeout'] },
    km: { type: Type.NUMBER },
    strides: { type: Type.INTEGER },
    mpKm: { type: Type.NUMBER },
    finishKm: { type: Type.NUMBER },
    reps: { type: Type.INTEGER },
    repMin: { type: Type.NUMBER },
    repKm: { type: Type.NUMBER },
    repSec: { type: Type.INTEGER },
    recoveryMin: { type: Type.NUMBER },
    minutes: { type: Type.INTEGER },
  },
  required: ['type'],
};

const goalFields = {
  title: { type: Type.STRING, description: 'Event name, e.g. "Berlin Marathon 2027".' },
  eventType: { type: Type.STRING, enum: EVENT_TYPES },
  targetDate: { type: Type.STRING, description: 'Race date, YYYY-MM-DD.' },
  targetTime: { type: Type.STRING, description: 'Target finish time, HH:MM:SS.' },
  currentFitnessLevel: { type: Type.STRING, enum: FITNESS_LEVELS },
  targetWeeklyVolumeKm: { type: Type.NUMBER, description: 'Target weekly running volume in km.' },
  priority: { type: Type.STRING, enum: ['A', 'B', 'C'], description: 'A = main race, B = tune-up, C = training race.' },
  notes: { type: Type.STRING, description: 'Constraints or preferences, e.g. injuries or preferred long-run day.' },
};

export const coachToolDeclarations: FunctionDeclaration[] = [
  {
    name: 'create_goal',
    description: 'Create a new race goal for the athlete.',
    parameters: { type: Type.OBJECT, properties: goalFields, required: ['title', 'eventType', 'targetDate'] },
  },
  {
    name: 'update_goal',
    description: 'Change fields of an existing goal. Only pass the fields that change.',
    parameters: {
      type: Type.OBJECT,
      properties: { goalId: { type: Type.STRING }, ...goalFields },
      required: ['goalId'],
    },
  },
  {
    name: 'delete_goal',
    description: 'Delete a goal. Only call this after the athlete has confirmed the deletion.',
    parameters: { type: Type.OBJECT, properties: { goalId: { type: Type.STRING } }, required: ['goalId'] },
  },
  {
    name: 'build_training_plan',
    description:
      'Start building a new training plan for a goal. It is built in the background (under a minute) and then replaces ' +
      'the current plan entirely; the athlete sees progress on the Plan tab. If a plan already exists, only call this ' +
      'after the athlete has confirmed replacing it. Leave out focusNote and fixedPeriods to keep those of the current ' +
      'plan (trainingPlan.preferences); pass them to replace them, or pass an empty value to remove them.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        goalId: { type: Type.STRING },
        weeks: { type: Type.INTEGER, description: 'Only for ultras, triathlons and custom goals: plan length in weeks (3-24). Road races always plan up to race week.' },
        settings: PLAN_SETTINGS_SCHEMA,
        focusNote: { type: Type.STRING, description: 'Other wishes for the plan in the athlete\'s words. Runs per week, long-run day and peak volume go into settings.' },
        fixedPeriods: {
          type: Type.ARRAY,
          description:
            'Dates the athlete has already planned, e.g. a ski holiday, a training camp or travel. Every day from startDate ' +
            'to endDate gets this sport (Rest for no training). Always use this for dated plans instead of focusNote.',
          items: {
            type: Type.OBJECT,
            properties: {
              startDate: { type: Type.STRING, description: 'YYYY-MM-DD. "23.12." means 23 December.' },
              endDate: { type: Type.STRING, description: 'YYYY-MM-DD, inclusive.' },
              sport: { type: Type.STRING, enum: SPORTS },
              note: { type: Type.STRING, description: 'Short detail, e.g. "ski holiday, about 2 h a day like last year".' },
            },
            required: ['startDate', 'endDate', 'sport'],
          },
        },
      },
      required: ['goalId'],
    },
  },
  {
    name: 'adjust_upcoming_weeks',
    description:
      'Rewrite the next weeks of the current plan (starting next Monday) to how training actually went: missed ' +
      'sessions, fatigue, illness, a busy week. Keeps the plan and its phases, can only lower volume, and runs in the ' +
      'background for about half a minute. Use it instead of rebuilding when the plan mostly still fits.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        weeks: { type: Type.INTEGER, description: 'How many weeks to adjust, 1-4 (default 3).' },
        reason: { type: Type.STRING, description: 'What happened and what should change, in the athlete\'s words.' },
        volumeFactor: { type: Type.NUMBER, description: 'Plans built in code: running volume as a share of the plan, e.g. 0.8 for 20% less. Leave out to decide from recent training.' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'update_athlete_profile',
    description:
      "Update the athlete's max heart rate, resting heart rate or threshold pace (the pace they could hold for about an " +
      'hour). These set the heart-rate and pace zones of future plans. Only pass values the athlete gave you.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        maxHeartRate: { type: Type.INTEGER, description: 'bpm' },
        restingHeartRate: { type: Type.INTEGER, description: 'bpm' },
        thresholdPaceMinKm: { type: Type.STRING, description: 'minutes:seconds per km, e.g. "4:45"' },
      },
    },
  },
  {
    name: 'get_workouts',
    description: 'List planned workouts (with ids) between two dates. Use it for weeks not included in the context.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        startDate: { type: Type.STRING, description: 'YYYY-MM-DD' },
        endDate: { type: Type.STRING, description: 'YYYY-MM-DD' },
      },
      required: ['startDate', 'endDate'],
    },
  },
  {
    name: 'update_workout',
    description:
      'Change a planned workout, e.g. shorten it, change its type, or turn it into a rest day (workoutType "rest"). ' +
      'Only pass the fields that change. Completed workouts cannot be changed.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        workoutId: { type: Type.STRING },
        title: { type: Type.STRING },
        sport: { type: Type.STRING, enum: SPORTS },
        workoutType: { type: Type.STRING, enum: WORKOUT_TYPES },
        targetDistanceKm: { type: Type.NUMBER },
        targetDurationMin: { type: Type.NUMBER },
        targetPace: { type: Type.STRING, description: 'e.g. "5:15 - 5:30 min/km"' },
        targetHrZone: { type: Type.STRING, description: 'e.g. "Zone 2 (135 - 145 bpm)"' },
        description: { type: Type.STRING },
        coachNotes: { type: Type.STRING },
      },
      required: ['workoutId'],
    },
  },
  {
    name: 'find_activities',
    description:
      "Search the athlete's Strava activities by name, sport, date range or distance. A query also finds activities " +
      'that reached a summit of that name, whatever they are called. Returns ids for linking activities in replies. ' +
      'Use it whenever the athlete refers to an activity that is not in the context.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Words from the activity name or a summit it reached, e.g. "Salfeins".' },
        sport: { type: Type.STRING, description: 'Strava sport type, e.g. Run, Hike, Ride, NordicSki, BackcountrySki.' },
        startDate: { type: Type.STRING, description: 'YYYY-MM-DD, inclusive.' },
        endDate: { type: Type.STRING, description: 'YYYY-MM-DD, inclusive.' },
        minDistanceKm: { type: Type.NUMBER },
        sortBy: { type: Type.STRING, enum: ['recent', 'longest', 'most_elevation'] },
        limit: { type: Type.INTEGER, description: 'Default 10, at most 25.' },
      },
    },
  },
  {
    name: 'get_run_analysis',
    description:
      'How a run went against its planned workout, from its recording: reps or tempo blocks against target pace and ' +
      'heart rate, time above the easy heart-rate ceiling, heart-rate drift, per-km splits, and the watch laps when ' +
      'they are not just laps per km (no laps listed means automatic laps per km, or none). Works for any run; pass ' +
      'workoutId to compare a run with a planned workout it is not counted toward, e.g. before linking them.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        activityId: { type: Type.INTEGER, description: 'Strava activity id from the context or find_activities.' },
        workoutId: { type: Type.STRING, description: 'A planned workout to compare with instead of the one the run counts toward.' },
      },
      required: ['activityId'],
    },
  },
  {
    name: 'link_activity',
    description:
      'Count an activity toward a planned workout when the athlete says which session it was, or leave out workoutId when it ' +
      "was none of them. A workout from another day moves to the activity's day, swapping with what was planned there. The " +
      'app keeps this choice; automatic matching no longer changes it.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        activityId: { type: Type.INTEGER, description: 'Strava activity id from the context or find_activities.' },
        workoutId: { type: Type.STRING, description: 'The planned workout, from the context or get_workouts. Leave out for none.' },
      },
      required: ['activityId'],
    },
  },
  {
    name: 'get_climbed_peaks',
    description:
      `Summits the athlete has climbed (peak bagging), found from GPS routes of hikes, walks, runs, ski tours, snowshoe ` +
      `and climbing activities that passed within ${SUMMIT_RADIUS_M} m of an OpenStreetMap summit. Pass name to check ` +
      'whether one summit was climbed and when.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: { type: Type.STRING, description: 'Summit name to check, e.g. "Zugspitze".' },
        minElevationM: { type: Type.INTEGER, description: 'Only summits at least this high, e.g. 2000.' },
        sortBy: { type: Type.STRING, enum: ['recent', 'highest', 'most_climbed'] },
        limit: { type: Type.INTEGER, description: 'Default 15, at most 50.' },
      },
    },
  },
  {
    name: 'get_peaks_near',
    description:
      "Summits around a summit the app knows (near the athlete's routes or map areas they viewed), highest first, each " +
      "marked climbed or not. Use it for questions like which summits near Guffert the athlete hasn't climbed yet.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        peakName: { type: Type.STRING, description: 'A summit in the area, e.g. "Guffertspitze".' },
        radiusKm: { type: Type.NUMBER, description: 'Default 10, at most 20.' },
        minElevationM: { type: Type.INTEGER },
        onlyUnclimbed: { type: Type.BOOLEAN },
      },
      required: ['peakName'],
    },
  },
  {
    name: 'move_workout',
    description:
      'Move a planned workout to another date in the plan. The workout planned on that date moves to the freed-up day. A date in the week ' +
      'before week 1 (from today on) starts the plan early, e.g. moving the first long run to this Sunday when the plan starts Monday.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        workoutId: { type: Type.STRING },
        newDate: { type: Type.STRING, description: 'YYYY-MM-DD' },
      },
      required: ['workoutId', 'newDate'],
    },
  },
  {
    name: 'add_workout',
    description:
      'Add a session on a day with nothing planned, or replace a rest day, from today on: a run as a session (built in code, like ' +
      'set_workout_session) or another sport with its duration. A date in the week before week 1 starts the plan early, e.g. "start with a ' +
      'long run this Sunday". Doesn\'t change the rest of the plan; use set_workout_session or move_workout for days that already have a session.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        date: { type: Type.STRING, description: 'YYYY-MM-DD' },
        session: { ...SESSION_SCHEMA, description: 'For a run.' },
        sport: { type: Type.STRING, enum: ['Ride', 'Swim', 'Walk', 'Hike', 'NordicSki', 'Workout'], description: 'For another sport, instead of session.' },
        title: { type: Type.STRING, description: 'For another sport, e.g. "Gravel ride".' },
        durationMin: { type: Type.NUMBER, description: 'For another sport.' },
        distanceKm: { type: Type.NUMBER, description: 'For another sport, if it has one.' },
        description: { type: Type.STRING },
      },
      required: ['date'],
    },
  },
  {
    name: 'set_workout_session',
    description:
      'Replace one planned run with a different session, e.g. "make Thursday 6 x 1 km", "a 25 min tempo instead", "turn Saturday into 12 km easy ' +
      'with strides", "add 10 km at marathon pace to Sunday\'s long run". Steps, distance and paces are worked out in code, so the watch gets ' +
      'the right structure. Use update_workout for rest days, other sports or text changes.',
    parameters: {
      type: Type.OBJECT,
      properties: { workoutId: { type: Type.STRING }, session: SESSION_SCHEMA },
      required: ['workoutId', 'session'],
    },
  },
  {
    name: 'block_days',
    description:
      'Days the athlete can\'t run or spends in another sport (travel, illness, a ski holiday, a race of another kind). The plan keeps everything ' +
      'else; plans built in code re-plan only the weeks those days fall in, moving the long run and key sessions to the free days and ' +
      'running less. Use it for any dated absence instead of rebuilding.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        startDate: { type: Type.STRING, description: 'YYYY-MM-DD. "23.12." means 23 December.' },
        endDate: { type: Type.STRING, description: 'YYYY-MM-DD, inclusive.' },
        sport: { type: Type.STRING, enum: SPORTS, description: 'The sport on those days, or Rest for no training.' },
        note: { type: Type.STRING, description: 'Short detail, e.g. "ski holiday" or "work trip".' },
      },
      required: ['startDate', 'endDate', 'sport'],
    },
  },
  {
    name: 'unblock_days',
    description: 'Free days blocked with block_days again (plans built in code fill them with training again).',
    parameters: {
      type: Type.OBJECT,
      properties: { startDate: { type: Type.STRING, description: 'YYYY-MM-DD' }, endDate: { type: Type.STRING, description: 'YYYY-MM-DD, inclusive' } },
      required: ['startDate', 'endDate'],
    },
  },
  {
    name: 'replan_weeks',
    description:
      'Plans built in code: plan the weeks between two dates again, optionally lighter or heavier, keeping their phase and key sessions. Use for ' +
      '"make this week easier", "I feel tired, take the next two weeks down a notch". Past and completed days stay.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        startDate: { type: Type.STRING, description: 'YYYY-MM-DD, any day of the first week' },
        endDate: { type: Type.STRING, description: 'YYYY-MM-DD, any day of the last week' },
        volumeFactor: { type: Type.NUMBER, description: 'Running volume as a share of the plan, e.g. 0.8 for 20% less, 1 to re-plan as is.' },
      },
      required: ['startDate', 'endDate'],
    },
  },
  {
    name: 'change_plan_settings',
    description:
      'Plans built in code: change how the athlete trains from this week on: runs per week, long-run day, weekdays without running, or the peak ' +
      'weekly volume. Completed weeks stay; the rest of the plan is planned again around the new settings. Prefer this to rebuilding.',
    parameters: PLAN_SETTINGS_SCHEMA,
  },
];

// The re-planned weeks, so the coach can tell the athlete what changed
function weekWorkouts(db: DatabaseSchema, weekNumbers: number[]) {
  return (db.trainingPlan?.weeks ?? [])
    .filter(w => weekNumbers.includes(w.weekNumber))
    .map(w => ({ week: w.weekNumber, km: w.targetVolumeKm, workouts: w.workouts.filter(x => x.workoutType !== 'rest').map(workoutSummary) }));
}

// Compact workout shape for the model's context and tool results
export function workoutSummary(w: PlannedWorkout) {
  return {
    id: w.id,
    date: w.date,
    title: w.title,
    type: w.workoutType,
    km: w.targetDistanceKm,
    min: w.targetDurationMin,
    pace: w.targetPace,
    ...(w.steps?.length ? { steps: describeSteps(w.steps) } : {}),
    status: w.status,
  };
}

// "Fri, Oct 16" for a YYYY-MM-DD date (UTC, so the server's timezone can't shift the day)
function friendlyDate(ymd: string): string {
  return new Date(`${ymd}T00:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

// Summit lookups wait less for OpenStreetMap than the Peaks page, so the coach answers promptly
const COACH_PEAK_WAIT_MS = 8000;
const INCOMPLETE_NOTE = 'Summit data for some areas is still loading, so this may be incomplete.';

function climbedPeakSummary(p: ClimbedPeak) {
  return {
    name: p.name,
    elevationM: p.ele,
    timesClimbed: p.climbs.length,
    climbs: p.climbs.slice(0, 3).map(c => ({ activityId: c.activityId, date: c.date, activity: c.name, sport: c.sport })),
  };
}

async function findActivitiesResult(db: DatabaseSchema, args: Record<string, any>) {
  const sport = String(args.sport || '').toLowerCase();
  const minMeters = (Number(args.minDistanceKm) || 0) * 1000;
  // Activity names often leave the summit out ("Morning Hike"), so the climbs of a summit with that name count too
  const viaSummit = new Map<number, string>();
  let note: string | undefined;
  if (args.query) {
    const { peaks, failedAreas, loadingAreas } = await findClimbedPeaks(db, COACH_PEAK_WAIT_MS);
    for (const peak of peaks.filter(p => peakNameMatches(p.name, String(args.query)))) {
      for (const climb of peak.climbs) if (!viaSummit.has(climb.activityId)) viaSummit.set(climb.activityId, peak.name);
    }
    if (failedAreas + loadingAreas > 0) note = INCOMPLETE_NOTE;
  }
  const matches = db.activities.filter(a => {
    const date = a.start_date_local.slice(0, 10);
    return (
      (!args.query || containsWords(a.name, String(args.query)) || viaSummit.has(a.id)) &&
      (!sport || (a.sport_type || a.type).toLowerCase() === sport) &&
      (!args.startDate || date >= args.startDate) &&
      (!args.endDate || date <= args.endDate) &&
      a.distance >= minMeters
    );
  });
  if (args.sortBy === 'longest') matches.sort((a, b) => b.distance - a.distance);
  else if (args.sortBy === 'most_elevation') matches.sort((a, b) => b.total_elevation_gain - a.total_elevation_gain);
  else matches.sort((a, b) => b.start_date_local.localeCompare(a.start_date_local));
  return {
    total: matches.length,
    activities: matches.slice(0, Math.min(Number(args.limit) || 10, 25)).map(a => ({
      id: a.id,
      date: a.start_date_local.slice(0, 10),
      name: a.name,
      sport: a.sport_type || a.type,
      distanceKm: Math.round(a.distance / 100) / 10,
      movingTimeMin: Math.round(a.moving_time / 60),
      elevationM: Math.round(a.total_elevation_gain),
      pace: formatSpeedToPace(a.average_speed),
      avgHr: a.average_heartrate,
      ...(viaSummit.has(a.id) && { reachedSummit: viaSummit.get(a.id) }),
    })),
    note,
  };
}

async function runAnalysisResult(db: DatabaseSchema, args: Record<string, any>) {
  const activity = db.activities.find(a => a.id === Number(args.activityId));
  if (!activity) return { error: 'No activity with that id.' };
  if (!isRun(activity)) return { error: 'Only runs can be analyzed.' };
  if (needsDetail(activity)) {
    if (!db.stravaAuth.accessToken) return { error: 'Strava is not connected, so the recording is not available.' };
    activity.detail = await fetchRunDetail(db, activity);
  }
  const chosen = args.workoutId ? db.trainingPlan?.weeks.flatMap(w => w.workouts).find(w => w.id === String(args.workoutId)) : undefined;
  if (args.workoutId && !chosen) return { error: `No workout with id ${args.workoutId} in the plan.` };
  const analysis = analyzeRun(activity, chosen ?? workoutFor(db.trainingPlan, activity), db.athlete);
  if (!analysis) return { error: 'This run has no recording (manual entry).' };
  return {
    activity: { id: activity.id, name: activity.name, date: activity.start_date_local.slice(0, 10) },
    ...analysis,
    // Splits are long for long runs; a few are enough to see the shape
    splits: analysis.splits.length > 25 ? analysis.splits.filter((_, i) => i % 2 === 0) : analysis.splits,
  };
}

async function climbedPeaksResult(db: DatabaseSchema, args: Record<string, any>) {
  const { peaks, failedAreas, loadingAreas } = await findClimbedPeaks(db, COACH_PEAK_WAIT_MS);
  const note = failedAreas + loadingAreas > 0 ? INCOMPLETE_NOTE : undefined;
  const minEle = Number(args.minElevationM) || 0;
  const tallEnough = (ele?: number) => minEle === 0 || (ele ?? 0) >= minEle;

  if (args.name) {
    const climbed = peaks.filter(p => peakNameMatches(p.name, args.name) && tallEnough(p.ele));
    const climbedIds = new Set(climbed.map(p => p.id));
    const notClimbed = findKnownPeaks(args.name).filter(p => !climbedIds.has(p.id) && tallEnough(p.ele));
    return {
      query: args.name,
      climbed: climbed.map(climbedPeakSummary),
      notClimbedYet: notClimbed.slice(0, 5).map(p => ({ name: p.name, elevationM: p.ele })),
      note:
        climbed.length + notClimbed.length === 0
          ? 'No summit with this name near the athlete\'s routes or map areas viewed so far.'
          : note,
    };
  }

  const list = peaks.filter(p => tallEnough(p.ele));
  if (args.sortBy === 'highest') list.sort((a, b) => (b.ele ?? 0) - (a.ele ?? 0));
  if (args.sortBy === 'most_climbed') list.sort((a, b) => b.climbs.length - a.climbs.length);
  const year = new Date().getFullYear().toString();
  return {
    totalClimbed: peaks.length,
    matchingFilter: list.length,
    climbedThisYear: peaks.filter(p => p.climbs.some(c => c.date.startsWith(year))).length,
    peaks: list.slice(0, Math.min(Number(args.limit) || 15, 50)).map(climbedPeakSummary),
    note,
  };
}

async function peaksNearResult(db: DatabaseSchema, args: Record<string, any>) {
  // Climbed summits first: loading them also loads the areas around the athlete's routes
  await findClimbedPeaks(db, COACH_PEAK_WAIT_MS);
  const [center] = findKnownPeaks(String(args.peakName || ''));
  if (!center) {
    throw new Error(`No summit named "${args.peakName}" is known near the athlete's routes or map areas viewed so far.`);
  }
  const radiusKm = Math.min(Math.max(Number(args.radiusKm) || 10, 1), 20);
  const minEle = Number(args.minElevationM) || 0;
  const { peaks, incomplete } = await peaksNear(db, center, radiusKm, COACH_PEAK_WAIT_MS);
  const list = peaks.filter(p => (minEle === 0 || (p.ele ?? 0) >= minEle) && (!args.onlyUnclimbed || p.climbs.length === 0));
  return {
    center: { name: center.name, elevationM: center.ele },
    radiusKm,
    total: list.length,
    peaks: list.slice(0, 30).map(p => ({
      name: p.name,
      elevationM: p.ele,
      distanceKm: p.distanceKm,
      climbed: p.climbs.length > 0,
      lastClimbed: p.climbs[0]?.date,
    })),
    note: incomplete ? INCOMPLETE_NOTE : undefined,
  };
}

function describeWorkout(w: PlannedWorkout): string {
  return w.workoutType === 'rest' ? `${w.title} (rest)` : `${w.title} (${w.targetDistanceKm} km)`;
}

// Destructive tools only run once the athlete has confirmed in a later message than the one that
// first triggered them; the model's own judgement about asking first is not reliable enough.
const CONFIRMATION_TTL_MS = 15 * 60 * 1000;
const pendingConfirmations = new WeakMap<DatabaseSchema, { key: string; turn: number; at: number }>();

function needsConfirmation(db: DatabaseSchema, name: string, args: Record<string, any>): string | null {
  if (name === 'delete_goal') return `delete_goal:${args.goalId}`;
  if (name === 'build_training_plan' && db.trainingPlan) return `build_training_plan:${args.goalId}`;
  return null;
}

export interface ToolOutcome {
  result: Record<string, unknown>;
  // Description of a change, shown under the coach's reply
  change?: CoachAction;
  // What followed from it, e.g. a run that now counts toward a moved workout
  followUps?: CoachAction[];
}

// Small plan edits; after them, activities on the changed days are matched again. Building or adjusting a
// plan matches everything anew on its own.
const PLAN_EDITS = new Set(['update_workout', 'move_workout', 'add_workout', 'set_workout_session', 'block_days', 'unblock_days', 'replan_weeks', 'change_plan_settings', 'link_activity']);

export interface ToolContext {
  userId: string;
  turn: number; // identifies the athlete message being answered
}

export async function executeCoachTool(db: DatabaseSchema, name: string, args: Record<string, any>, context: ToolContext): Promise<ToolOutcome> {
  const outcome = await runTool(db, name, args, context);
  if (!outcome.change || !PLAN_EDITS.has(name)) return outcome;
  const counted = rematchActivities(db);
  if (counted.length === 0) return outcome;
  return {
    result: {
      ...outcome.result,
      nowCountedTowardPlan: counted.map(({ activity, workout }) => ({ activityId: activity.id, activity: activity.name, workout: workout.title, date: workout.date })),
    },
    change: outcome.change,
    followUps: counted.map(({ activity, workout }) => ({ text: `${activity.name} now counts as ${workout.title}`, link: { tab: 'plan', date: workout.date } })),
  };
}

async function runTool(db: DatabaseSchema, name: string, args: Record<string, any>, { userId, turn }: ToolContext): Promise<ToolOutcome> {
  const confirmationKey = needsConfirmation(db, name, args);
  if (confirmationKey) {
    const pending = pendingConfirmations.get(db);
    const confirmed =
      pending?.key === confirmationKey && pending.turn !== turn && Date.now() - pending.at < CONFIRMATION_TTL_MS;
    if (!confirmed) {
      pendingConfirmations.set(db, { key: confirmationKey, turn, at: Date.now() });
      return {
        result: {
          status: 'confirmation_required',
          instruction: 'Nothing was changed. Ask the athlete to confirm in one short sentence, then call this tool again after they agree.',
        },
      };
    }
    pendingConfirmations.delete(db);
  }

  try {
    switch (name) {
      case 'create_goal': {
        const goal = createGoal(db, args as GoalInput);
        return {
          result: { goal },
          change: { text: `Added goal ${goal.title} (race on ${friendlyDate(goal.targetDate)})`, link: { tab: 'goals' } },
        };
      }
      case 'update_goal': {
        const { goalId, ...changes } = args;
        const goal = updateGoal(db, goalId, changes as GoalInput);
        return { result: { goal }, change: { text: `Updated goal ${goal.title}`, link: { tab: 'goals' } } };
      }
      case 'delete_goal': {
        const goal = deleteGoal(db, args.goalId);
        return { result: { deleted: goal.id }, change: { text: `Deleted goal ${goal.title}`, link: { tab: 'goals' } } };
      }
      case 'build_training_plan': {
        const build = startPlanBuild(userId, db, args.goalId, {
          customWeeks: args.weeks,
          focusNote: args.focusNote,
          fixedPeriods: args.fixedPeriods,
          settings: args.settings,
        });
        if (build.status === 'done') {
          const plan = db.trainingPlan!;
          return {
            result: { status: 'ready', title: plan.title, weeks: plan.weeks.length, settings: plan.blueprint?.settings, checks: plan.checks?.map(c => `${c.rule}: ${c.detail ?? ''}`) },
            change: { text: `Built ${plan.title}`, link: { tab: 'plan' } },
          };
        }
        return {
          result: {
            status: 'building',
            weeks: build.weeks,
            preferences: build.preferences,
            note: 'The plan is being built in the background and appears on the Plan tab in under a minute. It is not ready yet.',
          },
          change: { text: `Started building a ${build.weeks}-week plan for ${build.goalTitle}`, link: { tab: 'plan' } },
        };
      }
      case 'adjust_upcoming_weeks': {
        const latest = db.weeklyReviews?.[db.weeklyReviews.length - 1];
        const build = startPlanAdjustment(userId, db, {
          weeks: args.weeks,
          reason: String(args.reason || 'Adjust to how training went.'),
          review: latest ? `${latest.headline}. ${latest.summary} ${latest.nextWeek}` : undefined,
          volumeFactor: args.volumeFactor !== undefined ? Number(args.volumeFactor) : undefined,
        });
        if (build.status === 'done') {
          return { result: { status: 'done', label: build.label }, change: { text: build.label ?? 'Adjusted your plan', link: { tab: 'plan' } } };
        }
        return {
          result: { status: 'adjusting', label: build.label, note: 'The weeks are being rewritten in the background and update on the Plan tab in about half a minute.' },
          change: { text: build.label ?? 'Adjusting your plan', link: { tab: 'plan' } },
        };
      }
      case 'update_athlete_profile': {
        const athlete = updateAthleteProfile(db, args as ProfileChanges);
        const parts = [
          args.maxHeartRate !== undefined && `max HR ${athlete.maxHeartRate}`,
          args.restingHeartRate !== undefined && `resting HR ${athlete.restingHeartRate}`,
          args.thresholdPaceMinKm !== undefined && `threshold pace ${athlete.thresholdPaceMinKm} /km`,
        ].filter(Boolean);
        return {
          result: { athlete: { maxHeartRate: athlete.maxHeartRate, restingHeartRate: athlete.restingHeartRate, thresholdPaceMinKm: athlete.thresholdPaceMinKm } },
          change: { text: `Updated your profile: ${parts.join(', ')}` },
        };
      }
      case 'get_workouts': {
        const workouts = getWorkoutsInRange(db, args.startDate, args.endDate);
        return { result: { workouts: workouts.map(workoutSummary) } };
      }
      case 'update_workout': {
        const { workoutId, ...changes } = args;
        const workout = updateWorkout(db, workoutId, changes as WorkoutChanges);
        return {
          result: { workout: workoutSummary(workout) },
          change: { text: `${friendlyDate(workout.date)} is now ${describeWorkout(workout)}`, link: { tab: 'plan', date: workout.date } },
        };
      }
      case 'find_activities':
        return { result: await findActivitiesResult(db, args) };
      case 'get_run_analysis':
        return { result: await runAnalysisResult(db, args) };
      case 'get_climbed_peaks':
        return { result: await climbedPeaksResult(db, args) };
      case 'get_peaks_near':
        return { result: await peaksNearResult(db, args) };
      case 'move_workout': {
        const { moved, swappedWith } = moveWorkout(db, args.workoutId, args.newDate);
        const change: CoachAction = {
          text: swappedWith
            ? `Moved ${moved.title} to ${friendlyDate(moved.date)} and ${swappedWith.title} to ${friendlyDate(swappedWith.date)}`
            : `Moved ${moved.title} to ${friendlyDate(moved.date)}`,
          link: { tab: 'plan', date: moved.date },
        };
        return {
          result: { moved: workoutSummary(moved), swappedWith: swappedWith && workoutSummary(swappedWith) },
          change,
        };
      }
      case 'link_activity': {
        const link = linkActivity(db, Number(args.activityId), args.workoutId ? String(args.workoutId) : null);
        const date = link.activity.start_date_local.slice(0, 10);
        const text = link.workout
          ? `${link.activity.name} now counts as ${link.workout.title}${link.movedFrom ? `, moved from ${friendlyDate(link.movedFrom)}` : ''}`
          : `${link.activity.name} no longer counts toward the plan`;
        return {
          result: {
            activity: { id: link.activity.id, name: link.activity.name, date },
            countsAs: link.workout ? workoutSummary(link.workout) : null,
            previously: link.previous?.title,
            movedFrom: link.movedFrom,
            swappedWith: link.swappedWith && workoutSummary(link.swappedWith),
            comparison: link.workout?.compliance,
          },
          change: { text, link: { tab: 'plan', date } },
        };
      }
      case 'add_workout': {
        const workout = addWorkout(db, args as NewWorkout);
        return {
          result: { workout: workoutSummary(workout), planStartDate: db.trainingPlan?.startDate },
          change: { text: `Added ${describeWorkout(workout)} on ${friendlyDate(workout.date)}`, link: { tab: 'plan', date: workout.date } },
        };
      }
      case 'set_workout_session': {
        const workout = setWorkoutSession(db, args.workoutId, args.session);
        return {
          result: { workout: workoutSummary(workout) },
          change: { text: `${friendlyDate(workout.date)} is now ${describeWorkout(workout)}`, link: { tab: 'plan', date: workout.date } },
        };
      }
      case 'block_days': {
        const { period, weeks } = blockDays(db, args);
        const what = period.sport === 'Rest' ? 'blocked' : `set to ${period.sport === 'NordicSki' ? 'cross-country skiing' : period.sport.toLowerCase()}`;
        const range = period.startDate === period.endDate ? friendlyDate(period.startDate) : `${friendlyDate(period.startDate)} to ${friendlyDate(period.endDate)}`;
        return {
          result: { blocked: period, replannedWeeks: weeks, workouts: weekWorkouts(db, weeks) },
          change: { text: `${range} ${what}${db.trainingPlan?.blueprint ? `; week${weeks.length === 1 ? '' : 's'} ${weeks.join(', ')} re-planned` : ''}`, link: { tab: 'plan', date: period.startDate } },
        };
      }
      case 'unblock_days': {
        const { weeks } = unblockDays(db, args.startDate, args.endDate);
        return {
          result: { freedWeeks: weeks, workouts: weekWorkouts(db, weeks) },
          change: { text: `Freed ${friendlyDate(args.startDate)}${args.endDate !== args.startDate ? ` to ${friendlyDate(args.endDate)}` : ''} for training`, link: { tab: 'plan', date: args.startDate } },
        };
      }
      case 'replan_weeks': {
        const factor = args.volumeFactor !== undefined ? Number(args.volumeFactor) : 1;
        const weeks = replanPlanWeeks(db, args.startDate, args.endDate, factor);
        const amount = factor < 0.98 ? `, ${Math.round((1 - factor) * 100)}% lighter` : factor > 1.02 ? `, ${Math.round((factor - 1) * 100)}% more running` : '';
        return {
          result: { replannedWeeks: weeks, workouts: weekWorkouts(db, weeks) },
          change: { text: `Re-planned week${weeks.length === 1 ? '' : 's'} ${weeks.join(', ')}${amount}`, link: { tab: 'plan', date: args.startDate } },
        };
      }
      case 'change_plan_settings': {
        const { settings, weeks } = updatePlanSettings(db, args);
        const text = `${settings.runDays} runs a week, long run on ${WEEKDAY_NAMES[settings.longRunDay]}${settings.noRunDays.length ? `, no running on ${settings.noRunDays.map(d => WEEKDAY_NAMES[d]).join(' and ')}` : ''}, peak ${settings.peakWeeklyKm} km`;
        return {
          result: { settings, replannedWeeks: weeks.length },
          change: { text: `Plan now: ${text}`, link: { tab: 'plan' } },
        };
      }
      default:
        return { result: { error: `Unknown tool ${name}` } };
    }
  } catch (err: any) {
    // Returned to the model so it can explain or correct the request
    return { result: { error: err.message || String(err) } };
  }
}
