// Personal bests and shoe mileage, from Strava. A best effort is the fastest stretch of a standard distance
// inside a run, which Strava works out for every run it has (only in the detailed activity, one request per
// run). Shoes come with the detailed athlete, which needs the profile:read_all permission.
import { BestEffort, DatabaseSchema, Shoe, StravaActivity } from './types.js';
import { isRun } from './runAnalysis.js';

export const RECORD_DISTANCES = [
  { meters: 1000, label: '1 km' },
  { meters: 1609.34, label: '1 mile' },
  { meters: 5000, label: '5 km' },
  { meters: 10000, label: '10 km' },
  { meters: 21097.5, label: 'Half marathon' },
  { meters: 42195, label: 'Marathon' },
];

// Strava's distances are rounded differently (1609.3, 21097, …)
function recordDistance(meters: number) {
  return RECORD_DISTANCES.find(d => Math.abs(meters - d.meters) / d.meters < 0.01);
}

// Strava's best efforts, kept only for the distances shown
export function toBestEfforts(raw: any[]): BestEffort[] {
  const efforts: BestEffort[] = [];
  for (const effort of raw) {
    const distance = recordDistance(Number(effort?.distance));
    const seconds = Number(effort?.elapsed_time);
    if (!distance || !(seconds > 0)) continue;
    efforts.push({ meters: distance.meters, seconds, prRank: Number.isInteger(effort.pr_rank) ? effort.pr_rank : null });
  }
  return efforts;
}

// Runs whose best efforts haven't been fetched yet
export const needsBestEfforts = (a: StravaActivity) => isRun(a) && a.distance >= 1000 && a.bestEfforts === undefined;

export interface PersonalBest {
  label: string;
  meters: number;
  seconds: number;
  activityId: number;
  activityName: string;
  date: string; // YYYY-MM-DD, local
}

export function personalBests(activities: StravaActivity[]): PersonalBest[] {
  const bests = new Map<number, PersonalBest>();
  for (const activity of activities) {
    for (const effort of activity.bestEfforts ?? []) {
      const current = bests.get(effort.meters);
      // The earlier run keeps a tie, as on Strava
      const date = activity.start_date_local.slice(0, 10);
      if (current && (current.seconds < effort.seconds || (current.seconds === effort.seconds && current.date <= date))) continue;
      bests.set(effort.meters, {
        label: recordDistance(effort.meters)!.label,
        meters: effort.meters,
        seconds: effort.seconds,
        activityId: activity.id,
        activityName: activity.name,
        date,
      });
    }
  }
  return RECORD_DISTANCES.map(d => bests.get(d.meters)).filter((b): b is PersonalBest => Boolean(b));
}

// The distances a run set an all-time best for, as Strava ranked it when the run was uploaded; shortest first
export function newBests(activity: StravaActivity): { label: string; seconds: number }[] {
  return (activity.bestEfforts ?? [])
    .filter(e => e.prRank === 1)
    .sort((a, b) => a.meters - b.meters)
    .map(e => ({ label: recordDistance(e.meters)!.label, seconds: e.seconds }));
}

export function formatTime(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// ---------- Shoes ----------

// When shoes are usually worn out; Strava has no such setting
export const SHOE_LIFE_KM = 700;
const SHOES_FRESH_MS = 6 * 3600 * 1000;

// Strava's shoe list from the detailed athlete; null when the connection lacks the permission for it
export function toShoes(athlete: any): Shoe[] | null {
  if (!Array.isArray(athlete?.shoes)) return null;
  return athlete.shoes
    .filter((s: any) => typeof s?.id === 'string')
    .map((s: any) => ({
      id: s.id,
      name: String(s.name || [s.brand_name, s.model_name].filter(Boolean).join(' ') || 'Shoe'),
      meters: Number(s.distance) || 0,
      primary: Boolean(s.primary),
      retired: Boolean(s.retired),
    }));
}

// The list needs refreshing when it is old or a run was recorded since
export function shoesStale(db: DatabaseSchema, now = new Date()): boolean {
  const fetchedAt = db.shoes?.fetchedAt;
  if (!fetchedAt) return true;
  if (now.getTime() - Date.parse(fetchedAt) > SHOES_FRESH_MS) return true;
  return db.activities.some(a => isRun(a) && Date.parse(a.start_date) + a.elapsed_time * 1000 > Date.parse(fetchedAt));
}
