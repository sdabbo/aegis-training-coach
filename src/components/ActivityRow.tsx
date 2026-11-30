// A Strava activity as a tappable row (name, sport and numbers) that opens the activity view. The Plan tab and
// a workout's card both use it, so an activity always opens the same way.
import React from 'react';
import { ChevronRight } from 'lucide-react';
import { StravaActivity } from '../types';
import { cx } from './ui';
import { formatDuration, formatKm, formatMinutes, formatPace, metersToKm } from '../lib/format';

export const activitySport = (a: StravaActivity) => a.sport_type || a.type;
const isPaceSport = (a: StravaActivity) => /run|walk|hike/i.test(activitySport(a));

// Short label for calendar cells: "8.2 km", or "45 min" for activities without distance
export function activityAmount(a: StravaActivity): string {
  return a.distance > 0 ? formatKm(metersToKm(a.distance)) : formatMinutes(a.moving_time / 60);
}

// "8.2 km · 41:20 · 5:02 /km"
export function activitySummary(a: StravaActivity): string {
  const parts: string[] = [];
  if (a.distance > 0) parts.push(formatKm(metersToKm(a.distance)));
  parts.push(formatDuration(a.moving_time));
  if (a.distance > 0 && isPaceSport(a)) parts.push(formatPace(a.average_speed));
  return parts.join(' · ');
}

export const StravaDot: React.FC<{ className?: string }> = ({ className }) => (
  <span aria-hidden="true" className={cx('w-1.5 h-1.5 rounded-full bg-strava shrink-0', className)} />
);

export const ActivityRow: React.FC<{ activity: StravaActivity; onSelect: (a: StravaActivity) => void }> = ({ activity, onSelect }) => (
  <button
    type="button"
    onClick={() => onSelect(activity)}
    className="w-full flex items-center gap-3 rounded-lg px-2 py-2 -mx-2 text-left hover:bg-surface-2 transition-colors"
  >
    <StravaDot className="w-2 h-2" />
    <span className="min-w-0 flex-1">
      <span className="block text-sm text-ink truncate">{activity.name}</span>
      <span className="block text-[13px] text-ink-3 tabular-nums">
        {activitySport(activity)} · {activitySummary(activity)}
      </span>
    </span>
    <ChevronRight className="w-4 h-4 text-ink-3 shrink-0" />
  </button>
);
