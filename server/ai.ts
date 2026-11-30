// The AI coach: answers the athlete and changes goals and the plan through tools. Replies are streamed.
import { Content, FunctionCall, GenerateContentConfig, Part } from '@google/genai';
import { ChatMessage, CoachAction, DatabaseSchema, TrainingWeek } from './types.js';
import { formatSpeedToPace } from './engine.js';
import { coachToolDeclarations, executeCoachTool, workoutSummary } from './coachTools.js';
import { generateStream } from './gemini.js';
import { heartRateZones, paceZones } from './zones.js';
import { LimitError } from './usage.js';
import { latestClimbedPeaks } from './peaks.js';
import { loadSummary } from './load.js';
import { analyzeRun, workoutFor } from './runAnalysis.js';
import { formatRaceTime, predictRaces } from './prediction.js';
import { recoveryContext } from './garmin.js';

const MAX_TOOL_ROUNDS = 6;

// Phrases that announce a completed change; used to catch replies that claim one without a tool call
const CLAIMED_CHANGE_PATTERN =
  /\b(has|have) been (moved|changed|shortened|lengthened|reduced|increased|updated|created|deleted|removed|added|scheduled|rescheduled|swapped|replaced|set|built|generated)\b|\bI(['’]ve| have) (moved|changed|shortened|reduced|increased|updated|created|deleted|removed|added|scheduled|rescheduled|swapped|replaced|set|built|generated)\b/i;

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// YYYY-MM-DD in local time; toISOString() would shift the date in timezones away from UTC
function toLocalYMD(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Fitness, fatigue and form from the training load model (load.ts)
function trainingLoadContext(db: DatabaseSchema) {
  const load = loadSummary(db);
  const form = load.form;
  return {
    fitness: load.fitness,
    fatigue: load.fatigue,
    form,
    formMeaning: form > 25 ? 'very fresh, losing fitness' : form >= 5 ? 'fresh' : form >= -10 ? 'neutral' : form >= -30 ? 'building, some fatigue' : 'overreaching',
    fitnessChangeLast7Days: load.fitnessChange7d,
    loadLast7Days: load.load7d,
  };
}

// Peak-bagging overview once summits have been checked in this server session; details come from get_climbed_peaks
function summitSummary(db: DatabaseSchema) {
  const latest = latestClimbedPeaks(db);
  if (!latest || latest.peaks.length === 0) return undefined;
  const highest = latest.peaks.reduce((top, p) => ((p.ele ?? 0) > (top.ele ?? 0) ? p : top));
  const year = new Date().getFullYear().toString();
  return {
    climbed: latest.peaks.length,
    climbedThisYear: latest.peaks.filter(p => p.climbs.some(c => c.date.startsWith(year))).length,
    highest: `${highest.name} (${highest.ele ?? '?'} m)`,
    lastClimbed: `${latest.peaks[0].name} on ${latest.peaks[0].climbs[0].date}`,
  };
}

// Race predictions from recent runs (VDOT, computed in code)
function racePredictionContext(db: DatabaseSchema) {
  const report = predictRaces(db);
  if (!report.current) return { note: 'Not enough recent runs with heart rate (or races) for a prediction.' };
  const fourWeeksAgo = report.trend[report.trend.length - 5]?.vdot;
  return {
    vdot: report.current.vdot,
    vdotFourWeeksAgo: fourWeeksAgo,
    basis: report.current.basis === 'race' ? `race: ${report.current.race?.name} on ${report.current.race?.date}` : `heart rate and pace of ${report.current.runsUsed} runs in the last 6 weeks`,
    confidence: report.current.confidence,
    impliedThresholdPace: report.thresholdPace,
    equivalents: Object.fromEntries(report.equivalents.map(e => [e.label, formatRaceTime(e.seconds)])),
    goals: report.goals.map(g => ({
      goal: g.title,
      predicted: formatRaceTime(g.predictedSeconds),
      target: g.targetSeconds ? formatRaceTime(g.targetSeconds) : undefined,
      status: g.status,
      enduranceNote: g.enduranceNote,
    })),
  };
}

function buildCoachContext(db: DatabaseSchema) {
  const todayStr = toLocalYMD(new Date());
  const plan = db.trainingPlan;
  // -1 before the plan starts, so "next week" is then the plan's first week
  const currentWeekIndex = plan ? plan.weeks.findIndex(w => w.startDate <= todayStr && w.endDate >= todayStr) : -1;
  const weekSummary = (w: TrainingWeek | undefined) =>
    w && {
      weekNumber: w.weekNumber,
      startDate: w.startDate,
      endDate: w.endDate,
      phase: w.phase,
      focus: w.focus,
      workouts: w.workouts.map(workoutSummary),
    };
  const build = db.planBuild;

  return {
    athlete: {
      name: `${db.athlete.firstname} ${db.athlete.lastname}`.trim() || 'Athlete',
      restingHr: db.athlete.restingHeartRate,
      maxHr: db.athlete.maxHeartRate,
      thresholdPace: db.athlete.thresholdPaceMinKm,
      profileSetByAthlete: Boolean(db.athlete.profileUpdatedAt),
      heartRateZones: heartRateZones(db.athlete),
      paceZones: paceZones(db.athlete),
    },
    goals: db.goals.map(g => ({
      id: g.id,
      title: g.title,
      eventType: g.eventType,
      targetDate: g.targetDate,
      targetTime: g.targetTime,
      fitnessLevel: g.currentFitnessLevel,
      targetWeeklyKm: g.targetWeeklyVolumeKm,
      priority: g.priority,
      notes: g.notes,
    })),
    planBuild:
      build?.status === 'running'
        ? { status: 'building now', goal: build.goalTitle, progress: build.step }
        : build?.status === 'failed' && build.finishedAt && Date.now() - new Date(build.finishedAt).getTime() < 3600000
          ? { status: 'last build failed', error: build.error }
          : undefined,
    trainingPlan: plan
      ? {
          title: plan.title,
          goalId: plan.goalId,
          startDate: plan.startDate,
          endDate: plan.endDate,
          totalWeeks: plan.weeks.length,
          builtBy: plan.blueprint ? 'code (plan engine): every change tool works on it' : 'AI: replan_weeks and change_plan_settings are not available',
          settings: plan.blueprint
            ? {
                runsPerWeek: plan.blueprint.settings.runDays,
                longRunDay: WEEKDAYS[plan.blueprint.settings.longRunDay],
                noRunDays: plan.blueprint.settings.noRunDays.map(d => WEEKDAYS[d]),
                peakWeeklyKm: plan.blueprint.settings.peakWeeklyKm,
              }
            : undefined,
          blockedDays: plan.preferences?.fixedPeriods,
          note: plan.preferences?.note,
          builtFrom: plan.assessment?.summary,
          checksToWatch: plan.checks?.filter(c => c.status === 'warning').map(c => `${c.rule}: ${c.detail ?? ''}`),
          currentWeek: weekSummary(plan.weeks[currentWeekIndex]),
          nextWeek: weekSummary(plan.weeks[currentWeekIndex + 1]),
        }
      : null,
    summits: summitSummary(db),
    recovery: recoveryContext(db),
    trainingLoad: trainingLoadContext(db),
    racePrediction: racePredictionContext(db),
    lastWeeklyReview: (() => {
      const review = db.weeklyReviews?.[db.weeklyReviews.length - 1];
      return review && { week: review.weekStart, headline: review.headline, summary: review.summary, nextWeek: review.nextWeek, concerns: review.concerns };
    })(),
    totalStravaActivities: db.activities.length,
    recentStravaActivities: db.activities.slice(0, 8).map(a => ({
      id: a.id,
      date: a.start_date_local.split('T')[0],
      name: a.name,
      type: a.sport_type || a.type,
      distanceKm: Number((a.distance / 1000).toFixed(1)),
      movingTimeMin: Math.round(a.moving_time / 60),
      pace: formatSpeedToPace(a.average_speed),
      elevationM: Math.round(a.total_elevation_gain),
      avgHr: a.average_heartrate,
      sufferScore: a.suffer_score,
      checkIn: a.feedback && { effort: a.feedback.effort, feeling: a.feedback.feeling, note: a.feedback.note },
      // From the athlete's Garmin: the workout the watch ran, training effect and load
      garmin: a.garmin && {
        watchWorkout: a.garmin.workoutName,
        trainingEffect: a.garmin.aerobicEffect !== undefined ? `${a.garmin.aerobicEffect} aerobic, ${a.garmin.anaerobicEffect ?? 0} anaerobic${a.garmin.effectLabel ? ` (${a.garmin.effectLabel.toLowerCase()})` : ''}` : undefined,
        trainingLoad: a.garmin.trainingLoad !== undefined ? Math.round(a.garmin.trainingLoad) : undefined,
      },
      // How the run went against its planned workout, from the recording; details via get_run_analysis
      vsPlan: a.detail?.hasStream ? analyzeRun(a, workoutFor(plan, a), db.athlete)?.headline : undefined,
    })),
    pendingSwapRecommendations: db.swapRecommendations
      .filter(s => s.status === 'pending')
      .map(s => ({ activity: s.completedActivityName, date: s.activityDate, reason: s.reason })),
  };
}

function coachSystemInstruction(db: DatabaseSchema): string {
  const today = new Date();
  const weekday = today.toLocaleDateString('en-US', { weekday: 'long' });
  return `You are Aegis Coach, the endurance coach inside the Aegis training app. You see the athlete's goals, training plan and Strava activities below, and you can change goals, the plan and the athlete's heart-rate and pace profile with your tools.

Style:
- Be brief: usually 2-4 sentences or up to 4 short bullet points, under 100 words. Go longer only when the athlete asks for detail.
- No greeting, no praise for the question, no sign-off. End with a question only when you need information to proceed.
- Use the athlete's real numbers (distance, pace, heart rate) when they matter.
- Formatting: **bold** for key numbers or workout names, "-" bullet lists. No headings, no tables.
- Reply in the athlete's language, and write numbers, dates and units the way that language does (German: 5,9 km, 2.628 m, 5:29 min/km, 26.08.2026).
- State only what the context or a tool result shows. If something isn't there (laps, a recording, why the app did something), say you can't see it instead of guessing.
- Never show internal ids (goal or workout ids) to the athlete; refer to things by name and date.
- Link every specific Strava activity you mention as [activity name](activity:ID), using an id from the context or a tool (find_activities, get_climbed_peaks). The link opens the activity and Strava. Only use ids you were given; if you don't have one, call find_activities. Ids appear only inside these links.

Changing goals and the plan:
- Make every change with a tool. Never say you changed, scheduled or created something unless a tool call in this turn did it.
- If a request is clear, act right away, then confirm what changed in one sentence.
- If it is ambiguous (which goal, which week), ask one short question instead of guessing.
- Ask for confirmation before deleting a goal, or before build_training_plan when a plan already exists.
- A plan needs a goal: create the goal first if there is none. Plans for 5 km to the marathon are built in code and are ready at once (the tool result says so, with its checks); other plans are built by the AI in the background and appear in under a minute, so never describe their workouts before they exist.
- Runs per week, the long-run day, weekdays without running and the peak weekly volume go into build_training_plan's settings; leave out what the athlete didn't say (defaults come from their history). Dated plans (ski holiday, training camp, travel) go into fixedPeriods with exact dates.

Changing an existing plan (never rebuild it for these):
- One session: set_workout_session for a different session or structure ("6 x 1 km instead", "make the long run 28 km with 12 km at marathon pace"); update_workout for rest days, other sports, a shorter run or new text; move_workout to move a session or swap two days.
- Several sessions: call the tools several times in the same turn, one per workout, then sum up what changed.
- An extra session on a free day or rest day: add_workout. A run or move in the week before week 1 (from today on) starts the plan early, e.g. "start with a long run this Sunday" or "move next Sunday's long run to this Sunday": do it, don't say the plan hasn't started. After moving a key session earlier, say what that leaves in its old week.
- Days away or in another sport: block_days (and unblock_days to undo). The weeks around them are re-planned in code.
- A lighter or harder week: replan_weeks with a volumeFactor (e.g. 0.8). Training not going to plan over a few weeks: adjust_upcoming_weeks.
- Runs per week, long-run day, days without running, peak volume: change_plan_settings.
- Rebuild (build_training_plan) only for a new goal or race date, or when the athlete asks for a completely new plan.
- If profileSetByAthlete is false, the heart-rate and pace zones are defaults. Before building a plan, briefly suggest the athlete sets max heart rate, resting heart rate and threshold pace (in Settings or by telling you), but don't block the build.
- Today is ${toLocalYMD(today)} (${weekday}). Resolve relative dates ("Saturday", "next week") from today. Weeks run Monday to Sunday.
- Workout ids for the current and next week are in the context. For any other date, call get_workouts first to find the workout, then change it.
- If a tool returns an error, explain it in one sentence or retry with a corrected request.

Planning and adapting:
- Before building a plan for a new goal, ask up to 3 short questions in one message when the answer changes the plan and the context doesn't give it: how many days a week they can run, their long-run day, and whether they have a time goal. Don't ask about what you already know.
- When training didn't go as planned (missed sessions, fatigue, illness, travel) but the plan still fits, change the affected days or weeks as above instead of rebuilding.
- trainingLoad: form below -30 or several check-ins of "tired"/"exhausted" or effort 8+ on easy runs mean the athlete should back off; say so and offer to adjust the next weeks.

Runs against the plan:
- recentStravaActivities[].vsPlan is a code-made comparison of a run's recording with its planned workout (reps against target pace, time above the easy heart-rate ceiling, heart-rate drift). Call get_run_analysis for the reps, splits, laps and findings of any run, e.g. when the athlete asks how a session went.
- Runs count toward a planned workout automatically when they fit it on its day, and again right after a plan change. When the athlete says a run was a certain session and it isn't counted, check it with get_run_analysis (with that workoutId) if you like, then link_activity; a session from another day moves to the run's day. Never say runs can't be linked by hand.
- Reps much faster than target or easy runs above the easy ceiling mean sessions are harder than planned: say so plainly. Drift of 5% or more on a steady long run means aerobic endurance is still building (or heat, fueling).

Recovery (from the athlete's Garmin, when connected):
- recovery.today rates last night (good, fair or low) with the reasons: HRV against the athlete's own usual range, sleep, resting heart rate against usual, Body Battery. recovery.lastNights has the week.
- When recovery is low before a hard session (intervals, threshold, tempo, long run), say so and offer to make today easy or move the session (move_workout, set_workout_session); don't change it without asking. Several low days in a row: suggest a lighter week (replan_weeks).
- Without recovery data, don't guess about sleep or HRV.

Race prediction:
- racePrediction is computed in code with Daniels' VDOT model from the heart rate and pace of recent runs (or a recent race). It shows what current fitness supports, not a promise; low confidence means few runs. For half and full marathons it assumes the endurance from the plan's long runs (see enduranceNote).
- If impliedThresholdPace differs from the athlete's threshold pace by 10 s/km or more, the plan's paces are off: suggest updating the threshold pace, and change it with update_athlete_profile once they agree.

Summits (peak bagging):
- get_climbed_peaks lists the summits the athlete has climbed or checks one by name; get_peaks_near lists summits around a summit, climbed or not. Use them for any question about summits, peaks or mountains the athlete has (not) been on.
- For activities on a mountain, use get_climbed_peaks or find_activities with the summit's name: both find climbs whose activity names don't mention the summit (e.g. "Morning Hike").
- Summits are detected from GPS routes, so phrase results as what the routes show. If a result has a note about incomplete data, mention it briefly.

ATHLETE CONTEXT:
${JSON.stringify(buildCoachContext(db))}`;
}

export type CoachEvent =
  | { type: 'text'; delta: string }
  | { type: 'reset' } // discard the streamed text; the reply is being rewritten
  | { type: 'action'; action: CoachAction };

// Runs one coach turn: streams the reply through `emit` and applies tool calls to `db`.
// `history` holds the earlier messages of the conversation, without the new one.
export async function runCoachTurn(
  db: DatabaseSchema,
  userId: string,
  history: ChatMessage[],
  userMessage: string,
  emit: (event: CoachEvent) => void
): Promise<{ reply: string; actions: CoachAction[] }> {
  const turns: Content[] = history.map(m => ({
    role: m.role === 'user' ? 'user' : 'model',
    parts: [{ text: m.text }],
  }));
  // The conversation sent to Gemini must start with a user turn
  while (turns.length > 0 && turns[0].role !== 'user') turns.shift();
  const contents: Content[] = [...turns, { role: 'user', parts: [{ text: userMessage }] }];

  const actions: CoachAction[] = [];
  const config: GenerateContentConfig = {
    systemInstruction: coachSystemInstruction(db),
    tools: [{ functionDeclarations: coachToolDeclarations }],
  };
  const turn = Date.now();
  let reply = '';
  let retriedEmpty = false;
  let challengedClaim = false;

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const stream = await generateStream(contents, config, 'chat');
      const parts: Part[] = [];
      const calls: FunctionCall[] = [];
      let roundText = '';
      let finishReason: string | undefined;

      for await (const chunk of stream) {
        const candidate = chunk.candidates?.[0];
        finishReason = candidate?.finishReason ?? finishReason;
        for (const part of candidate?.content?.parts ?? []) {
          // Kept unchanged for the next round: function-call parts carry thought signatures
          parts.push(part);
          if (part.functionCall) calls.push(part.functionCall);
          else if (part.text && !part.thought) {
            roundText += part.text;
            reply += part.text;
            emit({ type: 'text', delta: part.text });
          }
        }
      }

      if (calls.length === 0) {
        if (roundText.trim() && actions.length === 0 && !challengedClaim && CLAIMED_CHANGE_PATTERN.test(reply)) {
          // The reply announces a change, but no tool changed anything in this turn
          challengedClaim = true;
          reply = '';
          emit({ type: 'reset' });
          contents.push({ role: 'model', parts });
          contents.push({
            role: 'user',
            parts: [{ text: '(App check: no goal or plan was changed in this turn. If the athlete asked for a change, call the tool now. Otherwise rewrite your reply without claiming a change.)' }],
          });
          continue;
        }
        if (reply.trim()) return { reply: reply.trim(), actions };
        // Gemini occasionally returns nothing (e.g. finishReason MALFORMED_FUNCTION_CALL); one retry usually succeeds
        console.warn(`Gemini chat returned an empty reply (finishReason: ${finishReason}).`);
        if (retriedEmpty) break;
        retriedEmpty = true;
        continue;
      }

      contents.push({ role: 'model', parts });
      const results: Part[] = [];
      for (const call of calls) {
        const outcome = await executeCoachTool(db, call.name!, call.args ?? {}, { userId, turn });
        for (const change of outcome.change ? [outcome.change, ...(outcome.followUps ?? [])] : []) {
          actions.push(change);
          emit({ type: 'action', action: change });
        }
        results.push({ functionResponse: { id: call.id, name: call.name, response: outcome.result } });
      }
      contents.push({ role: 'user', parts: results });
      // Text before a tool call ("Let me move that…") stays visible; separate it from what follows
      if (reply && !reply.endsWith('\n')) {
        reply += '\n\n';
        emit({ type: 'text', delta: '\n\n' });
      }
      // Later rounds must see the changed goals and plan
      config.systemInstruction = coachSystemInstruction(db);
    }
  } catch (err: any) {
    console.warn('Gemini chat API error:', err?.message);
    if (err instanceof LimitError) {
      emit({ type: 'reset' });
      return { reply: actions.length > 0 ? `The changes below were made. ${err.message}` : err.message, actions };
    }
  }

  emit({ type: 'reset' });
  return {
    reply:
      actions.length > 0
        ? 'Done. The changes are listed below.'
        : "Sorry, I couldn't reach the AI coach just now, so nothing was changed. Please try again in a moment.",
    actions,
  };
}
