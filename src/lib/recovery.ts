// Recovery values from the athlete's Garmin, as short text
import { Readiness, RecoveryDay } from '../types';

export const sleepHours = (seconds: number) => {
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')} h`;
};

const HRV_STATUS: Record<string, string> = { BALANCED: 'balanced', UNBALANCED: 'unbalanced', LOW: 'low', POOR: 'poor' };

// "HRV 56 ms (balanced) · Sleep 7:42 h (84) · Resting HR 47 · Body Battery 85"
export function recoveryValues(day: Pick<RecoveryDay, 'hrv' | 'hrvStatus' | 'sleepSeconds' | 'sleepScore' | 'restingHr' | 'bodyBattery'>): string[] {
  const values: string[] = [];
  if (day.hrv !== undefined) values.push(`HRV ${Math.round(day.hrv)} ms${day.hrvStatus && HRV_STATUS[day.hrvStatus] ? ` (${HRV_STATUS[day.hrvStatus]})` : ''}`);
  if (day.sleepSeconds !== undefined) values.push(`Sleep ${sleepHours(day.sleepSeconds)}${day.sleepScore !== undefined ? ` (${day.sleepScore})` : ''}`);
  if (day.restingHr !== undefined) values.push(`Resting HR ${day.restingHr}`);
  if (day.bodyBattery !== undefined) values.push(`Body Battery ${day.bodyBattery}`);
  return values;
}

export const READINESS_LABELS: Record<Readiness['level'], string> = { good: 'Well recovered', fair: 'Partly recovered', low: 'Recovery is low' };
