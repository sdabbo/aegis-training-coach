import React, { Suspense, lazy, useEffect, useState } from 'react';
import { CircleCheck, ExternalLink } from 'lucide-react';
import { ActivityFeedback, Feeling, PlannedWorkout, StravaActivity } from '../types';
import { Button, Modal, Stat, cx, textareaClass } from './ui';
import { activityLocalDate, formatDuration, formatLongDate, formatPace } from '../lib/format';
import { RunComparison } from './RunComparison';
import { ActivitySummits, useActivityRoute } from './SummitPhotos';
import { WorkoutLink } from './WorkoutLink';

// MapLibre loads only when a dialog shows a route
const ActivityRouteMap = lazy(() => import('./map/ActivityRouteMap'));
const MOUNTAIN_SPORTS = ['hike', 'trailrun', 'backcountryski', 'snowshoe', 'rockclimbing', 'alpineski', 'nordicski'];

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;
// Without an API (no signed-in user) the dialog shows no route
const noApi: ApiFetch = () => Promise.reject(new Error('offline'));

export type FeedbackInput = Pick<ActivityFeedback, 'effort' | 'feeling' | 'note'>;

interface ActivityDetailModalProps {
  activity: StravaActivity;
  matchedWorkout?: PlannedWorkout;
  onClose: () => void;
  onSaveFeedback?: (activityId: number, feedback: FeedbackInput) => Promise<void>;
  // Loads the run's recording and its comparison with the plan
  apiFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  // Counts the activity toward another planned workout, or none; resolves false when it failed
  onChangeWorkout?: (activityId: number, workoutId: string | null) => Promise<boolean>;
}

const FEELINGS: { value: Feeling; label: string }[] = [
  { value: 'great', label: 'Great' },
  { value: 'good', label: 'Good' },
  { value: 'ok', label: 'OK' },
  { value: 'tired', label: 'Tired' },
  { value: 'exhausted', label: 'Exhausted' },
];

// Perceived exertion on the 1-10 scale
function effortLabel(effort: number): string {
  if (effort <= 2) return 'very easy';
  if (effort <= 4) return 'easy';
  if (effort <= 6) return 'moderate';
  if (effort <= 8) return 'hard';
  if (effort === 9) return 'very hard';
  return 'all out';
}

const chipClass = (selected: boolean) =>
  cx(
    'h-8 rounded-full border text-[13px] font-medium transition-colors',
    selected ? 'bg-primary text-primary-fg border-primary' : 'bg-surface text-ink-2 border-line hover:text-ink hover:border-line-strong'
  );

// The athlete's check-in: the coach and the weekly review use it alongside heart rate and pace
const CheckIn: React.FC<{
  activity: StravaActivity;
  onSave: (activityId: number, feedback: FeedbackInput) => Promise<void>;
}> = ({ activity, onSave }) => {
  const [feeling, setFeeling] = useState<Feeling | undefined>(activity.feedback?.feeling);
  const [effort, setEffort] = useState<number | undefined>(activity.feedback?.effort);
  const [note, setNote] = useState(activity.feedback?.note ?? '');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const dirty =
    feeling !== activity.feedback?.feeling || effort !== activity.feedback?.effort || note.trim() !== (activity.feedback?.note ?? '');
  const change = <T,>(setter: (value: T) => void) => (value: T) => {
    setter(value);
    setSaved(false);
  };

  const save = async () => {
    setSaving(true);
    try {
      await onSave(activity.id, { feeling, effort, note: note.trim() || undefined });
      setSaved(true);
    } catch {
      // The app shows the error
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="border-t border-line pt-4" aria-labelledby="checkin-title">
      <h3 id="checkin-title" className="text-[13px] font-medium text-ink">
        How did it feel?
      </h3>
      <div role="radiogroup" aria-label="How you felt" className="mt-2 flex flex-wrap gap-1.5">
        {FEELINGS.map(f => (
          <button
            key={f.value}
            type="button"
            role="radio"
            aria-checked={feeling === f.value}
            onClick={() => change(setFeeling)(feeling === f.value ? undefined : f.value)}
            className={cx(chipClass(feeling === f.value), 'px-3')}
          >
            {f.label}
          </button>
        ))}
      </div>

      <p className="mt-4 text-[13px] font-medium text-ink">
        Effort{effort ? <span className="font-normal text-ink-2"> · {effort} of 10, {effortLabel(effort)}</span> : null}
      </p>
      <div role="radiogroup" aria-label="Effort from 1 (very easy) to 10 (all out)" className="mt-2 grid grid-cols-10 gap-1">
        {Array.from({ length: 10 }, (_, i) => i + 1).map(value => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={effort === value}
            aria-label={`${value}, ${effortLabel(value)}`}
            onClick={() => change(setEffort)(effort === value ? undefined : value)}
            className={cx(chipClass(effort === value), 'tabular-nums')}
          >
            {value}
          </button>
        ))}
      </div>

      <textarea
        rows={2}
        value={note}
        maxLength={500}
        onChange={e => change(setNote)(e.target.value)}
        placeholder="Anything worth noting? Legs, sleep, niggles…"
        aria-label="Note"
        className={cx(textareaClass, 'mt-3')}
      />
      <div className="mt-2 flex items-center justify-end gap-3">
        {saved && !dirty && <span className="text-[13px] text-success">Saved</span>}
        <Button variant="secondary" size="sm" disabled={!dirty} loading={saving} onClick={save}>
          Save
        </Button>
      </div>
    </section>
  );
};

const PACE_SPORTS = ['run', 'trailrun', 'virtualrun', 'walk', 'hike'];

const SPORT_NAMES: Record<string, string> = {
  ebikeride: 'E-bike ride',
  emountainbikeride: 'E-mountain bike ride',
};

// "TrailRun" -> "Trail run"
function sportLabel(raw: string): string {
  if (SPORT_NAMES[raw.toLowerCase()]) return SPORT_NAMES[raw.toLowerCase()];
  const words = raw.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const RUN_SPORTS = ['run', 'trailrun', 'virtualrun'];

export const ActivityDetailModal: React.FC<ActivityDetailModalProps> = ({ activity, matchedWorkout, onClose, onSaveFeedback, apiFetch, onChangeWorkout }) => {
  // Opened from the notification after a run (…#checkin): the check-in comes first
  const [checkInFirst] = useState(() => window.location.hash === '#checkin');
  useEffect(() => {
    if (window.location.hash === '#checkin') {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    }
  }, []);
  const rawSport = activity.sport_type || activity.type || 'Activity';
  const sport = rawSport.toLowerCase();
  const isPaceSport = PACE_SPORTS.includes(sport);
  const isSwim = sport.includes('swim');
  const isRunLike = sport.includes('run');
  const hasDistance = activity.distance > 0;

  const start = activityLocalDate(activity);
  const sameYear = start.getFullYear() === new Date().getFullYear();
  const dateLabel = `${formatLongDate(start)}${sameYear ? '' : `, ${start.getFullYear()}`}`;
  const timeLabel = start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

  const stats: { label: string; value: string; hint?: string }[] = [];
  if (hasDistance) {
    stats.push({ label: 'Distance', value: `${(activity.distance / 1000).toFixed(2)} km` });
  }
  stats.push({ label: 'Moving time', value: formatDuration(activity.moving_time) });
  if (hasDistance && activity.average_speed) {
    if (isPaceSport) {
      stats.push({ label: 'Avg pace', value: formatPace(activity.average_speed) });
    } else if (isSwim) {
      const sec = Math.round(100 / activity.average_speed);
      stats.push({ label: 'Avg pace', value: `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} /100 m` });
    } else {
      stats.push({
        label: 'Avg speed',
        value: `${(activity.average_speed * 3.6).toFixed(1)} km/h`,
        hint: activity.max_speed ? `Max ${(activity.max_speed * 3.6).toFixed(1)} km/h` : undefined,
      });
    }
  }
  if (hasDistance) {
    stats.push({ label: 'Elevation', value: `${Math.round(activity.total_elevation_gain)} m` });
  }
  if (activity.average_heartrate) {
    stats.push({
      label: 'Heart rate',
      value: `${Math.round(activity.average_heartrate)} bpm`,
      hint: activity.max_heartrate ? `Max ${Math.round(activity.max_heartrate)} bpm` : undefined,
    });
  }
  if (activity.average_cadence) {
    // Strava reports running cadence per leg
    const cadence = Math.round(activity.average_cadence * (isRunLike ? 2 : 1));
    stats.push({ label: 'Cadence', value: `${cadence} ${isRunLike ? 'spm' : 'rpm'}` });
  }
  if (activity.suffer_score) {
    stats.push({ label: 'Relative effort', value: String(activity.suffer_score) });
  }
  if (activity.elapsed_time > activity.moving_time + 60) {
    stats.push({ label: 'Elapsed time', value: formatDuration(activity.elapsed_time) });
  }

  // What the athlete's Garmin recorded beyond Strava's numbers
  const garmin = activity.garmin;
  const effectLabel = garmin?.effectLabel?.toLowerCase().replace(/_/g, ' ').replace('vo2max', 'VO2 max');
  const garminStats: { label: string; value: string; hint?: string }[] = [];
  if (garmin) {
    if (garmin.aerobicEffect !== undefined) {
      garminStats.push({
        label: 'Training effect',
        value: `${garmin.aerobicEffect.toFixed(1)} / ${(garmin.anaerobicEffect ?? 0).toFixed(1)}`,
        hint: `Aerobic / anaerobic${effectLabel ? ` · ${effectLabel}` : ''}`,
      });
    }
    if (garmin.trainingLoad !== undefined) garminStats.push({ label: 'Training load', value: String(Math.round(garmin.trainingLoad)) });
    if (garmin.avgPower !== undefined) {
      garminStats.push({ label: 'Power', value: `${Math.round(garmin.avgPower)} W`, hint: garmin.normPower ? `Normalized ${Math.round(garmin.normPower)} W` : undefined });
    }
    if (garmin.groundContactMs !== undefined) garminStats.push({ label: 'Ground contact', value: `${Math.round(garmin.groundContactMs)} ms` });
    if (garmin.verticalOscillationCm !== undefined) {
      garminStats.push({
        label: 'Vertical oscillation',
        value: `${garmin.verticalOscillationCm.toFixed(1)} cm`,
        hint: garmin.verticalRatio !== undefined ? `Ratio ${garmin.verticalRatio.toFixed(1)}%` : undefined,
      });
    }
    if (garmin.strideCm !== undefined) garminStats.push({ label: 'Stride length', value: `${(garmin.strideCm / 100).toFixed(2)} m` });
    if (garmin.vo2Max !== undefined) garminStats.push({ label: 'VO2 max', value: String(Math.round(garmin.vo2Max)) });
    if (garmin.bodyBatteryChange !== undefined) {
      garminStats.push({ label: 'Body Battery', value: `${garmin.bodyBatteryChange > 0 ? '+' : garmin.bodyBatteryChange < 0 ? '−' : ''}${Math.abs(garmin.bodyBatteryChange)}` });
    }
  }

  // The route on a map, and a selfie from each summit it reached
  const { route, failed, setPhotos } = useActivityRoute(apiFetch ?? noApi, activity.id);
  const summits = (prompt: boolean) =>
    apiFetch && (
      <ActivitySummits
        apiFetch={apiFetch}
        activityId={activity.id}
        sport={rawSport}
        route={route}
        failed={failed}
        onPhotosChange={setPhotos}
        prompt={prompt}
      />
    );
  const routeMap = apiFetch && route?.polyline && (
    <Suspense fallback={<div className="h-60 sm:h-72 rounded-xl border border-line bg-surface-2" />}>
      <ActivityRouteMap
        apiFetch={apiFetch}
        polyline={route.polyline}
        summits={route.summits}
        photos={route.photos}
        mountains={MOUNTAIN_SPORTS.includes(sport) || route.summits.length > 0}
      />
    </Suspense>
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      title={<span className="break-words">{activity.name}</span>}
      description={`${sportLabel(rawSport)} · ${dateLabel} · ${timeLabel}`}
      footer={
        <a
          href={`https://www.strava.com/activities/${activity.id}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center justify-center gap-2 h-9 px-3.5 rounded-lg bg-strava text-white text-sm font-medium whitespace-nowrap hover:brightness-95 transition-colors"
        >
          View on Strava
          <ExternalLink className="w-4 h-4" aria-hidden="true" />
        </a>
      }
    >
      <div className="space-y-5">
        {checkInFirst && summits(true)}
        {onSaveFeedback && checkInFirst && <CheckIn key={activity.id} activity={activity} onSave={onSaveFeedback} />}

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-6">
          {stats.map(stat => (
            <Stat key={stat.label} label={stat.label} value={stat.value} hint={stat.hint} className="border-t border-line py-3" />
          ))}
        </div>

        {routeMap}

        {apiFetch && onChangeWorkout ? (
          <WorkoutLink activity={activity} matchedWorkout={matchedWorkout} apiFetch={apiFetch} onChange={onChangeWorkout} />
        ) : matchedWorkout && (
          <div className="flex items-start gap-2.5 rounded-lg bg-success/10 px-3.5 py-3">
            <CircleCheck className="w-4 h-4 text-success mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 text-sm">
              <div className="text-ink">
                Counts as <span className="font-medium">{matchedWorkout.title}</span>
              </div>
              {matchedWorkout.compliance?.summary && (
                <p className="text-[13px] text-ink-2 mt-0.5">{matchedWorkout.compliance.summary}</p>
              )}
            </div>
          </div>
        )}

        {garmin && (garminStats.length > 0 || garmin.workoutName) && (
          <section aria-labelledby="garmin-stats-title">
            <h3 id="garmin-stats-title" className="text-xs text-ink-3">
              From your Garmin{garmin.workoutName && <span className="text-ink-2"> · workout {garmin.workoutName}</span>}
            </h3>
            {garminStats.length > 0 && (
              <div className="mt-1 grid grid-cols-2 sm:grid-cols-3 gap-x-6">
                {garminStats.map(stat => (
                  <Stat key={stat.label} label={stat.label} value={stat.value} hint={stat.hint} className="border-t border-line py-3" />
                ))}
              </div>
            )}
          </section>
        )}

        {apiFetch && RUN_SPORTS.includes(sport) && <RunComparison activity={activity} apiFetch={apiFetch} />}

        {!checkInFirst && summits(false)}

        {activity.description && (
          <p className="text-sm text-ink-2 whitespace-pre-wrap break-words">{activity.description}</p>
        )}

        {onSaveFeedback && !checkInFirst && <CheckIn key={activity.id} activity={activity} onSave={onSaveFeedback} />}
      </div>
    </Modal>
  );
};
