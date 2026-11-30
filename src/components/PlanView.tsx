// The Plan screen, the app's home: today's workout, how this week is going, suggested day swaps
// and a month calendar of planned workouts and Strava activities.
import React, { useEffect, useMemo, useState } from 'react';
import { CalendarDays, CalendarPlus, Check, ChevronLeft, ChevronRight, CircleAlert, HeartPulse, MessageCircle, Moon, Wrench } from 'lucide-react';
import { Goal, PlanBuildStatus, PlanCheck, PlannedWorkout, Readiness, StravaActivity, SwapRecommendation, TrainingPlan, WeeklyReview } from '../types';
import { READINESS_LABELS, recoveryValues } from '../lib/recovery';
import { FitnessSection } from './FitnessSection';
import { PredictionSection } from './PredictionSection';
import { Badge, Button, Card, EmptyState, IconButton, PageHeader, SectionTitle, SegmentedControl, Spinner, Stat, cx } from './ui';
import {
  WORKOUT_LEGEND,
  activityYMD,
  addDays,
  daysUntil,
  formatDayMonth,
  formatKm,
  formatLongDate,
  formatMinutes,
  formatWeekday,
  isRest,
  metersToKm,
  parseYMD,
  startOfWeek,
  toYMD,
  workoutStyle,
} from '../lib/format';
import { BlockedDaysCard, PlanSettingsCard } from './PlanSetup';
import { ActivityRow, StravaDot, activityAmount, activitySport } from './ActivityRow';

interface PlanViewProps {
  plan: TrainingPlan | null;
  planBuild?: PlanBuildStatus;
  activities: StravaActivity[];
  swaps: SwapRecommendation[];
  goals: Goal[];
  isStravaConnected: boolean;
  onSelectWorkout: (workout: PlannedWorkout, activity?: StravaActivity) => void;
  onSelectActivity: (activity: StravaActivity) => void;
  onAcceptSwap: (id: string) => void;
  onDismissSwap: (id: string) => void;
  onGoToGoals: () => void;
  onAskCoach: (prompt: string) => void;
  onConnectStrava: () => void;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onDownloadCalendar: () => void;
  onAdjustPlan: (reason: string, review?: string) => Promise<void>;
  // Sets the threshold pace the race prediction suggests
  onUseThreshold?: (pace: string) => Promise<void>;
  // Changes with the athlete's zones, so predictions reload
  profileKey: string;
  // After the plan was changed here (settings, days off): reload it
  onPlanChanged: () => void;
  // This morning's recovery from the athlete's Garmin, and the sleep page it comes from
  readiness?: Readiness | null;
  onOpenSleep?: () => void;
}

const CHECK_ICONS: Record<PlanCheck['status'], React.ReactNode> = {
  ok: <Check className="w-4 h-4 text-success" aria-label="Passed" />,
  fixed: <Wrench className="w-4 h-4 text-ink-3" aria-label="Fixed" />,
  warning: <CircleAlert className="w-4 h-4 text-warning" aria-label="Warning" />,
};

// ---------- Weekly review ----------

const signedNumber = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(Math.round(n * 10) / 10)}`;

// Last week in review, written once a week; can rewrite the next weeks when the plan no longer fits
const WeeklyReviewSection: React.FC<{
  apiFetch: PlanViewProps['apiFetch'];
  planBuilding: boolean;
  onAdjustPlan: PlanViewProps['onAdjustPlan'];
  onAskCoach: (prompt: string) => void;
}> = ({ apiFetch, planBuilding, onAdjustPlan, onAskCoach }) => {
  const [review, setReview] = useState<WeeklyReview | null | undefined>(undefined);
  const [adjusting, setAdjusting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiFetch('/api/review/latest')
      .then(res => (res.ok ? res.json() : { review: null }))
      .then(data => !cancelled && setReview(data.review ?? null))
      .catch(() => !cancelled && setReview(null));
    return () => {
      cancelled = true;
    };
  }, [apiFetch]);

  if (review === undefined) {
    return (
      <p role="status" className="flex items-center gap-2 text-[13px] text-ink-3">
        <Spinner className="w-3.5 h-3.5" /> Reviewing last week…
      </p>
    );
  }
  if (!review) return null;

  const start = parseYMD(review.weekStart);
  const range = `${formatDayMonth(start)} – ${formatDayMonth(addDays(start, 6))}`;
  const { stats } = review;
  const facts = [
    stats.plannedSessions > 0 && `${stats.doneSessions} of ${stats.plannedSessions} sessions`,
    `${Math.round(stats.actualRunKm)}${stats.plannedRunKm > 0 ? ` of ${Math.round(stats.plannedRunKm)}` : ''} km running`,
    `fitness ${signedNumber(stats.fitnessChange)}`,
    `form ${signedNumber(stats.form)}`,
  ].filter(Boolean);

  const adjust = async () => {
    setAdjusting(true);
    try {
      await onAdjustPlan(`${review.headline}. ${review.nextWeek}`, `${review.summary} Concerns: ${review.concerns.join('; ')}`);
    } finally {
      setAdjusting(false);
    }
  };

  return (
    <section>
      <SectionTitle aside={<span className="text-ink-3">{range}</span>}>Last week</SectionTitle>
      <Card className="p-4 sm:p-5">
        <h3 className="text-[15px] font-semibold text-ink">{review.headline}</h3>
        <p className="mt-1 text-[13px] text-ink-3 tabular-nums">{facts.join(' · ')}</p>
        {review.summary && <p className="mt-3 text-sm text-ink-2 leading-relaxed">{review.summary}</p>}
        {(review.wins.length > 0 || review.concerns.length > 0) && (
          <ul className="mt-3 space-y-1.5">
            {review.wins.map((w, i) => (
              <li key={`w${i}`} className="flex gap-2 text-sm text-ink-2">
                <Check className="w-4 h-4 mt-0.5 shrink-0 text-success" aria-label="Went well" />
                {w}
              </li>
            ))}
            {review.concerns.map((c, i) => (
              <li key={`c${i}`} className="flex gap-2 text-sm text-ink-2">
                <CircleAlert className="w-4 h-4 mt-0.5 shrink-0 text-warning" aria-label="Watch" />
                {c}
              </li>
            ))}
          </ul>
        )}
        {review.nextWeek && (
          <p className="mt-3 text-sm text-ink">
            <span className="font-medium">This week: </span>
            {review.nextWeek}
          </p>
        )}
        {review.dataGaps && <p className="mt-2 text-xs text-ink-3">{review.dataGaps}</p>}
        <div className="mt-4 flex flex-wrap gap-2">
          {review.suggestAdjustment && (
            <Button variant="primary" size="sm" loading={adjusting} disabled={planBuilding} onClick={adjust}>
              Adjust next 3 weeks
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            icon={<MessageCircle className="w-4 h-4" />}
            onClick={() => onAskCoach(`About last week (${range}): ${review.headline}. `)}
          >
            Talk it through
          </Button>
        </div>
      </Card>
    </section>
  );
};

// What the plan was built from and the rules it was checked against, collapsed by default
const PlanBasis: React.FC<{ plan: TrainingPlan }> = ({ plan }) => {
  const [open, setOpen] = useState(false);
  const checks = plan.checks ?? [];
  if (!plan.assessment && checks.length === 0) return null;
  const warnings = checks.filter(c => c.status === 'warning').length;
  const fixedCount = checks.filter(c => c.status === 'fixed').length;
  const summary = [
    `${checks.length} checks`,
    fixedCount ? `${fixedCount} fixed while building` : '',
    warnings ? `${warnings} to keep an eye on` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <section>
      <SectionTitle
        aside={
          <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open} className="text-[13px] text-ink-3 hover:text-ink">
            {open ? 'Hide' : 'Show'}
          </button>
        }
      >
        How this plan was built
      </SectionTitle>
      <Card className="px-4 py-3 sm:px-5">
        <p className={cx('text-[13px]', warnings ? 'text-warning' : 'text-ink-2')}>{summary || 'Plan checked against the training rules.'}</p>
        {open && (
          <div className="mt-3 space-y-4">
            {plan.assessment && <p className="text-sm text-ink-2 leading-relaxed">{plan.assessment.summary}</p>}
            {checks.length > 0 && (
              <ul className="divide-y divide-line border-y border-line">
                {checks.map((c, i) => (
                  <li key={i} className="flex gap-3 py-2">
                    <span className="mt-0.5 shrink-0">{CHECK_ICONS[c.status]}</span>
                    <span className="min-w-0 text-sm">
                      <span className="text-ink">{c.rule}</span>
                      {c.detail && <span className="block text-[13px] text-ink-3">{c.detail}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Card>
    </section>
  );
};

type WorkoutState = 'done' | 'missed' | 'planned';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// ---------- Helpers ----------

const roundKm = (km: number) => Math.round(km * 10) / 10;
const kmNumber = (km: number) => (Number.isInteger(km) ? String(km) : km.toFixed(1));

// "8 km", or "45 min" for workouts planned by time only
function workoutAmount(w: PlannedWorkout): string {
  if (w.targetDistanceKm > 0) return formatKm(w.targetDistanceKm);
  if (w.targetDurationMin > 0) return formatMinutes(w.targetDurationMin);
  return '';
}

function workoutState(w: PlannedWorkout, today: string, hasActivity: boolean): WorkoutState {
  if (w.status === 'completed') return 'done';
  if (isRest(w)) return 'planned';
  if (w.status === 'missed') return 'missed';
  // A past day with an unmatched activity is not called missed: the run may still be matched by a swap
  if (w.date < today && !hasActivity) return 'missed';
  return 'planned';
}

const PHASE_LABELS: Record<string, string> = { 'Race Week': 'Race week' };

const SPORT_VERBS: Record<string, string> = {
  run: 'ran',
  trailrun: 'ran',
  virtualrun: 'ran',
  ride: 'rode',
  virtualride: 'rode',
  swim: 'swam',
  walk: 'walked',
  hike: 'hiked',
};

const shortDate = (ymd: string) =>
  parseYMD(ymd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

function raceCountdown(goal: Goal | undefined): string | null {
  if (!goal?.targetDate) return null;
  const days = daysUntil(goal.targetDate.slice(0, 10));
  if (Number.isNaN(days) || days < 0) return null;
  if (days === 0) return 'Race day';
  if (days === 1) return 'Race tomorrow';
  return `Race in ${days} days`;
}

// "Week 3 of 12 · Build · Race in 54 days"
function planSummary(plan: TrainingPlan, goal: Goal | undefined, today: string): string {
  const parts: string[] = [];
  const index = plan.weeks.findIndex(w => w.startDate <= today && today <= w.endDate);
  if (index >= 0) {
    const week = plan.weeks[index];
    parts.push(`Week ${index + 1} of ${plan.weeks.length}`);
    if (week.phase) parts.push(PHASE_LABELS[week.phase] ?? week.phase);
  } else if (today < plan.startDate) {
    parts.push(`Starts ${formatDayMonth(parseYMD(plan.startDate))}`, `${plan.weeks.length} weeks`);
  } else {
    parts.push('Plan complete');
  }
  const countdown = raceCountdown(goal);
  if (countdown) parts.push(countdown);
  return parts.join(' · ');
}

// ---------- Small pieces ----------

const TypeDot: React.FC<{ workout: PlannedWorkout; className?: string }> = ({ workout, className }) => (
  <span aria-hidden="true" className={cx('w-2 h-2 rounded-full shrink-0', workoutStyle(workout.workoutType).dot, className)} />
);

// ---------- Plan build status ----------

// Failed builds stay visible for a while so the athlete notices, then drop away
const FAILED_BUILD_VISIBLE_MS = 30 * 60 * 1000;

const PlanBuildCard: React.FC<{ build: PlanBuildStatus; onRetry: () => void }> = ({ build, onRetry }) => {
  if (build.status === 'running') {
    const percent = Math.round((Math.min(build.done, build.total) / Math.max(1, build.total)) * 100);
    return (
      <Card className="p-4 sm:p-5" role="status">
        <div className="flex items-center gap-2.5">
          <Spinner className="shrink-0" />
          <h2 className="text-[15px] font-semibold text-ink">
            {build.label ? `${build.label} of your plan` : `Building your ${build.weeks}-week plan for ${build.goalTitle}`}
          </h2>
        </div>
        <div className="mt-3 h-1.5 rounded-full bg-surface-2 overflow-hidden">
          <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${Math.max(4, percent)}%` }} />
        </div>
        <p className="mt-2 text-[13px] text-ink-2">
          {build.step}. You can keep using the app; the plan shows up here when it's ready.
        </p>
      </Card>
    );
  }
  if (
    build.status === 'failed' &&
    build.finishedAt &&
    Date.now() - new Date(build.finishedAt).getTime() < FAILED_BUILD_VISIBLE_MS &&
    build.error !== 'Cancelled.'
  ) {
    return (
      <Card className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-semibold text-ink">
            {build.label ? "Your plan wasn't adjusted" : `Your plan for ${build.goalTitle} wasn't built`}
          </h2>
          <p className="text-[13px] text-ink-2 mt-0.5">{build.error}</p>
        </div>
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      </Card>
    );
  }
  return null;
};

// ---------- Suggested changes ----------

function swapSentence(s: SwapRecommendation): React.ReactNode {
  const verb = SPORT_VERBS[s.actualStats.sport?.toLowerCase()] ?? 'logged';
  const amount =
    s.actualStats.distanceKm > 0 ? formatKm(s.actualStats.distanceKm) : formatMinutes(s.actualStats.durationMin);
  const targetDay = formatWeekday(parseYMD(s.proposedSwapDate), 'long');
  return (
    <>
      You {verb} <span className="font-medium tabular-nums">{amount}</span> on {shortDate(s.activityDate)}. That matches{' '}
      {targetDay}’s <span className="font-medium">{s.proposedSwapWorkoutTitle}</span> — swap the two days?
    </>
  );
}

const SuggestedChanges: React.FC<{
  swaps: SwapRecommendation[];
  onAccept: (id: string) => void;
  onDismiss: (id: string) => void;
}> = ({ swaps, onAccept, onDismiss }) => (
  <Card>
    <div className="flex items-center gap-2 px-5 pt-4">
      <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-accent" />
      <h2 className="text-[15px] font-semibold text-ink">Suggested changes</h2>
      {swaps.length > 1 && <span className="text-[13px] text-ink-3 tabular-nums">{swaps.length}</span>}
    </div>
    <ul className="divide-y divide-line">
      {swaps.map(swap => (
        <li key={swap.id} className="flex flex-col sm:flex-row sm:items-start gap-3 sm:gap-8 px-5 py-4 first:pt-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm text-ink leading-relaxed">{swapSentence(swap)}</p>
            {swap.reason && (
              <details className="group mt-1">
                <summary className="inline-block list-none [&::-webkit-details-marker]:hidden rounded text-[13px] text-ink-3 hover:text-ink-2 cursor-pointer select-none">
                  <span className="group-open:hidden">Why?</span>
                  <span className="hidden group-open:inline">Hide reason</span>
                </summary>
                <p className="mt-1.5 max-w-2xl text-[13px] text-ink-2 leading-relaxed">{swap.reason}</p>
              </details>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button variant="primary" size="sm" onClick={() => onAccept(swap.id)}>
              Swap days
            </Button>
            <Button variant="ghost" size="sm" onClick={() => onDismiss(swap.id)}>
              Keep plan
            </Button>
          </div>
        </li>
      ))}
    </ul>
  </Card>
);

// ---------- Today ----------

const HARD_TYPES = new Set<PlannedWorkout['workoutType']>(['tempo', 'threshold', 'intervals', 'race_pace', 'long_run']);

// This morning's recovery from Garmin. After a poor night before a hard session, a suggestion to ease off.
const ReadinessNote: React.FC<{ readiness: Readiness; workout?: PlannedWorkout; onAskCoach: (prompt: string) => void; onOpenSleep?: () => void }> = ({
  readiness,
  workout,
  onAskCoach,
  onOpenSleep,
}) => {
  const values = recoveryValues(readiness);
  const hardToday = workout && workout.status !== 'completed' && HARD_TYPES.has(workout.workoutType);
  if (readiness.level === 'low') {
    return (
      <div className="mb-5 rounded-lg bg-warning/10 px-3.5 py-3 text-sm" role="status">
        <div className="flex items-start gap-2.5">
          <HeartPulse className="w-4 h-4 mt-0.5 text-warning shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-ink">
              <span className="font-medium">{READINESS_LABELS.low}:</span> {readiness.notes.join(', ')}.
              {hardToday && ' Consider an easy run instead.'}
            </p>
            <div className="mt-2.5 flex flex-wrap gap-2">
              {hardToday && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<MessageCircle className="w-3.5 h-3.5" />}
                  onClick={() => onAskCoach(`My recovery is low this morning (${readiness.notes.join(', ')}). Should I change today's ${workout!.title}?`)}
                >
                  Ask the coach
                </Button>
              )}
              {onOpenSleep && (
                <button type="button" onClick={onOpenSleep} className="h-8 text-[13px] font-medium text-accent hover:underline underline-offset-2">
                  See your sleep
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="mb-5 pb-4 border-b border-line flex items-start gap-2.5 text-[13px]">
      <HeartPulse className={cx('w-4 h-4 mt-px shrink-0', readiness.level === 'good' ? 'text-success' : 'text-warning')} aria-hidden="true" />
      <p className="min-w-0 flex-1 text-ink-2">
        <span className="font-medium text-ink">{READINESS_LABELS[readiness.level]}</span>
        {readiness.level === 'fair' && readiness.notes.length > 0 ? `: ${readiness.notes.join(', ')}` : values.length > 0 ? ` · ${values.join(' · ')}` : ''}
      </p>
      {onOpenSleep && (
        <button type="button" onClick={onOpenSleep} className="shrink-0 font-medium text-accent hover:underline underline-offset-2">
          Sleep
        </button>
      )}
    </div>
  );
};

const TodaySection: React.FC<{
  plan: TrainingPlan;
  today: string;
  workouts: PlannedWorkout[];
  activities: StravaActivity[];
  nextWorkout?: PlannedWorkout;
  matchedActivity: (w: PlannedWorkout) => StravaActivity | undefined;
  onOpenWorkout: (w: PlannedWorkout) => void;
  onSelectActivity: (a: StravaActivity) => void;
  readiness?: Readiness | null;
  onAskCoach: (prompt: string) => void;
  onOpenSleep?: () => void;
}> = ({ plan, today, workouts, activities, nextWorkout, matchedActivity, onOpenWorkout, onSelectActivity, readiness, onAskCoach, onOpenSleep }) => {
  const workout = workouts.find(w => !isRest(w));
  const restWorkout = workouts.find(isRest);

  const activityList = (list: StravaActivity[], label: string) =>
    list.length > 0 && (
      <div className="mt-5 pt-3 border-t border-line">
        <div className="text-xs text-ink-3 mb-1">{label}</div>
        {list.map(a => (
          <ActivityRow key={a.id} activity={a} onSelect={onSelectActivity} />
        ))}
      </div>
    );

  let body: React.ReactNode;

  if (workout) {
    const style = workoutStyle(workout.workoutType);
    const done = workout.status === 'completed';
    const targets = [
      { label: 'Distance', value: workout.targetDistanceKm > 0 ? formatKm(workout.targetDistanceKm) : '' },
      { label: 'Duration', value: workout.targetDurationMin > 0 ? formatMinutes(workout.targetDurationMin) : '' },
      { label: 'Pace', value: workout.targetPace ?? '' },
      { label: 'Heart rate', value: workout.targetHrZone ?? '' },
    ].filter(t => t.value);
    // When done, show the matched activity first in the Strava list
    const matched = done ? matchedActivity(workout) : undefined;
    const ordered = matched ? [matched, ...activities.filter(a => a.id !== matched.id)] : activities;

    body = (
      <>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
          <TypeDot workout={workout} />
          <span className="text-ink-2">{style.label}</span>
          {done && (
            <Badge tone="success" className="ml-1">
              <Check className="w-3 h-3" />
              Done
            </Badge>
          )}
        </div>
        <h3 className="mt-1.5 text-xl font-semibold tracking-tight text-ink">{workout.title}</h3>

        {targets.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-x-10 gap-y-3">
            {targets.map(t => (
              <Stat key={t.label} label={t.label} value={t.value} />
            ))}
          </div>
        )}

        {workout.description && (
          <p className="mt-4 max-w-2xl text-sm text-ink-2 leading-relaxed line-clamp-2">{workout.description}</p>
        )}

        <div className="mt-5">
          <Button onClick={() => onOpenWorkout(workout)}>Details</Button>
        </div>

        {activityList(ordered, matched ? 'Completed with' : 'From Strava')}
      </>
    );
  } else {
    let title = 'Rest day';
    let text: React.ReactNode = restWorkout?.description || 'Recovery is part of the plan.';
    let icon = <Moon className="w-4 h-4" />;
    if (today < plan.startDate || today > plan.endDate) icon = <CalendarDays className="w-4 h-4" />;
    if (today < plan.startDate) {
      title = `Your plan starts ${formatLongDate(parseYMD(plan.startDate))}`;
      text = 'Until then, keep running easy.';
    } else if (today > plan.endDate) {
      title = 'You finished the plan';
      text = 'Set your next goal, or ask the coach what to do now.';
    }

    const next = nextWorkout && (
      <p className="mt-3 text-sm text-ink-2">
        Next:{' '}
        <button
          type="button"
          onClick={() => onOpenWorkout(nextWorkout)}
          className="inline-flex items-center gap-1.5 rounded font-medium text-ink hover:underline underline-offset-2"
        >
          <TypeDot workout={nextWorkout} />
          {nextWorkout.title}
        </button>{' '}
        <span className="text-ink-3">
          {nextWorkout.date === toYMD(addDays(parseYMD(today), 1))
            ? 'tomorrow'
            : `on ${formatWeekday(parseYMD(nextWorkout.date), 'long')}, ${formatDayMonth(parseYMD(nextWorkout.date))}`}
        </span>
      </p>
    );

    body = (
      <>
        <div className="flex items-start gap-3">
          <span className="w-9 h-9 rounded-full bg-surface-2 text-ink-3 flex items-center justify-center shrink-0">
            {icon}
          </span>
          <div className="min-w-0 pt-0.5">
            <h3 className="text-[15px] font-semibold text-ink">{title}</h3>
            <p className="mt-0.5 text-sm text-ink-2 leading-relaxed">{text}</p>
            {today <= plan.endDate && next}
          </div>
        </div>
        {activityList(activities, 'From Strava')}
      </>
    );
  }

  return (
    <section aria-labelledby="plan-today">
      <SectionTitle aside={<span className="text-ink-3">{formatLongDate(parseYMD(today))}</span>}>
        <span id="plan-today">Today</span>
      </SectionTitle>
      <Card className="p-5 sm:p-6">
        {readiness && readiness.date === today && <ReadinessNote readiness={readiness} workout={workout} onAskCoach={onAskCoach} onOpenSleep={onOpenSleep} />}
        {body}
      </Card>
    </section>
  );
};

// ---------- This week ----------

const WeekSection: React.FC<{
  today: string;
  workoutsByDate: Map<string, PlannedWorkout[]>;
  activitiesByDate: Map<string, StravaActivity[]>;
  matchedActivity: (w: PlannedWorkout) => StravaActivity | undefined;
  onOpenWorkout: (w: PlannedWorkout) => void;
  onSelectActivity: (a: StravaActivity) => void;
}> = ({ today, workoutsByDate, activitiesByDate, matchedActivity, onOpenWorkout, onSelectActivity }) => {
  const monday = startOfWeek(parseYMD(today));
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));

  let plannedKm = 0;
  let doneKm = 0;
  for (const day of days) {
    for (const w of workoutsByDate.get(toYMD(day)) ?? []) {
      plannedKm += w.targetDistanceKm || 0;
      if (w.status === 'completed') {
        const activity = matchedActivity(w);
        doneKm += activity && activity.distance > 0 ? metersToKm(activity.distance) : w.targetDistanceKm || 0;
      }
    }
  }
  plannedKm = roundKm(plannedKm);
  doneKm = roundKm(doneKm);
  const progress = plannedKm > 0 ? Math.min(100, Math.round((doneKm / plannedKm) * 100)) : 0;

  return (
    <section aria-labelledby="plan-week">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 mb-3">
        <div className="flex items-baseline gap-2">
          <h2 id="plan-week" className="text-[15px] font-semibold text-ink">
            This week
          </h2>
          <span className="text-[13px] text-ink-3 tabular-nums">
            {formatDayMonth(days[0])} – {formatDayMonth(days[6])}
          </span>
        </div>
        {plannedKm > 0 && (
          <div className="flex items-center gap-3">
            <span className="text-[13px] text-ink-2 tabular-nums">
              <span className="font-medium text-ink">{kmNumber(doneKm)}</span> of {formatKm(plannedKm)}
            </span>
            <div
              role="progressbar"
              aria-label="Weekly distance done"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
              className="w-24 sm:w-32 h-1.5 rounded-full bg-surface-3 overflow-hidden"
            >
              <div className="h-full rounded-full bg-success transition-[width]" style={{ width: `${progress}%` }} />
            </div>
          </div>
        )}
      </div>

      <Card className="overflow-hidden">
        <ol className="grid lg:grid-cols-7 divide-y divide-line lg:divide-y-0 lg:divide-x">
          {days.map(day => {
            const ymd = toYMD(day);
            const isToday = ymd === today;
            const workouts = workoutsByDate.get(ymd) ?? [];
            const acts = activitiesByDate.get(ymd) ?? [];
            const hasAny = workouts.length > 0 || acts.length > 0;

            return (
              <li
                key={ymd}
                aria-current={isToday ? 'date' : undefined}
                className={cx(
                  'flex lg:flex-col gap-3 lg:gap-2 px-4 py-3 lg:px-2 lg:pt-3 lg:pb-2 lg:min-h-36',
                  isToday && 'bg-accent-soft/50 ring-1 ring-inset ring-accent/40'
                )}
              >
                <div className="w-10 lg:w-auto shrink-0 flex flex-col lg:flex-row lg:items-baseline lg:gap-1.5 pt-1 lg:pt-0 lg:px-1.5">
                  <span className={cx('text-xs', isToday ? 'text-accent-ink font-medium' : 'text-ink-3')}>
                    {formatWeekday(day)}
                  </span>
                  <span
                    className={cx(
                      'text-[15px] font-semibold tabular-nums leading-tight',
                      isToday ? 'text-accent-ink' : ymd < today ? 'text-ink-2' : 'text-ink'
                    )}
                  >
                    {day.getDate()}
                  </span>
                </div>

                <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                  {workouts.map(w => {
                    const state = workoutState(w, today, acts.length > 0);
                    const rest = isRest(w);
                    const amount = workoutAmount(w);
                    return (
                      <button
                        key={w.id}
                        type="button"
                        onClick={() => onOpenWorkout(w)}
                        className="w-full rounded-lg px-1.5 py-1 text-left hover:bg-surface-2 transition-colors"
                      >
                        <span className="flex items-start gap-2">
                          <TypeDot workout={w} className={cx('mt-1.5 w-1.5 h-1.5', state === 'missed' && 'opacity-40')} />
                          <span
                            className={cx(
                              'text-[13px] font-medium leading-snug line-clamp-2',
                              state === 'missed' || rest ? 'text-ink-3' : 'text-ink'
                            )}
                          >
                            {w.title}
                          </span>
                        </span>
                        {(amount || state !== 'planned') && !rest && (
                          <span className="mt-0.5 pl-3.5 flex flex-wrap items-center gap-x-1.5 text-xs tabular-nums">
                            {amount && <span className="text-ink-3">{amount}</span>}
                            {state === 'done' && (
                              <span className="inline-flex items-center gap-0.5 text-success font-medium">
                                <Check className="w-3.5 h-3.5" />
                                Done
                              </span>
                            )}
                            {state === 'missed' && <span className="text-ink-3">· Missed</span>}
                          </span>
                        )}
                      </button>
                    );
                  })}

                  {acts.map(a => (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => onSelectActivity(a)}
                      title={a.name}
                      className="w-full flex items-center gap-2 rounded-lg px-1.5 py-1 text-left hover:bg-surface-2 transition-colors"
                    >
                      <StravaDot />
                      <span className="min-w-0 truncate text-xs text-ink-2 tabular-nums">
                        {activityAmount(a)}
                        {!/run/i.test(activitySport(a)) && <span className="text-ink-3"> · {activitySport(a)}</span>}
                      </span>
                    </button>
                  ))}

                  {!hasAny && <span className="px-1.5 py-1 text-[13px] text-ink-3">Nothing planned</span>}
                </div>
              </li>
            );
          })}
        </ol>
      </Card>
    </section>
  );
};

// ---------- Calendar ----------

const CalendarSection: React.FC<{
  today: string;
  hasPlan: boolean;
  workoutsByDate: Map<string, PlannedWorkout[]>;
  activitiesByDate: Map<string, StravaActivity[]>;
  swapDates: Set<string>;
  onOpenWorkout: (w: PlannedWorkout) => void;
  onSelectActivity: (a: StravaActivity) => void;
}> = ({ today, hasPlan, workoutsByDate, activitiesByDate, swapDates, onOpenWorkout, onSelectActivity }) => {
  const [view, setView] = useState<'month' | 'list'>('month');
  const [cursor, setCursor] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1, 12);
  });

  const year = cursor.getFullYear();
  const month = cursor.getMonth();
  const monthLabel = cursor.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const shiftMonth = (delta: number) => setCursor(new Date(year, month + delta, 1, 12));
  const goToToday = () => {
    const now = new Date();
    setCursor(new Date(now.getFullYear(), now.getMonth(), 1, 12));
  };

  // Monday-first grid with only as many rows as the month needs
  const offset = (new Date(year, month, 1).getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cellCount = Math.ceil((offset + daysInMonth) / 7) * 7;
  const cells = Array.from({ length: cellCount }, (_, i) => {
    const date = new Date(year, month, 1 - offset + i, 12);
    return { date, ymd: toYMD(date), inMonth: date.getMonth() === month };
  });

  // List view: days of the shown month with a workout or an activity
  const monthPrefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  const listDates = Array.from(new Set([...workoutsByDate.keys(), ...activitiesByDate.keys()]))
    .filter(d => d.startsWith(monthPrefix))
    .sort();

  return (
    <section aria-labelledby="plan-calendar">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 mb-3">
        <h2 id="plan-calendar" className="text-[15px] font-semibold text-ink">
          {monthLabel}
        </h2>
        <div className="flex items-center gap-3">
          <div className="flex items-center">
            <IconButton label="Previous month" size="sm" onClick={() => shiftMonth(-1)}>
              <ChevronLeft className="w-4 h-4" />
            </IconButton>
            <Button variant="ghost" size="sm" onClick={goToToday}>
              Today
            </Button>
            <IconButton label="Next month" size="sm" onClick={() => shiftMonth(1)}>
              <ChevronRight className="w-4 h-4" />
            </IconButton>
          </div>
          <SegmentedControl
            ariaLabel="Calendar view"
            value={view}
            onChange={setView}
            options={[
              { value: 'month', label: 'Month' },
              { value: 'list', label: 'List' },
            ]}
          />
        </div>
      </div>

      {view === 'month' ? (
        <>
          <Card className="overflow-hidden">
            <div className="grid grid-cols-7 border-b border-line">
              {WEEKDAYS.map(d => (
                <div key={d} className="px-1 md:px-2.5 py-2 text-center md:text-left text-xs font-medium text-ink-3">
                  {d}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7 gap-px bg-line">
              {cells.map(cell => (
                <MonthCell
                  key={cell.ymd}
                  ymd={cell.ymd}
                  date={cell.date}
                  inMonth={cell.inMonth}
                  today={today}
                  workouts={workoutsByDate.get(cell.ymd) ?? []}
                  activities={activitiesByDate.get(cell.ymd) ?? []}
                  hasSwap={swapDates.has(cell.ymd)}
                  onOpenWorkout={onOpenWorkout}
                  onSelectActivity={onSelectActivity}
                />
              ))}
            </div>
          </Card>

          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-ink-3">
            {WORKOUT_LEGEND.map(item => (
              <span key={item.label} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className={cx('w-2 h-2 rounded-full', item.dot)} />
                {item.label}
              </span>
            ))}
            <span className="inline-flex items-center gap-1.5">
              <StravaDot className="w-2 h-2" />
              Strava activity
            </span>
            {swapDates.size > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-accent" />
                Suggested change
              </span>
            )}
          </div>
        </>
      ) : (
        <Card>
          {listDates.length === 0 ? (
            <EmptyState
              className="py-10"
              title={hasPlan ? 'Nothing this month' : 'No activities this month'}
              description={
                hasPlan
                  ? `No workouts or activities in ${monthLabel}.`
                  : `Strava activities from ${monthLabel} will show up here.`
              }
            />
          ) : (
            <ul className="divide-y divide-line">
              {listDates.map(ymd => {
                const date = parseYMD(ymd);
                const isToday = ymd === today;
                const workouts = workoutsByDate.get(ymd) ?? [];
                const acts = activitiesByDate.get(ymd) ?? [];
                return (
                  <li
                    key={ymd}
                    aria-current={isToday ? 'date' : undefined}
                    className={cx('flex gap-3 sm:gap-5 px-4 sm:px-5 py-2.5', isToday && 'bg-accent-soft/50')}
                  >
                    <div className="w-10 shrink-0 pt-2">
                      <div className={cx('text-xs', isToday ? 'text-accent-ink font-medium' : 'text-ink-3')}>
                        {formatWeekday(date)}
                      </div>
                      <div
                        className={cx(
                          'text-[15px] font-semibold tabular-nums leading-tight',
                          isToday ? 'text-accent-ink' : 'text-ink'
                        )}
                      >
                        {date.getDate()}
                      </div>
                    </div>
                    <div className="min-w-0 flex-1 py-0.5">
                      {workouts.map(w => {
                        const state = workoutState(w, today, acts.length > 0);
                        const style = workoutStyle(w.workoutType);
                        const meta = [style.label, workoutAmount(w), w.targetPace].filter(Boolean).join(' · ');
                        return (
                          <button
                            key={w.id}
                            type="button"
                            onClick={() => onOpenWorkout(w)}
                            className="w-full flex items-center gap-3 rounded-lg px-2 py-2 -mx-2 text-left hover:bg-surface-2 transition-colors"
                          >
                            <TypeDot workout={w} className={cx(state === 'missed' && 'opacity-40')} />
                            <span className="min-w-0 flex-1">
                              <span
                                className={cx(
                                  'block text-sm font-medium truncate',
                                  state === 'missed' || isRest(w) ? 'text-ink-3' : 'text-ink'
                                )}
                              >
                                {w.title}
                              </span>
                              <span className="block text-[13px] text-ink-3 tabular-nums truncate">{meta}</span>
                            </span>
                            {state === 'done' && (
                              <span className="inline-flex items-center gap-1 text-[13px] font-medium text-success shrink-0">
                                <Check className="w-4 h-4" />
                                <span className="hidden sm:inline">Done</span>
                              </span>
                            )}
                            {state === 'missed' && <span className="text-[13px] text-ink-3 shrink-0">Missed</span>}
                          </button>
                        );
                      })}
                      {acts.map(a => (
                        <ActivityRow key={a.id} activity={a} onSelect={onSelectActivity} />
                      ))}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      )}
    </section>
  );
};

const MonthCell: React.FC<{
  ymd: string;
  date: Date;
  inMonth: boolean;
  today: string;
  workouts: PlannedWorkout[];
  activities: StravaActivity[];
  hasSwap: boolean;
  onOpenWorkout: (w: PlannedWorkout) => void;
  onSelectActivity: (a: StravaActivity) => void;
}> = ({ ymd, date, inMonth, today, workouts, activities, hasSwap, onOpenWorkout, onSelectActivity }) => {
  const isToday = ymd === today;
  const runs = workouts.filter(w => !isRest(w));

  // Phones get a single tap target per day: the planned workout, otherwise the first activity
  const phoneTarget = runs[0] ?? workouts[0];
  const phoneLabel = [
    formatDayMonth(date),
    ...runs.map(w => `${w.title}${workoutAmount(w) ? `, ${workoutAmount(w)}` : ''}${w.status === 'completed' ? ', done' : ''}`),
    activities.length > 0 ? `${activities.length} Strava ${activities.length === 1 ? 'activity' : 'activities'}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      aria-current={isToday ? 'date' : undefined}
      className={cx('min-h-16 md:min-h-28 flex flex-col gap-1 p-1 md:p-1.5', inMonth ? 'bg-surface' : 'bg-surface-2/60')}
    >
      <div className="flex items-center justify-between">
        <span
          className={cx(
            'w-6 h-6 inline-flex items-center justify-center rounded-full text-xs tabular-nums',
            isToday ? 'bg-accent text-primary-fg font-semibold' : inMonth ? 'text-ink-2' : 'text-ink-3'
          )}
        >
          {date.getDate()}
        </span>
        {hasSwap && (
          <span title="Suggested change" className="w-1.5 h-1.5 mr-1 rounded-full bg-accent">
            <span className="sr-only">Suggested change</span>
          </span>
        )}
      </div>

      <div className={cx('min-w-0 flex flex-col gap-0.5', !inMonth && 'opacity-60')}>
        {/* Tablet and desktop: one pill per workout, one row per activity */}
        <div className="hidden md:flex flex-col gap-0.5 min-w-0">
          {workouts.map(w => {
            const style = workoutStyle(w.workoutType);
            const state = workoutState(w, today, activities.length > 0);
            const rest = isRest(w);
            return (
              <button
                key={w.id}
                type="button"
                onClick={() => onOpenWorkout(w)}
                title={[w.title, workoutAmount(w)].filter(Boolean).join(' · ')}
                className={cx(
                  'w-full flex items-center gap-1.5 rounded-md pl-1 pr-1.5 py-1 text-left text-xs transition-shadow hover:ring-1 hover:ring-inset hover:ring-line-strong',
                  rest ? 'hover:bg-surface-2' : style.soft,
                  state === 'missed' && 'opacity-50'
                )}
              >
                <span aria-hidden="true" className={cx('w-[3px] h-3.5 rounded-full shrink-0', style.dot)} />
                <span className={cx('min-w-0 flex-1 truncate font-medium', rest ? 'text-ink-3' : 'text-ink')}>{w.title}</span>
                {w.targetDistanceKm > 0 && (
                  <span className="shrink-0 text-ink-3 tabular-nums">{kmNumber(w.targetDistanceKm)}</span>
                )}
                {state === 'done' && <Check aria-label="Done" className="w-3 h-3 shrink-0 text-success" />}
              </button>
            );
          })}
          {activities.map(a => (
            <button
              key={a.id}
              type="button"
              onClick={() => onSelectActivity(a)}
              title={a.name}
              className="w-full flex items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-[11px] text-ink-2 tabular-nums hover:bg-surface-2 transition-colors"
            >
              <StravaDot />
              <span className="truncate">{activityAmount(a)}</span>
            </button>
          ))}
        </div>

        {/* Phones: colored bars and Strava dots in one tap target */}
        {(runs.length > 0 || activities.length > 0) && (
          <button
            type="button"
            aria-label={phoneLabel}
            onClick={() => (phoneTarget ? onOpenWorkout(phoneTarget) : onSelectActivity(activities[0]))}
            className="md:hidden flex flex-col gap-1 rounded-md px-0.5 py-1 hover:bg-surface-2"
          >
            {runs.map(w => (
              <span key={w.id} className="flex items-center gap-0.5">
                <span
                  className={cx(
                    'h-1 flex-1 rounded-full',
                    workoutStyle(w.workoutType).dot,
                    workoutState(w, today, activities.length > 0) === 'missed' && 'opacity-40'
                  )}
                />
                {w.status === 'completed' && <Check className="w-3 h-3 text-success shrink-0" />}
              </span>
            ))}
            {activities.length > 0 && (
              <span className="flex gap-0.5">
                {activities.map(a => (
                  <StravaDot key={a.id} />
                ))}
              </span>
            )}
          </button>
        )}
      </div>
    </div>
  );
};

// ---------- Screen ----------

export const PlanView: React.FC<PlanViewProps> = ({
  plan,
  planBuild,
  activities,
  swaps,
  goals,
  isStravaConnected,
  onSelectWorkout,
  onSelectActivity,
  onAcceptSwap,
  onDismissSwap,
  onGoToGoals,
  onAskCoach,
  onConnectStrava,
  apiFetch,
  onDownloadCalendar,
  onAdjustPlan,
  onUseThreshold,
  profileKey,
  onPlanChanged,
  readiness,
  onOpenSleep,
}) => {
  const today = toYMD(new Date());

  const allWorkouts = useMemo(
    () => (plan?.weeks.flatMap(w => w.workouts) ?? []).slice().sort((a, b) => a.date.localeCompare(b.date)),
    [plan]
  );

  const workoutsByDate = useMemo(() => {
    const map = new Map<string, PlannedWorkout[]>();
    for (const w of allWorkouts) {
      const list = map.get(w.date);
      if (list) list.push(w);
      else map.set(w.date, [w]);
    }
    return map;
  }, [allWorkouts]);

  // Grouped by the athlete's local calendar day (start_date_local), oldest first within a day
  const activitiesByDate = useMemo(() => {
    const map = new Map<string, StravaActivity[]>();
    const sorted = [...activities].sort((a, b) => a.start_date_local.localeCompare(b.start_date_local));
    for (const a of sorted) {
      const ymd = activityYMD(a);
      const list = map.get(ymd);
      if (list) list.push(a);
      else map.set(ymd, [a]);
    }
    return map;
  }, [activities]);

  const activityById = useMemo(() => new Map(activities.map(a => [a.id, a])), [activities]);

  // The activity to show with a workout: its matched one, else an unmatched activity on the same day
  const activityFor = (w: PlannedWorkout): StravaActivity | undefined =>
    (w.matchedActivityId != null ? activityById.get(w.matchedActivityId) : undefined) ??
    activitiesByDate.get(w.date)?.find(a => !a.matchedWorkoutId || a.matchedWorkoutId === w.id);

  const openWorkout = (w: PlannedWorkout) => onSelectWorkout(w, activityFor(w));

  // Swaps only apply to an existing plan; days they involve get a small accent dot in the calendar
  const pendingSwaps = plan ? swaps.filter(s => s.status === 'pending') : [];
  const swapDates = new Set(pendingSwaps.flatMap(s => [s.activityDate, s.proposedSwapDate]));

  const goal = plan ? goals.find(g => g.id === plan.goalId) : undefined;
  const nextWorkout = allWorkouts.find(w => w.date > today && !isRest(w));

  const stravaNote = !isStravaConnected && (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-xl border border-line px-4 py-2">
      <p className="flex items-center gap-2 text-[13px] text-ink-2">
        <StravaDot className="w-2 h-2" />
        Connect Strava to see your runs here and tick off workouts automatically.
      </p>
      <Button variant="ghost" size="sm" onClick={onConnectStrava} className="-mr-2">
        Connect Strava
      </Button>
    </div>
  );

  const calendar = (
    <CalendarSection
      today={today}
      hasPlan={Boolean(plan)}
      workoutsByDate={workoutsByDate}
      activitiesByDate={activitiesByDate}
      swapDates={swapDates}
      onOpenWorkout={openWorkout}
      onSelectActivity={onSelectActivity}
    />
  );

  const buildCard = planBuild ? <PlanBuildCard build={planBuild} onRetry={onGoToGoals} /> : null;

  if (!plan) {
    const firstGoal = goals[0];
    return (
      <div>
        <PageHeader title="Plan" />
        <div className="space-y-10">
          {buildCard}
          {planBuild?.status !== 'running' && <Card>
            {firstGoal ? (
              <EmptyState
                icon={<CalendarDays className="w-[18px] h-[18px]" />}
                title={`Build a plan for ${firstGoal.title}`}
                description={
                  firstGoal.targetDate
                    ? `The coach lays out your workouts week by week up to race day on ${formatLongDate(parseYMD(firstGoal.targetDate.slice(0, 10)))}.`
                    : 'The coach lays out your workouts week by week up to race day.'
                }
                action={
                  <Button variant="primary" onClick={onGoToGoals}>
                    Build plan
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={<CalendarDays className="w-[18px] h-[18px]" />}
                title="Get a training plan"
                description="Add your next race and the coach builds a plan around it."
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button variant="primary" onClick={onGoToGoals}>
                      Add a goal
                    </Button>
                    <Button variant="ghost" onClick={() => onAskCoach('Help me set a race goal and build a plan.')}>
                      Ask the coach
                    </Button>
                  </div>
                }
              />
            )}
          </Card>}
          <div className="space-y-4">
            {stravaNote}
            {calendar}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title={plan.goalTitle || plan.title || 'Plan'}
        description={planSummary(plan, goal, today)}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" icon={<CalendarPlus className="w-4 h-4" />} onClick={onDownloadCalendar}>
              Add to calendar
            </Button>
            <Button icon={<MessageCircle className="w-4 h-4" />} onClick={() => onAskCoach('')}>
              Adjust with coach
            </Button>
          </div>
        }
      />

      <div className="space-y-10">
        {buildCard}
        {pendingSwaps.length > 0 && (
          <SuggestedChanges swaps={pendingSwaps} onAccept={onAcceptSwap} onDismiss={onDismissSwap} />
        )}

        <TodaySection
          plan={plan}
          today={today}
          workouts={workoutsByDate.get(today) ?? []}
          activities={activitiesByDate.get(today) ?? []}
          nextWorkout={nextWorkout}
          matchedActivity={activityFor}
          onOpenWorkout={openWorkout}
          onSelectActivity={onSelectActivity}
          readiness={readiness}
          onAskCoach={onAskCoach}
          onOpenSleep={onOpenSleep}
        />

        <WeeklyReviewSection
          apiFetch={apiFetch}
          planBuilding={planBuild?.status === 'running'}
          onAdjustPlan={onAdjustPlan}
          onAskCoach={onAskCoach}
        />

        <WeekSection
          today={today}
          workoutsByDate={workoutsByDate}
          activitiesByDate={activitiesByDate}
          matchedActivity={activityFor}
          onOpenWorkout={openWorkout}
          onSelectActivity={onSelectActivity}
        />

        <FitnessSection apiFetch={apiFetch} planKey={`${plan.id}:${activities.length}`} />

        <PredictionSection
          apiFetch={apiFetch}
          goalId={plan.goalId}
          reloadKey={`${activities.length}:${profileKey}`}
          onUseThreshold={onUseThreshold}
        />

        <BlockedDaysCard plan={plan} apiFetch={apiFetch} onChanged={onPlanChanged} />

        <PlanSettingsCard plan={plan} apiFetch={apiFetch} onChanged={onPlanChanged} />

        <PlanBasis plan={plan} />

        <div className="space-y-4">
          {stravaNote}
          {calendar}
        </div>
      </div>
    </div>
  );
};
