// Formatting and workout-style helpers shared by all screens.
import { PlannedWorkout, StravaActivity } from '../types';

// ---------- Dates ----------

// YYYY-MM-DD in local time
export function toYMD(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Parses YYYY-MM-DD as a local calendar date (noon, so DST shifts never change the day)
export function parseYMD(ymd: string): Date {
  return new Date(`${ymd}T12:00:00`);
}

// Strava's start_date_local is the athlete's wall-clock time with a misleading trailing Z
export function activityLocalDate(activity: StravaActivity): Date {
  return new Date(activity.start_date_local.replace(/Z$/, ''));
}

export function activityYMD(activity: StravaActivity): string {
  return activity.start_date_local.slice(0, 10);
}

export function startOfWeek(d: Date): Date {
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday;
}

export function addDays(d: Date, days: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + days);
  return next;
}

export const formatWeekday = (d: Date, style: 'short' | 'long' = 'short') =>
  d.toLocaleDateString('en-US', { weekday: style });

export const formatDayMonth = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export const formatLongDate = (d: Date) =>
  d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

export function daysUntil(ymd: string): number {
  const today = parseYMD(toYMD(new Date()));
  return Math.round((parseYMD(ymd).getTime() - today.getTime()) / 86400000);
}

// ---------- Numbers ----------

export const formatKm = (km: number) => `${Number.isInteger(km) ? km : km.toFixed(1)} km`;

export const metersToKm = (m: number) => Math.round(m / 100) / 10;

export function formatDuration(totalSec: number): string {
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = Math.floor(totalSec % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

// Short duration like "1h 05m" or "48 min"
export function formatMinutes(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = Math.round(totalMin % 60);
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m} min`;
}

export function formatPace(speedMps: number): string {
  if (!speedMps) return '–';
  const secPerKm = Math.round(1000 / speedMps);
  return `${Math.floor(secPerKm / 60)}:${String(secPerKm % 60).padStart(2, '0')} /km`;
}

// ---------- Workout types ----------

export interface WorkoutStyle {
  label: string;
  dot: string; // background class for a small color dot or bar
  text: string; // text color class
  soft: string; // tinted background class
}

const STYLES: Record<string, WorkoutStyle> = {
  easy: { label: 'Easy', dot: 'bg-w-easy', text: 'text-w-easy', soft: 'bg-w-easy/10' },
  long: { label: 'Long run', dot: 'bg-w-long', text: 'text-w-long', soft: 'bg-w-long/10' },
  tempo: { label: 'Tempo', dot: 'bg-w-tempo', text: 'text-w-tempo', soft: 'bg-w-tempo/10' },
  interval: { label: 'Intervals', dot: 'bg-w-interval', text: 'text-w-interval', soft: 'bg-w-interval/10' },
  rest: { label: 'Rest', dot: 'bg-w-rest', text: 'text-ink-3', soft: 'bg-surface-2' },
  cross: { label: 'Cross-training', dot: 'bg-w-cross', text: 'text-w-cross', soft: 'bg-w-cross/10' },
};

const TYPE_TO_STYLE: Record<PlannedWorkout['workoutType'], keyof typeof STYLES> = {
  recovery: 'easy',
  easy: 'easy',
  aerobic: 'easy',
  long_run: 'long',
  tempo: 'tempo',
  threshold: 'tempo',
  race_pace: 'tempo',
  intervals: 'interval',
  rest: 'rest',
  cross: 'cross',
};

const TYPE_LABELS: Record<PlannedWorkout['workoutType'], string> = {
  recovery: 'Recovery',
  easy: 'Easy',
  aerobic: 'Aerobic',
  long_run: 'Long run',
  tempo: 'Tempo',
  threshold: 'Threshold',
  race_pace: 'Race pace',
  intervals: 'Intervals',
  rest: 'Rest',
  cross: 'Cross-training',
};

export function workoutStyle(type: PlannedWorkout['workoutType']): WorkoutStyle {
  const style = STYLES[TYPE_TO_STYLE[type] ?? 'easy'];
  return { ...style, label: TYPE_LABELS[type] ?? style.label };
}

// Legend entries for the calendar
export const WORKOUT_LEGEND = (['easy', 'long', 'tempo', 'interval'] as const).map(key => STYLES[key]);

export const isRest = (w: PlannedWorkout) => w.workoutType === 'rest' || w.sport === 'Rest';
