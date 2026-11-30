// Which planned workout an activity counts toward, and a way to choose another one (or none) when the
// automatic matching got it wrong
import React, { useEffect, useState } from 'react';
import { Check, CircleCheck, CircleDashed } from 'lucide-react';
import { PlannedWorkout, StravaActivity } from '../types';
import { Button, Spinner, cx } from './ui';
import { formatDayMonth, formatWeekday, parseYMD } from '../lib/format';

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

interface LinkOption {
  id: string;
  title: string;
  date: string;
  status: PlannedWorkout['status'];
  // Completed by an activity from another day, which would no longer count
  countsOtherActivity: boolean;
}

interface LinkOptions {
  inPlan: boolean;
  current: string | null;
  options: LinkOption[];
}

const dayLabel = (ymd: string) => {
  const d = parseYMD(ymd);
  return `${formatWeekday(d)}, ${formatDayMonth(d)}`;
};

export const WorkoutLink: React.FC<{
  activity: StravaActivity;
  matchedWorkout?: PlannedWorkout;
  apiFetch: ApiFetch;
  onChange: (activityId: number, workoutId: string | null) => Promise<boolean>;
}> = ({ activity, matchedWorkout, apiFetch, onChange }) => {
  const [options, setOptions] = useState<LinkOptions | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiFetch(`/api/activities/${activity.id}/workout`)
      .then(res => (res.ok ? res.json() : null))
      .then(json => !cancelled && setOptions(json))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [apiFetch, activity.id, activity.matchedWorkoutId]);

  // Outside the plan there is nothing to count toward
  if (!matchedWorkout && !options?.inPlan) return null;

  const choose = async (workoutId: string | null) => {
    setSaving(workoutId ?? 'none');
    const ok = await onChange(activity.id, workoutId);
    setSaving(null);
    if (ok) setChoosing(false);
  };

  return (
    <div className={cx('rounded-lg px-3.5 py-3', matchedWorkout ? 'bg-success/10' : 'bg-surface-2')}>
      <div className="flex items-start gap-2.5">
        {matchedWorkout ? (
          <CircleCheck className="w-4 h-4 text-success mt-0.5 shrink-0" aria-hidden="true" />
        ) : (
          <CircleDashed className="w-4 h-4 text-ink-3 mt-0.5 shrink-0" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1 text-sm">
          <div className="text-ink">
            {matchedWorkout ? (
              <>
                Counts as <span className="font-medium">{matchedWorkout.title}</span>
              </>
            ) : (
              'Not counted toward your plan'
            )}
          </div>
          {matchedWorkout?.compliance?.summary && <p className="text-[13px] text-ink-2 mt-0.5">{matchedWorkout.compliance.summary}</p>}
        </div>
        {options?.inPlan && (
          <Button variant="ghost" size="sm" onClick={() => setChoosing(c => !c)} aria-expanded={choosing} className="-my-1 -mr-2 shrink-0">
            {choosing ? 'Cancel' : matchedWorkout ? 'Change' : 'Choose workout'}
          </Button>
        )}
      </div>

      {choosing && options && (
        <div className="mt-3 pl-6.5">
          <p className="text-[13px] text-ink-2 mb-2">
            Which session was this? A workout from another day moves to {dayLabel(activity.start_date_local.slice(0, 10))}.
          </p>
          <ul className="space-y-1" aria-label="Planned workouts">
            {options.options.map(o => {
              const current = o.id === options.current;
              return (
                <li key={o.id}>
                  <button
                    type="button"
                    onClick={() => !current && void choose(o.id)}
                    disabled={saving !== null}
                    aria-current={current || undefined}
                    className={cx(
                      'w-full flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors disabled:opacity-60',
                      current ? 'border-success/40 bg-surface' : 'border-line bg-surface hover:border-line-strong'
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="text-ink-3 tabular-nums">{dayLabel(o.date)}</span> · <span className="text-ink">{o.title}</span>
                      {o.countsOtherActivity && <span className="block text-xs text-ink-3">Done with another activity, which would no longer count</span>}
                    </span>
                    {saving === o.id ? <Spinner className="w-3.5 h-3.5" /> : current && <Check className="w-4 h-4 text-success" aria-label="Current" />}
                  </button>
                </li>
              );
            })}
            <li>
              <button
                type="button"
                onClick={() => void choose(null)}
                disabled={saving !== null || (!options.current && Boolean(activity.matchLocked))}
                className="w-full flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-left text-sm text-ink-2 hover:border-line-strong transition-colors disabled:opacity-60"
              >
                <span className="flex-1">None of these</span>
                {saving === 'none' && <Spinner className="w-3.5 h-3.5" />}
              </button>
            </li>
          </ul>
        </div>
      )}
    </div>
  );
};
