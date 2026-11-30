import { Router, Request, Response, json } from 'express';
import { getUserDatabase, updateUserDatabase, saveUserDatabase } from './db.js';
import {
  getStravaAuthUrl,
  syncStravaActivities,
  seedDemoStravaData,
  isSyncRunning,
  fetchRunDetail,
  needsDetail,
  RecordingUnavailable,
  fetchShoes,
  fetchMissingBestEfforts,
} from './strava.js';
import { SHOE_LIFE_KM, needsBestEfforts, personalBests, shoesStale } from './records.js';
import { AHEAD_DAYS, DEFAULT_WATCH_TARGETS, IntervalsKeyRejected, connectIntervals, disconnectIntervals, fetchAthlete, intervalsMaxHr, plannedEvents, pushPlan } from './intervals.js';
import { analyzeRun, isRun, workoutFor } from './runAnalysis.js';
import { executeWorkoutSwap, rematchActivities } from './engine.js';
import { runCoachTurn, CoachEvent } from './ai.js';
import {
  createGoal,
  updateAthleteProfile,
  takeUndoSnapshot,
  storeUndoSnapshot,
  undoCoachChanges,
  invalidateCoachUndo,
  blockDays,
  unblockDays,
  updatePlanSettings,
  linkActivity,
  linkOptions,
} from './actions.js';
import { startPlanBuild, startPlanAdjustment, reconcilePlanBuild, validatePlanSettings } from './planBuilds.js';
import { engineSupports, suggestPlan } from './planEngine.js';
import { latestReview } from './review.js';
import { estimateProfileFromActivities } from './zones.js';
import { LIMITS, LimitError, useAllowance, usageSummary } from './usage.js';
import { ChatMessage, PlannedWorkout } from './types.js';
import { MAX_AREA_TILES, SUMMIT_SPORTS, findClimbedPeaks, isTileKey, loadPeakTiles } from './peaks.js';
import { webhookState } from './stravaWebhook.js';
import { GarminKeyRejected, connectGarmin, disconnectGarmin, readiness, syncGarmin } from './garmin.js';
import { namingEnabled } from './autoName.js';
import { PhotoError, activitySummits, addSummitPhoto, isPhotoId, removeSummitPhoto } from './photos.js';
import { deletePhotoImages, loadPhotoImage } from './db.js';
import { planToICalendar } from './calendar.js';
import { predictRaces } from './prediction.js';
import { addSubscription, notificationSettings, pushPublicKey, removeSubscription, sendPush } from './push.js';
import { loadHistory, loadSummary, projectPlanLoad } from './load.js';
import { requireUser, createOAuthState } from './auth.js';

export const apiRouter = Router();

// Every API route requires a verified caller; see requireUser in auth.ts
apiRouter.use(requireUser);

function getReqUserId(res: Response): string {
  return res.locals.userId;
}

// Helper to determine accurate public base URL
function getAppBaseUrl(req: Request): string {
  const proto = req.get('x-forwarded-proto') || (req.secure ? 'https' : 'http');
  const fwdHost = req.get('x-forwarded-host');
  if (fwdHost && !fwdHost.includes('localhost') && !fwdHost.includes('0.0.0.0')) {
    return `${proto}://${fwdHost}`;
  }
  if (process.env.APP_URL && process.env.APP_URL.startsWith('http')) {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  const host = req.get('host') || 'localhost:3000';
  return `${proto}://${host}`;
}

// Opening the app catches up on Strava when the last sync is over an hour old (deployed, the server sleeps
// between uses and its timer doesn't run). Attempts are spaced out so a failing sync isn't retried on every poll.
const CATCH_UP_AFTER_MS = 60 * 60 * 1000;
const lastCatchUp = new Map<string, number>();

function catchUpWithStrava(userId: string, db: Awaited<ReturnType<typeof getUserDatabase>>) {
  const lastSync = db.lastSyncResult ? Date.parse(db.lastSyncResult.timestamp) : 0;
  const now = Date.now();
  if (!db.stravaAuth.isConnected || !db.athlete.autoSyncDaily || isSyncRunning(db)) return;
  if (now - lastSync < CATCH_UP_AFTER_MS || now - (lastCatchUp.get(userId) ?? 0) < CATCH_UP_AFTER_MS / 4) return;
  lastCatchUp.set(userId, now);
  void syncStravaActivities(db, { fullSync: false })
    .then(() => saveUserDatabase(userId, db))
    .catch(err => console.warn(`Catching up with Strava failed for user ${userId}:`, err?.message));
}

// Opening the app also reads Garmin again when the last read is a while ago, for last night's recovery
const GARMIN_CATCH_UP_MS = 2 * 60 * 60 * 1000;
const lastGarminCatchUp = new Map<string, number>();

function catchUpWithGarmin(userId: string, db: Awaited<ReturnType<typeof getUserDatabase>>) {
  const link = db.garmin;
  const now = Date.now();
  if (!link || link.keyRejected || now - Date.parse(link.lastSyncAt ?? '0') < GARMIN_CATCH_UP_MS) return;
  if (now - (lastGarminCatchUp.get(userId) ?? 0) < GARMIN_CATCH_UP_MS / 4) return;
  lastGarminCatchUp.set(userId, now);
  void syncGarmin(db)
    .catch(err => console.warn(`Catching up with Garmin failed for user ${userId}:`, err?.message))
    .finally(() => saveUserDatabase(userId, db));
}

// 1. App Status
apiRouter.get('/status', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  reconcilePlanBuild(userId, db);
  catchUpWithStrava(userId, db);
  catchUpWithGarmin(userId, db);
  const pendingSwaps = db.swapRecommendations.filter(s => s.status === 'pending');

  res.json({
    userId,
    athlete: db.athlete,
    strava: {
      isConnected: db.stravaAuth.isConnected,
      hasClientId: Boolean(db.stravaAuth.clientId || process.env.STRAVA_CLIENT_ID),
      hasClientSecret: Boolean(db.stravaAuth.clientSecret || process.env.STRAVA_CLIENT_SECRET),
      hasAccessToken: Boolean(db.stravaAuth.accessToken),
      connectedAt: db.stravaAuth.connectedAt,
      syncInProgress: isSyncRunning(db),
      webhook: { state: webhookState(), lastEventAt: db.lastStravaEventAt },
      naming: {
        enabled: namingEnabled(db),
        // Connections made before the app asked for write access don't say what they allow
        needsPermission: Boolean(db.activityNaming?.needsPermission) || !db.stravaAuth.scope?.split(',').includes('activity:write'),
      },
    },
    activitiesCount: db.activities.length,
    goalsCount: db.goals.length,
    hasPlan: Boolean(db.trainingPlan),
    pendingSwapsCount: pendingSwaps.length,
    planBuild: db.planBuild,
    usage: usageSummary(db, userId),
    lastSync: db.lastSyncResult,
    garmin: db.garmin ? { connected: true, keyRejected: Boolean(db.garmin.keyRejected), readiness: readiness(db) } : { connected: false },
  });
});

// 2. Strava OAuth URL generator
apiRouter.get('/auth/url', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const clientId = process.env.STRAVA_CLIENT_ID || db.stravaAuth.clientId;

  if (!clientId) {
    return res.status(400).json({
      error: 'Strava Client ID is not configured. Please enter your credentials in Settings or configure STRAVA_CLIENT_ID.',
    });
  }

  const baseUrl = getAppBaseUrl(req);
  const redirectUri = (req.query.redirect_uri as string) || `${baseUrl}/auth/callback`;
  const authUrl = getStravaAuthUrl(clientId, redirectUri, createOAuthState(userId));

  res.json({ url: authUrl, redirectUri });
});


// 3. Save Strava Client credentials & Manual Access Token
apiRouter.post('/strava/config', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const { clientId, clientSecret, accessToken } = req.body;

  let athleteInfo = null;

  if (accessToken) {
    try {
      const athleteRes = await fetch('https://www.strava.com/api/v3/athlete', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (athleteRes.ok) {
        athleteInfo = await athleteRes.json();
      } else {
        return res.status(400).json({ error: 'Provided Access Token was rejected by Strava API.' });
      }
    } catch (e: any) {
      return res.status(400).json({ error: `Could not verify token: ${e.message}` });
    }
  }

  const db = await updateUserDatabase(userId, data => {
    if (clientId !== undefined) data.stravaAuth.clientId = clientId.trim();
    if (clientSecret !== undefined) data.stravaAuth.clientSecret = clientSecret.trim();

    if (accessToken) {
      data.stravaAuth.accessToken = accessToken.trim();
      data.stravaAuth.isConnected = true;
      data.stravaAuth.connectedAt = new Date().toISOString();

      if (athleteInfo) {
        if (athleteInfo.id) data.athlete.stravaAthleteId = athleteInfo.id;
        if (athleteInfo.firstname) data.athlete.firstname = athleteInfo.firstname;
        if (athleteInfo.lastname) data.athlete.lastname = athleteInfo.lastname;
        if (athleteInfo.city) data.athlete.city = athleteInfo.city;
        if (athleteInfo.country) data.athlete.country = athleteInfo.country;
      }
    }
  });

  if (accessToken && athleteInfo) {
    // Started before responding so the status endpoint reports it as running
    syncStravaActivities(db, { fullSync: false })
      .then(() => saveUserDatabase(userId, db))
      .catch(err => console.error('Background sync after manual token config error:', err));
  }

  res.json({
    success: true,
    message: athleteInfo
      ? `Connected to Strava as ${athleteInfo.firstname} ${athleteInfo.lastname}!`
      : 'Strava configuration updated.',
    isConnected: db.stravaAuth.isConnected,
    athlete: athleteInfo,
  });
});

// 4. Trigger sync (full or incremental)
apiRouter.post('/strava/sync', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const { fullSync } = req.body;
  const db = await getUserDatabase(userId);

  if (!db.stravaAuth.accessToken) {
    return res.status(400).json({
      error: 'Strava is not connected. Connect your Strava account first.',
    });
  }

  try {
    const result = await syncStravaActivities(db, { fullSync: Boolean(fullSync) });
    if (result.newAdded > 0) invalidateCoachUndo(db);
    saveUserDatabase(userId, db);
    res.json(result);
  } catch (err: any) {
    console.error(`Strava sync error for user ${userId}:`, err);
    res.status(500).json({ error: err.message || 'Failed to sync with Strava' });
  }
});

// 5. Clear activities
apiRouter.post('/activities/clear', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  await updateUserDatabase(userId, db => {
    invalidateCoachUndo(db);
    db.activities = [];
    if (db.trainingPlan) {
      for (const week of db.trainingPlan.weeks) {
        for (const wkt of week.workouts) {
          if (wkt.status === 'completed') {
            wkt.status = 'planned';
            wkt.matchedActivityId = undefined;
            wkt.matchedActivityIds = undefined;
            wkt.compliance = undefined;
          }
        }
      }
    }
    db.swapRecommendations = [];
    if (db.lastSyncResult) {
      db.lastSyncResult = undefined;
    }
  });
  res.json({ success: true, message: 'All activities cleared successfully.' });
});

// 6. Reset user app to empty clean state
apiRouter.post('/reset', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const photos = (await getUserDatabase(userId)).summitPhotos ?? [];
  await Promise.all(photos.map(p => deletePhotoImages(userId, p.id).catch(() => undefined)));
  await updateUserDatabase(userId, db => {
    db.summitPhotos = undefined;
    db.activities = [];
    db.goals = [];
    db.trainingPlan = null;
    db.swapRecommendations = [];
    db.chatMessages = [];
    db.lastSyncResult = undefined;
    db.coachUndo = undefined;
    if (db.planBuild?.status !== 'running') db.planBuild = undefined;
    if (db.athlete && !db.athlete.stravaAthleteId) {
      db.athlete.firstname = '';
      db.athlete.lastname = '';
    }
  });
  res.json({ success: true, message: 'Account reset to completely clean, empty state.' });
});

// Naming new activities on Strava (see autoName.ts)
apiRouter.put('/strava/naming', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Pass enabled: true or false.' });
  const db = await updateUserDatabase(userId, data => {
    data.activityNaming = { ...data.activityNaming, enabled: req.body.enabled };
  });
  res.json({ enabled: namingEnabled(db) });
});

// 7. Disconnect Strava
apiRouter.post('/strava/disconnect', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  await updateUserDatabase(userId, db => {
    db.stravaAuth.isConnected = false;
    db.stravaAuth.accessToken = undefined;
    db.stravaAuth.refreshToken = undefined;
    db.stravaAuth.expiresAt = undefined;
  });
  res.json({ success: true, message: 'Disconnected from Strava.' });
});

// 8. Get activities
apiRouter.get('/activities', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const limit = Math.min(Number(req.query.limit) || 100, 5000);
  const offset = Number(req.query.offset) || 0;
  const sport = req.query.sport as string;

  let list = [...db.activities].sort(
    (a, b) => new Date(b.start_date_local).getTime() - new Date(a.start_date_local).getTime()
  );

  if (sport) {
    list = list.filter(a => a.type.toLowerCase() === sport.toLowerCase());
  }

  const total = list.length;
  const paged = list.slice(offset, offset + limit);

  const totalKm = Number((list.reduce((acc, a) => acc + (a.distance / 1000), 0)).toFixed(1));
  const totalHours = Number((list.reduce((acc, a) => acc + (a.moving_time / 3600), 0)).toFixed(1));
  const totalElevation = Math.round(list.reduce((acc, a) => acc + a.total_elevation_gain, 0));

  res.json({
    // Routes and recordings are large; the map and the analysis endpoint send them when needed
    activities: paged.map(({ summary_polyline, detail, ...activity }) => activity),
    total,
    summary: { totalKm, totalHours, totalElevation },
  });
});

// One run against its planned workout. The recording is fetched from Strava the first time.
apiRouter.get('/activities/:id/analysis', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const activity = db.activities.find(a => String(a.id) === String(req.params.id));
  if (!activity) return res.status(404).json({ error: 'Activity not found.' });
  if (!isRun(activity)) return res.json({ status: 'not_a_run' });

  if (needsDetail(activity)) {
    if (!db.stravaAuth.accessToken) return res.json({ status: 'not_connected' });
    try {
      activity.detail = await fetchRunDetail(db, activity);
      saveUserDatabase(userId, db);
    } catch (err: any) {
      if (err instanceof RecordingUnavailable) return res.json({ status: 'unavailable', message: err.message });
      console.warn(`Recording of activity ${activity.id} could not be fetched:`, err?.message);
      return res.status(502).json({ error: 'The recording could not be loaded from Strava.' });
    }
  }
  const detail = activity.detail!;
  if (!detail.hasStream) return res.json({ status: 'no_recording' });
  res.json({
    status: 'ready',
    analysis: analyzeRun(activity, workoutFor(db.trainingPlan, activity), db.athlete),
    recording: { t: detail.t, d: detail.d, v: detail.v, hr: detail.hr },
  });
});

// The planned workouts an activity could count toward: those of its sport in its plan week
apiRouter.get('/activities/:id/workout', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const activity = db.activities.find(a => String(a.id) === String(req.params.id));
  if (!activity) return res.status(404).json({ error: 'Activity not found.' });
  const { workouts, inPlan } = linkOptions(db, activity.id);
  const date = activity.start_date_local.slice(0, 10);
  res.json({
    inPlan,
    current: activity.matchedWorkoutId ?? null,
    chosen: Boolean(activity.matchLocked),
    options: workouts.map(w => {
      const others = db.activities.filter(a => a.id !== activity.id && a.matchedWorkoutId === w.id);
      return { id: w.id, title: w.title, date: w.date, status: w.status, countsOtherActivity: others.some(a => a.start_date_local.slice(0, 10) !== date) };
    }),
  });
});

// The athlete says which planned workout an activity was ({workoutId}), or none ({workoutId: null})
apiRouter.put('/activities/:id/workout', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const workoutId = req.body?.workoutId;
  if (workoutId !== null && typeof workoutId !== 'string') return res.status(400).json({ error: 'Say which workout, or null for none.' });
  try {
    invalidateCoachUndo(db);
    const link = linkActivity(db, Number(req.params.id), workoutId);
    rematchActivities(db);
    saveUserDatabase(userId, db);
    res.json({ workout: link.workout ?? null, movedFrom: link.movedFrom ?? null });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// The athlete's check-in after a session: perceived effort, how they felt, a note
const FEELINGS = ['great', 'good', 'ok', 'tired', 'exhausted'];

apiRouter.put('/activities/:id/feedback', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const activity = db.activities.find(a => String(a.id) === String(req.params.id));
  if (!activity) return res.status(404).json({ error: 'Activity not found.' });

  const { effort, feeling, note } = req.body ?? {};
  if (effort !== undefined && effort !== null && !(Number.isInteger(effort) && effort >= 1 && effort <= 10)) {
    return res.status(400).json({ error: 'Effort must be a whole number from 1 to 10.' });
  }
  if (feeling !== undefined && feeling !== null && !FEELINGS.includes(feeling)) {
    return res.status(400).json({ error: 'Unknown feeling.' });
  }
  const text = typeof note === 'string' ? note.trim().slice(0, 500) : '';
  activity.feedback =
    effort || feeling || text
      ? { ...(effort ? { effort } : {}), ...(feeling ? { feeling } : {}), ...(text ? { note: text } : {}), updatedAt: new Date().toISOString() }
      : undefined;
  saveUserDatabase(userId, db);
  res.json({ feedback: activity.feedback ?? null });
});

// 9. Goals CRUD
apiRouter.get('/goals', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  res.json(db.goals);
});

apiRouter.post('/goals', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  try {
    const db = await getUserDatabase(userId);
    const goal = createGoal(db, req.body);
    invalidateCoachUndo(db);
    saveUserDatabase(userId, db);
    res.json(goal);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.delete('/goals/:id', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const { id } = req.params;
  await updateUserDatabase(userId, db => {
    db.goals = db.goals.filter(g => g.id !== id);
    invalidateCoachUndo(db);
  });
  res.json({ success: true });
});

// 10. Training Plan
apiRouter.get('/plan', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  res.json(db.trainingPlan);
});

// Fitness, fatigue and form: the last 120 days, and the plan's projection up to its last day
apiRouter.get('/fitness', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  const plan = db.trainingPlan;
  const goal = plan ? db.goals.find(g => g.id === plan.goalId) : undefined;
  const projection = plan ? projectPlanLoad(db, plan) : [];
  const raceDay = goal ? projection.find(p => p.date === goal.targetDate) : undefined;
  res.json({
    history: loadHistory(db, 120),
    projection,
    summary: loadSummary(db),
    raceDay: raceDay && goal ? { date: raceDay.date, title: goal.title, fitness: raceDay.ctl, form: raceDay.tsb } : null,
  });
});

// Race-time predictions from recent runs (see prediction.ts)
apiRouter.get('/prediction', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  // Strava's race tags were not stored for activities imported earlier; one full sync fetches them
  const missingTags = db.activities.some(a => isRun(a) && a.workout_type === undefined);
  if (missingTags && !db.tagsBackfilledAt && db.stravaAuth.isConnected && !isSyncRunning(db)) {
    db.tagsBackfilledAt = new Date().toISOString();
    void syncStravaActivities(db, { fullSync: true })
      .then(() => saveUserDatabase(userId, db))
      .catch(err => console.warn(`Fetching race tags failed for user ${userId}:`, err?.message));
  }
  res.json({ ...predictRaces(db), thresholdSetting: db.athlete.thresholdPaceMinKm, profileSetByAthlete: Boolean(db.athlete.profileUpdatedAt) });
});

// Last week in review; written by Gemini the first time it is asked for
apiRouter.get('/review/latest', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  try {
    const review = await latestReview(db, userId);
    if (review) saveUserDatabase(userId, db);
    res.json({ review });
  } catch (err: any) {
    if (err instanceof LimitError) return res.status(429).json({ error: err.message });
    console.error('Weekly review failed:', err);
    res.status(502).json({ error: 'The weekly review could not be written right now.' });
  }
});

// Rewrites the next weeks of the plan from how training went (background job, like a plan build)
apiRouter.post('/plan/adjust', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const { weeks, reason, review } = req.body ?? {};
  try {
    invalidateCoachUndo(db);
    const build = startPlanAdjustment(userId, db, {
      weeks: Number(weeks) || 3,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : 'Adjust to how training went.',
      review: typeof review === 'string' ? review.slice(0, 1500) : undefined,
    });
    res.status(202).json(build);
  } catch (err: any) {
    res.status(err instanceof LimitError ? 429 : 400).json({ error: err.message || 'Could not adjust the plan.' });
  }
});

// The plan as a calendar file (.ics) to import into Google, Apple or Outlook calendars
apiRouter.get('/plan/calendar.ics', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  if (!db.trainingPlan) return res.status(404).json({ error: 'There is no plan yet.' });
  res.type('text/calendar; charset=utf-8');
  res.attachment('training-plan.ics');
  res.send(planToICalendar(db.trainingPlan));
});

// What the plan engine would plan for a goal: runs a week, long-run day and peak volume from the athlete's
// history, the plan's weeks and whether the chosen peak can be reached
apiRouter.get('/plan/suggestion', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  const goal = db.goals.find(g => g.id === req.query.goalId);
  if (!goal) return res.status(404).json({ error: 'Goal not found.' });
  if (!engineSupports(goal)) return res.json({ engine: false });
  if (goal.targetDate < new Date().toISOString().slice(0, 10)) return res.json({ engine: true, racePassed: true });
  let settings;
  try {
    settings = req.query.settings ? validatePlanSettings(JSON.parse(String(req.query.settings))) : undefined;
  } catch {
    return res.status(400).json({ error: 'settings must be JSON.' });
  }
  res.json({ engine: true, ...suggestPlan(db, goal, settings ? { settings } : {}) });
});

apiRouter.post('/plan/generate', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const { goalId, customWeeks, focusNote, fixedPeriods, settings } = req.body;
  const db = await getUserDatabase(userId);

  try {
    invalidateCoachUndo(db);
    const build = startPlanBuild(userId, db, goalId, {
      customWeeks: Number(customWeeks) || undefined,
      focusNote: typeof focusNote === 'string' ? focusNote : undefined,
      fixedPeriods,
      settings,
    });
    res.status(202).json(build);
  } catch (err: any) {
    res.status(err instanceof LimitError ? 429 : 400).json({ error: err.message || 'Could not start building the plan.' });
  }
});

// Days away or in another sport, at any time: the weeks around them are planned again
apiRouter.post('/plan/blocks', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  try {
    invalidateCoachUndo(db);
    const result = blockDays(db, req.body);
    rematchActivities(db);
    saveUserDatabase(userId, db);
    res.json({ ...result, plan: db.trainingPlan });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.delete('/plan/blocks', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  try {
    invalidateCoachUndo(db);
    const result = unblockDays(db, req.body?.startDate, req.body?.endDate);
    rematchActivities(db);
    saveUserDatabase(userId, db);
    res.json({ ...result, plan: db.trainingPlan });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Runs a week, long-run day, days without running and peak volume, for the rest of the plan
apiRouter.put('/plan/settings', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  try {
    invalidateCoachUndo(db);
    const result = updatePlanSettings(db, validatePlanSettings(req.body));
    rematchActivities(db);
    saveUserDatabase(userId, db);
    res.json({ ...result, plan: db.trainingPlan });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.post('/plan/workout/update', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const { workoutId, status, notes } = req.body;
  const db = await getUserDatabase(userId);

  if (!db.trainingPlan) {
    return res.status(404).json({ error: 'No active training plan.' });
  }

  let found: PlannedWorkout | null = null;
  for (const week of db.trainingPlan.weeks) {
    for (const wkt of week.workouts) {
      if (wkt.id === workoutId) {
        if (status) wkt.status = status;
        if (notes !== undefined) wkt.coachNotes = notes;
        found = wkt;
        break;
      }
    }
    if (found) break;
  }

  if (!found) {
    return res.status(404).json({ error: 'Workout not found.' });
  }

  invalidateCoachUndo(db);
  saveUserDatabase(userId, db);
  res.json(found);
});

// 11. Day Swaps
apiRouter.get('/swaps', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  res.json(db.swapRecommendations);
});

apiRouter.post('/swaps/:id/accept', async (req: Request<{ id: string }>, res: Response) => {
  const userId = getReqUserId(res);
  const { id } = req.params;
  const db = await getUserDatabase(userId);
  const result = executeWorkoutSwap(db, id);

  if (!result.success) {
    return res.status(400).json(result);
  }

  invalidateCoachUndo(db);
  saveUserDatabase(userId, db);
  res.json(result);
});

apiRouter.post('/swaps/:id/dismiss', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const { id } = req.params;
  await updateUserDatabase(userId, db => {
    const swap = db.swapRecommendations.find(s => s.id === id);
    if (swap) swap.status = 'dismissed';
  });
  res.json({ success: true });
});

// 12. AI Coach Chat

// Coach replies being written, per user. One at a time: a message sent again after a dropped connection
// would otherwise start a second reply to the same question. A reply older than this is taken as lost.
const coachTurns = new Map<string, number>();
const COACH_TURN_MAX_MS = 5 * 60_000;
const coachReplying = (userId: string) => Date.now() - (coachTurns.get(userId) ?? 0) < COACH_TURN_MAX_MS;

apiRouter.get('/chat/messages', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  // The app keeps checking while a reply it lost the connection to is still being written
  if (coachReplying(userId)) res.setHeader('X-Coach-Replying', '1');
  res.json(db.chatMessages);
});

// The reply streams as newline-delimited JSON events: {type:'text'|'reset'|'action'} while the coach works,
// then {type:'done', message} with the saved assistant message.
apiRouter.post('/chat', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const { message } = req.body;
  if (!message || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'Message is required.' });
  }
  if (message.length > LIMITS.maxMessageChars) {
    return res.status(400).json({ error: `Messages can be at most ${LIMITS.maxMessageChars} characters.` });
  }

  if (coachReplying(userId)) {
    return res.status(409).json({ error: 'The coach is still answering your last message.', code: 'coach_busy' });
  }
  const db = await getUserDatabase(userId);
  try {
    useAllowance(db, userId, 'chat');
  } catch (err: any) {
    return res.status(429).json({ error: err.message });
  }
  const turnStart = Date.now();
  coachTurns.set(userId, turnStart);
  const history = db.chatMessages.slice(-12);

  const userMsg: ChatMessage = {
    id: `msg-${Date.now()}-user`,
    role: 'user',
    text: message.trim(),
    timestamp: new Date().toISOString(),
  };
  db.chatMessages.push(userMsg);
  // Saved right away, so the message survives an interrupted request
  saveUserDatabase(userId, db);

  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();
  // If the athlete leaves, the turn still completes and is saved; only the stream stops
  const send = (event: CoachEvent | { type: 'done'; message: ChatMessage }) => {
    if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
  };

  const snapshot = takeUndoSnapshot(db);
  let assistantMsg: ChatMessage;
  try {
    const result = await runCoachTurn(db, userId, history, userMsg.text, send);
    assistantMsg = {
      id: `msg-${Date.now()}-coach`,
      role: 'assistant',
      text: result.reply,
      timestamp: new Date().toISOString(),
      ...(result.actions.length > 0 && { actions: result.actions, undoable: true }),
    };
    if (result.actions.length > 0) storeUndoSnapshot(db, assistantMsg.id, snapshot);
    db.chatMessages.push(assistantMsg);
    saveUserDatabase(userId, db);
  } finally {
    if (coachTurns.get(userId) === turnStart) coachTurns.delete(userId);
  }

  send({ type: 'done', message: assistantMsg });
  res.end();
});

apiRouter.post('/chat/:id/undo', async (req: Request<{ id: string }>, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  try {
    undoCoachChanges(db, req.params.id);
    saveUserDatabase(userId, db);
    res.json({ success: true });
  } catch (err: any) {
    res.status(409).json({ error: err.message });
  }
});

apiRouter.delete('/chat', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  await updateUserDatabase(userId, db => {
    db.chatMessages = [];
  });
  res.json({ success: true });
});

// 13. Athlete profile (heart rate and pace zones)
apiRouter.post('/athlete', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const { maxHeartRate, restingHeartRate, thresholdPaceMinKm, autoSyncDaily } = req.body;
  try {
    updateAthleteProfile(db, { maxHeartRate, restingHeartRate, thresholdPaceMinKm });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
  if (autoSyncDaily !== undefined) db.athlete.autoSyncDaily = Boolean(autoSyncDaily);
  invalidateCoachUndo(db);
  saveUserDatabase(userId, db);
  res.json(db.athlete);
});

apiRouter.get('/athlete/estimate', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  res.json(estimateProfileFromActivities(db.activities));
});

// Push notifications: this device's subscription, which notifications to send and when
apiRouter.get('/notifications', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  res.json({
    publicKey: pushPublicKey(),
    settings: notificationSettings(db),
    devices: (db.pushSubscriptions ?? []).map(s => ({ endpoint: s.endpoint, device: s.device, createdAt: s.createdAt })),
    timezone: db.athlete.timezone,
  });
});

const validTimezone = (tz: unknown): tz is string => {
  if (typeof tz !== 'string' || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

apiRouter.post('/notifications/subscribe', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  if (!pushPublicKey()) return res.status(503).json({ error: 'Notifications are not set up on this server.' });
  try {
    addSubscription(db, req.body?.subscription, typeof req.body?.device === 'string' ? req.body.device : undefined);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
  if (validTimezone(req.body?.timezone)) db.athlete.timezone = req.body.timezone;
  saveUserDatabase(userId, db);
  res.json({ settings: notificationSettings(db) });
});

apiRouter.post('/notifications/unsubscribe', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  if (typeof req.body?.endpoint === 'string') removeSubscription(db, req.body.endpoint);
  saveUserDatabase(userId, db);
  res.json({ success: true });
});

apiRouter.put('/notifications/settings', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const current = notificationSettings(db);
  const { dailyWorkout, weeklyReview, checkIn, hour } = req.body ?? {};
  if (hour !== undefined && !(Number.isInteger(hour) && hour >= 5 && hour <= 11)) {
    return res.status(400).json({ error: 'Pick an hour from 5 to 11.' });
  }
  db.notificationSettings = {
    dailyWorkout: typeof dailyWorkout === 'boolean' ? dailyWorkout : current.dailyWorkout,
    weeklyReview: typeof weeklyReview === 'boolean' ? weeklyReview : current.weeklyReview,
    checkIn: typeof checkIn === 'boolean' ? checkIn : current.checkIn,
    hour: hour ?? current.hour,
  };
  saveUserDatabase(userId, db);
  res.json({ settings: db.notificationSettings });
});

// A device that failed to turn on notifications says why, so the cause shows up in the server logs
apiRouter.post('/notifications/problem', async (req: Request, res: Response) => {
  const text = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').slice(0, 300);
  console.warn(
    `Notification setup failed for user ${getReqUserId(res)} on ${text(req.body?.device)} (${text(req.get('user-agent'))}): ` +
      `${text(req.body?.step)}: ${text(req.body?.detail)}`
  );
  res.status(204).end();
});

apiRouter.post('/notifications/test', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const settings = notificationSettings(db);
  const result = await sendPush(db, {
    title: 'Notifications are on',
    body: settings.dailyWorkout ? `You'll get the day's workout at ${settings.hour}:00.` : 'This is how Aegis reaches you.',
    url: '/settings',
    tag: 'test',
  });
  saveUserDatabase(userId, db);
  res.json(result);
});

// 14b. Personal bests and shoe mileage (see records.ts)
const checkingBestEfforts = new Set<string>();

apiRouter.get('/records', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const connected = db.stravaAuth.isConnected && Boolean(db.stravaAuth.accessToken);

  if (connected && shoesStale(db)) {
    try {
      db.shoes = { fetchedAt: new Date().toISOString(), items: await fetchShoes(db) };
      saveUserDatabase(userId, db);
    } catch (err: any) {
      console.warn(`Shoes could not be fetched for user ${userId}:`, err?.message);
    }
  }

  // Older runs are checked in the background, a batch per visit, within Strava's request limits
  const runs = db.activities.filter(a => isRun(a) && a.distance >= 1000);
  const unchecked = runs.filter(needsBestEfforts).length;
  if (connected && unchecked > 0 && !checkingBestEfforts.has(userId)) {
    checkingBestEfforts.add(userId);
    fetchMissingBestEfforts(db)
      .then(fetched => {
        if (fetched > 0) return saveUserDatabase(userId, db);
      })
      .catch(err => console.warn(`Best efforts could not be fetched for user ${userId}:`, err?.message))
      .finally(() => checkingBestEfforts.delete(userId));
  }

  const shoes = (db.shoes?.items ?? [])
    .filter(s => !s.retired)
    .sort((a, b) => Number(b.primary) - Number(a.primary) || b.meters - a.meters)
    .map(s => ({ id: s.id, name: s.name, km: Math.round(s.meters / 1000), primary: s.primary }));
  res.json({
    bests: personalBests(db.activities),
    progress: { checked: runs.length - unchecked, total: runs.length },
    shoes: {
      status: !connected ? 'not_connected' : db.shoes?.items === null ? 'needs_permission' : db.shoes ? 'ok' : 'unavailable',
      items: shoes,
      lifeKm: SHOE_LIFE_KM,
    },
  });
});

// 14c. Garmin watch through intervals.icu (see intervals.ts). The API key never leaves the server.
function intervalsStatus(db: Awaited<ReturnType<typeof getUserDatabase>>) {
  const link = db.intervals;
  if (!link) return { connected: false, aheadDays: AHEAD_DAYS };
  return {
    connected: true,
    aheadDays: AHEAD_DAYS,
    athleteName: link.athleteName,
    garminUpload: link.garminUpload,
    keyRejected: Boolean(link.keyRejected),
    lastPush: link.lastPush,
    upcoming: plannedEvents(db).length,
    targets: link.targets ?? DEFAULT_WATCH_TARGETS,
  };
}

apiRouter.get('/intervals', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  // Whether Garmin upload is on can change on intervals.icu at any time
  if (db.intervals && !db.intervals.keyRejected) {
    try {
      const athlete = await fetchAthlete(db.intervals.apiKey);
      db.intervals.garminUpload = athlete.icu_garmin_upload_workouts;
      db.intervals.athleteName = athlete.name;
      db.intervals.maxHr = intervalsMaxHr(athlete);
    } catch (err) {
      if (err instanceof IntervalsKeyRejected) db.intervals.keyRejected = true;
    }
    saveUserDatabase(userId, db);
  }
  res.json(intervalsStatus(db));
});

apiRouter.post('/intervals', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  if (!/^[A-Za-z0-9]{8,100}$/.test(apiKey)) return res.status(400).json({ error: 'Paste the API key from intervals.icu → Settings → Developer Settings.' });
  const db = await getUserDatabase(userId);
  try {
    await connectIntervals(db, apiKey);
  } catch (err: any) {
    if (err instanceof IntervalsKeyRejected) return res.status(400).json({ error: 'intervals.icu did not accept this API key.' });
    console.warn(`Connecting intervals.icu failed for user ${userId}:`, err?.message);
    return res.status(502).json({ error: 'intervals.icu could not be reached. Try again in a moment.' });
  }
  saveUserDatabase(userId, db);
  res.json(intervalsStatus(db));
});

// Heart rate or pace on the watch (see intervals.ts); the coming runs are sent again with the new targets
apiRouter.put('/intervals/targets', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const targets = req.body?.targets;
  if (!['mixed', 'heart_rate', 'pace'].includes(targets)) return res.status(400).json({ error: 'Choose heart rate, mixed or pace.' });
  const db = await getUserDatabase(userId);
  if (!db.intervals) return res.status(400).json({ error: 'intervals.icu is not connected.' });
  db.intervals.targets = targets;
  try {
    await pushPlan(db);
  } catch (err: any) {
    console.warn(`Sending workouts to intervals.icu failed for user ${userId}:`, err?.message);
  }
  saveUserDatabase(userId, db);
  res.json(intervalsStatus(db));
});

apiRouter.post('/intervals/sync', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  if (!db.intervals) return res.status(400).json({ error: 'intervals.icu is not connected.' });
  try {
    await pushPlan(db);
  } catch (err: any) {
    console.warn(`Sending workouts to intervals.icu failed for user ${userId}:`, err?.message);
  }
  saveUserDatabase(userId, db);
  res.json(intervalsStatus(db));
});

apiRouter.delete('/intervals', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  await disconnectIntervals(db);
  saveUserDatabase(userId, db);
  res.json(intervalsStatus(db));
});

// 14d. Garmin Connect data through Garmin's Personal API (see garmin.ts). The key never leaves the server.
function garminStatus(db: Awaited<ReturnType<typeof getUserDatabase>>) {
  const link = db.garmin;
  if (!link) return { connected: false };
  return {
    connected: true,
    connectedAt: link.connectedAt,
    keyRejected: Boolean(link.keyRejected),
    lastSyncAt: link.lastSyncAt,
    lastError: link.lastError,
    readiness: readiness(db),
    lastNight: link.days[0],
    linkedActivities: link.activities.filter(a => a.stravaId !== undefined).length,
    garminActivities: link.activities.length,
    heartRates: link.heartRates,
    profile: { maxHeartRate: db.athlete.maxHeartRate, restingHeartRate: db.athlete.restingHeartRate },
  };
}

apiRouter.get('/garmin', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  res.json(garminStatus(db));
});

apiRouter.post('/garmin', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  if (!/^\S{16,4096}$/.test(apiKey)) return res.status(400).json({ error: 'Paste the personal API key you created in Garmin Connect.' });
  const db = await getUserDatabase(userId);
  try {
    await connectGarmin(db, apiKey);
  } catch (err: any) {
    if (err instanceof GarminKeyRejected) return res.status(400).json({ error: 'Garmin did not accept this API key.' });
    console.warn(`Connecting Garmin failed for user ${userId}:`, err?.message);
    return res.status(502).json({ error: 'Garmin could not be reached. Try again in a moment.' });
  }
  rematchActivities(db);
  saveUserDatabase(userId, db);
  res.json(garminStatus(db));
});

apiRouter.post('/garmin/sync', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  if (!db.garmin) return res.status(400).json({ error: 'Garmin is not connected.' });
  try {
    await syncGarmin(db, new Date(), { days: 7 });
    rematchActivities(db);
  } catch (err: any) {
    console.warn(`Garmin sync failed for user ${userId}:`, err?.message);
  }
  saveUserDatabase(userId, db);
  res.json(garminStatus(db));
});

// Garmin's max and resting heart rate into the athlete's profile, so zones and plan targets follow them
apiRouter.post('/garmin/heart-rates', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const rates = db.garmin?.heartRates;
  if (!rates?.max && !rates?.resting) return res.status(400).json({ error: 'Garmin has no heart rates for you yet.' });
  try {
    invalidateCoachUndo(db);
    updateAthleteProfile(db, { maxHeartRate: rates.max, restingHeartRate: rates.resting });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
  saveUserDatabase(userId, db);
  res.json(garminStatus(db));
});

// Nights and mornings for the sleep page, oldest first
apiRouter.get('/garmin/recovery', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  const link = db.garmin;
  if (!link) return res.json({ connected: false, days: [] });
  res.json({
    connected: true,
    keyRejected: Boolean(link.keyRejected),
    lastSyncAt: link.lastSyncAt,
    readiness: readiness(db),
    days: [...link.days].reverse().map(({ sleepFetched, ...day }) => day),
  });
});

// What Garmin's endpoints answered last time (structure and first values), for troubleshooting
apiRouter.get('/garmin/samples', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  res.json(db.garmin?.samples ?? {});
});

apiRouter.delete('/garmin', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  disconnectGarmin(db);
  saveUserDatabase(userId, db);
  res.json(garminStatus(db));
});

// 15. Map: routes for the heatmap and climbed summits
apiRouter.get('/map/tracks', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);

  // Activities imported before routes were stored get them through one full sync
  const missingRoutes = db.activities.filter(a => a.summary_polyline === undefined).length;
  if (missingRoutes > 0 && !db.routesBackfilledAt && db.stravaAuth.isConnected && !isSyncRunning(db)) {
    void syncStravaActivities(db, { fullSync: true })
      .then(() => {
        db.routesBackfilledAt = new Date().toISOString();
        return saveUserDatabase(userId, db);
      })
      .catch(err => console.warn(`Fetching routes failed for user ${userId}:`, err?.message));
  }

  res.json({
    tracks: db.activities
      .filter(a => a.summary_polyline)
      .map(a => ({
        id: a.id,
        name: a.name,
        sport: a.sport_type || a.type,
        date: a.start_date_local.slice(0, 10),
        distance: a.distance,
        polyline: a.summary_polyline,
      })),
    loadingRoutes: missingRoutes > 0 && isSyncRunning(db),
  });
});

apiRouter.get('/peaks/climbed', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  try {
    res.json({ ...(await findClimbedPeaks(db)), photos: db.summitPhotos ?? [] });
  } catch (err: any) {
    console.error('Finding climbed peaks failed:', err);
    res.status(502).json({ error: 'Summits could not be loaded from OpenStreetMap. Please try again later.' });
  }
});

// Summits in map tiles (see peaks.ts), for showing the ones not climbed yet
apiRouter.get('/peaks/tiles', async (req: Request, res: Response) => {
  const keys = String(req.query.keys || '').split(',').filter(Boolean);
  if (keys.length === 0 || keys.length > MAX_AREA_TILES || !keys.every(isTileKey)) {
    return res.status(400).json({ error: `Pass 1 to ${MAX_AREA_TILES} tile keys.` });
  }
  const { tiles, failed, loading } = await loadPeakTiles(keys);
  res.json({ tiles: Object.fromEntries(tiles), failed, loading });
});

// ---------- Summit selfies (see photos.ts) ----------

// An activity's route for its map, with the summits it reached and the selfies taken on them
apiRouter.get('/activities/:id/summits', async (req: Request, res: Response) => {
  const db = await getUserDatabase(getReqUserId(res));
  const activityId = Number(req.params.id);
  const activity = db.activities.find(a => a.id === activityId);
  if (!activity) return res.status(404).json({ error: 'Activity not found.' });
  const polyline = activity.summary_polyline || null;
  const photos = (db.summitPhotos ?? []).filter(p => p.activityId === activityId);
  if (!polyline || !SUMMIT_SPORTS.includes(activity.sport_type || activity.type)) {
    return res.json({ polyline, summits: [], incomplete: false, photos });
  }
  try {
    const { summits, incomplete } = await activitySummits(db, activityId);
    res.json({ polyline, summits, incomplete, photos });
  } catch (err: any) {
    console.error('Finding the summits of an activity failed:', err);
    res.status(502).json({ error: 'Summits could not be loaded from OpenStreetMap. Please try again later.' });
  }
});

// Photos come as JSON with base64 images, too large for the app-wide JSON parser; their own media type
// keeps that parser off them
export const PHOTO_MEDIA_TYPE = 'application/x-aegis-photo';

apiRouter.post('/photos', json({ type: PHOTO_MEDIA_TYPE, limit: '1.5mb' }), async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  try {
    const photo = await addSummitPhoto(userId, db, req.body ?? {});
    await saveUserDatabase(userId, db);
    res.status(201).json(photo);
  } catch (err: any) {
    if (err instanceof PhotoError) return res.status(err.status).json({ error: err.message });
    console.error('Saving a summit photo failed:', err);
    res.status(500).json({ error: 'The photo could not be saved. Please try again.' });
  }
});

apiRouter.get('/photos/:id', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const id = String(req.params.id);
  const db = await getUserDatabase(userId);
  if (!isPhotoId(id) || !db.summitPhotos?.some(p => p.id === id)) return res.status(404).json({ error: 'Photo not found.' });
  const image = await loadPhotoImage(userId, id, req.query.size === 'thumb' ? 'thumb' : 'full');
  if (!image) return res.status(404).json({ error: 'Photo not found.' });
  // A photo never changes; a new one gets a new id
  res.set('Cache-Control', 'private, max-age=31536000, immutable').type('image/jpeg').send(image);
});

apiRouter.delete('/photos/:id', async (req: Request, res: Response) => {
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  if (!(await removeSummitPhoto(userId, db, String(req.params.id)))) return res.status(404).json({ error: 'Photo not found.' });
  await saveUserDatabase(userId, db);
  res.json({ success: true });
});

// 14. Demo dataset seeder, for local development only
apiRouter.post('/demo/seed', async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production') return res.status(404).json({ error: 'Not found.' });
  const userId = getReqUserId(res);
  const db = await getUserDatabase(userId);
  const result = seedDemoStravaData(db);
  saveUserDatabase(userId, db);
  res.json(result);
});
