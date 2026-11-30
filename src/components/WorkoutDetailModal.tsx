import React from 'react';
import { Check, ExternalLink, MessageCircle } from 'lucide-react';
import { PlannedWorkout, StravaActivity, WorkoutStep } from '../types';
import { Badge, Button, Modal, Stat, cx } from './ui';
import {
  activityLocalDate,
  formatDuration,
  formatKm,
  formatLongDate,
  formatMinutes,
  formatPace,
  isRest,
  metersToKm,
  parseYMD,
  toYMD,
  workoutStyle,
} from '../lib/format';
import { ActivityRow } from './ActivityRow';

interface WorkoutDetailModalProps {
  workout: PlannedWorkout | null;
  // The day's Strava activities, the ones counted toward this workout first
  activities: StravaActivity[];
  onClose: () => void;
  onToggleStatus: (workoutId: string, currentStatus: string) => void;
  onAskCoach: (question: string) => void;
  // Opens an activity in the same view as everywhere else in the app
  onOpenActivity: (activity: StravaActivity) => void;
}

const stravaUrl = (id: number) => `https://www.strava.com/activities/${id}`;

const StravaLink: React.FC<{ id: number }> = ({ id }) => (
  <a
    href={stravaUrl(id)}
    target="_blank"
    rel="noopener noreferrer"
    className="inline-flex items-center gap-1 rounded text-[13px] font-medium text-strava hover:underline underline-offset-2 shrink-0"
  >
    View on Strava
    <ExternalLink className="w-3.5 h-3.5" />
  </a>
);

const STEP_KIND: Record<WorkoutStep['kind'], string> = {
  warmup: 'Warm-up',
  work: '',
  recovery: 'Recovery',
  cooldown: 'Cool-down',
  steady: '',
};

const INTENSITY_LABEL: Record<WorkoutStep['intensity'], string> = {
  recovery: 'jog',
  easy: 'easy',
  marathon: 'marathon pace',
  threshold: 'threshold',
  interval: 'interval pace',
  repetition: 'fast, relaxed',
};

const stepAmount = (step: WorkoutStep) =>
  step.distanceKm ? formatKm(step.distanceKm) : step.durationMin ? formatMinutes(step.durationMin) : '';

// The session step by step: amount, what it is, and the targets from the athlete's zones
const StepList: React.FC<{ steps: WorkoutStep[]; nested?: boolean }> = ({ steps, nested }) => (
  <ol className={cx(nested ? 'mt-1.5 space-y-1.5 border-l-2 border-line pl-3' : 'divide-y divide-line border-y border-line')}>
    {steps.map((step, i) =>
      step.repeat && step.steps?.length ? (
        <li key={i} className={cx(!nested && 'py-2.5')}>
          <span className="text-sm font-medium text-ink tabular-nums">{step.repeat} ×</span>
          <StepList steps={step.steps} nested />
        </li>
      ) : (
        <li key={i} className={cx('grid grid-cols-[4.5rem_1fr] gap-3', !nested && 'py-2.5')}>
          <span className="text-sm font-medium text-ink tabular-nums">{stepAmount(step)}</span>
          <span className="min-w-0 text-sm text-ink-2">
            {step.terrain === 'uphill'
              ? 'Uphill, strong effort with good form'
              : step.terrain === 'downhill'
                ? 'Jog back down'
                : [STEP_KIND[step.kind], INTENSITY_LABEL[step.intensity]].filter(Boolean).join(', ')}
            {(step.targetPace || step.targetHr) && (
              <span className="block text-xs text-ink-3 tabular-nums">
                {[step.targetPace && `${step.targetPace} /km`, step.targetHr].filter(Boolean).join(' · ')}
              </span>
            )}
          </span>
        </li>
      )
    )}
  </ol>
);

export const WorkoutDetailModal: React.FC<WorkoutDetailModalProps> = ({
  workout,
  activities,
  onClose,
  onToggleStatus,
  onAskCoach,
  onOpenActivity,
}) => {
  if (!workout) return null;

  const style = workoutStyle(workout.workoutType);
  const rest = isRest(workout);
  const isCompleted = workout.status === 'completed';
  const today = toYMD(new Date());
  const longDate = formatLongDate(parseYMD(workout.date));

  let status: React.ReactNode = null;
  if (isCompleted) {
    status = (
      <Badge tone="success">
        <Check className="w-3 h-3" />
        Done
      </Badge>
    );
  } else if (!rest) {
    if (workout.status === 'missed' || (workout.date < today && activities.length === 0)) status = <Badge>Missed</Badge>;
    else if (workout.date === today) status = <Badge tone="accent">Today</Badge>;
    else status = <Badge>Planned</Badge>;
  }

  const targets = [
    { label: 'Distance', value: workout.targetDistanceKm > 0 ? formatKm(workout.targetDistanceKm) : '' },
    { label: 'Duration', value: workout.targetDurationMin > 0 ? formatMinutes(workout.targetDurationMin) : '' },
    { label: 'Pace', value: workout.targetPace ?? '' },
    { label: 'Heart rate', value: workout.targetHrZone ?? '' },
  ].filter(t => t.value);

  const structure = [
    { label: 'Warm-up', text: workout.warmup },
    { label: 'Main set', text: workout.mainSet },
    { label: 'Cool-down', text: workout.cooldown },
  ].filter((row): row is { label: string; text: string } => Boolean(row.text));

  const askCoach = () => {
    onAskCoach(
      rest
        ? `What should I do on my rest day, ${longDate}?`
        : `Can you give me pacing and fueling advice for my "${workout.title}"${
            workout.targetDistanceKm > 0 ? ` (${formatKm(workout.targetDistanceKm)})` : ''
          } on ${longDate}?`
    );
    onClose();
  };

  const counted = new Set(workout.matchedActivityIds ?? (workout.matchedActivityId != null ? [workout.matchedActivityId] : []));
  const completedWith = activities.filter(a => counted.has(a.id));
  const otherActivities = activities.filter(a => !counted.has(a.id));

  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      title={workout.title}
      description={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className={cx('w-2 h-2 rounded-full', style.dot)} />
            {style.label}
          </span>
          <span className="text-ink-3" aria-hidden="true">
            ·
          </span>
          <span>{longDate}</span>
          {status && (
            <>
              <span className="text-ink-3" aria-hidden="true">
                ·
              </span>
              {status}
            </>
          )}
        </span>
      }
      footer={
        <>
          <Button variant="ghost" className="mr-auto -ml-2" icon={<MessageCircle className="w-4 h-4" />} onClick={askCoach}>
            Ask the coach
          </Button>
          {isCompleted ? (
            <Button variant="secondary" onClick={() => onToggleStatus(workout.id, workout.status)}>
              Mark as not done
            </Button>
          ) : (
            <Button
              variant="primary"
              icon={<Check className="w-4 h-4" />}
              onClick={() => onToggleStatus(workout.id, workout.status)}
            >
              Mark as done
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-6 pt-2">
        {rest ? (
          <p className="text-sm text-ink-2">No targets today. Rest lets your body absorb the training; an easy walk is fine.</p>
        ) : (
          targets.length > 0 && (
            <div className="flex flex-wrap gap-x-10 gap-y-3">
              {targets.map(t => (
                <Stat key={t.label} label={t.label} value={t.value} />
              ))}
            </div>
          )
        )}

        {workout.description && (
          <p className="text-sm text-ink leading-relaxed whitespace-pre-line">{workout.description}</p>
        )}

        {workout.steps && workout.steps.length > 0 ? (
          <section aria-labelledby="workout-steps">
            <h3 id="workout-steps" className="mb-1.5 text-[13px] font-medium text-ink">
              Session
            </h3>
            <StepList steps={workout.steps} />
          </section>
        ) : structure.length > 0 && (
          <dl className="border-y border-line divide-y divide-line">
            {structure.map(row => (
              <div key={row.label} className="grid grid-cols-[5.5rem_1fr] gap-3 py-2.5">
                <dt className="text-[13px] text-ink-3">{row.label}</dt>
                <dd className="text-sm text-ink-2 leading-relaxed">{row.text}</dd>
              </div>
            ))}
          </dl>
        )}

        {workout.coachNotes && (
          <div className="rounded-lg bg-surface-2 px-4 py-3">
            <div className="text-xs font-medium text-ink-3">Coach notes</div>
            <p className="mt-1 text-sm text-ink-2 leading-relaxed">{workout.coachNotes}</p>
          </div>
        )}

        {workout.ifTired && !rest && (
          <div className="rounded-lg border border-line px-4 py-3">
            <div className="text-xs font-medium text-ink-3">If you're tired</div>
            <p className="mt-1 text-sm text-ink-2 leading-relaxed">{workout.ifTired}</p>
          </div>
        )}

        {completedWith.length > 0 && (
          <section aria-labelledby="workout-completed-with">
            <h3 id="workout-completed-with" className="text-[13px] font-medium text-ink">
              Completed with
            </h3>
            {workout.compliance?.summary && <p className="mt-0.5 text-xs text-ink-3">{workout.compliance.summary}</p>}
            <div className="mt-1">
              {completedWith.map(a => (
                <ActivityRow key={a.id} activity={a} onSelect={onOpenActivity} />
              ))}
            </div>
          </section>
        )}
        {otherActivities.length > 0 && (
          <section aria-labelledby="workout-other-activities">
            <h3 id="workout-other-activities" className="text-[13px] font-medium text-ink">
              {completedWith.length > 0 ? 'Also on Strava this day' : 'On Strava this day'}
            </h3>
            <div className="mt-1">
              {otherActivities.map(a => (
                <ActivityRow key={a.id} activity={a} onSelect={onOpenActivity} />
              ))}
            </div>
          </section>
        )}
        {completedWith.length === 0 && workout.matchedActivityId != null && (
          <div className="flex items-center justify-between gap-3 text-[13px] text-ink-2">
            <span className="flex items-center gap-2">
              <span aria-hidden="true" className="w-2 h-2 rounded-full bg-strava" />
              Matched to a Strava activity
            </span>
            <StravaLink id={workout.matchedActivityId} />
          </div>
        )}
      </div>
    </Modal>
  );
};
