// Names for new activities on Strava, in place of "Morning Hike" or "Afternoon Run": a hike gets the tour it
// followed (an OpenStreetMap hiking route such as "Mittenwalder Höhenweg") or else its highest summits, and
// a run that counts as a planned session gets that session's name ("Long run"). Only activities that arrive
// through Strava's webhook as new uploads are named, once each; nothing already on Strava is renamed.
import type { DatabaseSchema, Peak, StravaActivity } from './types.js';
import { decodePolyline } from './geo.js';
import { activitySummits } from './photos.js';
import { findTour } from './tours.js';
import { isRun, workoutFor } from './runAnalysis.js';
import { renameStravaActivity } from './strava.js';

const HIKE_SPORTS = ['Hike'];
const MAX_NAME_LENGTH = 80;
// Strava's own race tag: the athlete names races themselves
const STRAVA_RACE = 1;

export const namingEnabled = (db: DatabaseSchema) => db.activityNaming?.enabled !== false;

// "Alpspitze", "Alpspitze & Osterfelderkopf", "Zugspitze, Schneefernerkopf & Wetterspitze"
export function summitsName(summits: Peak[]): string | null {
  const names = [...summits]
    .sort((a, b) => (b.ele ?? 0) - (a.ele ?? 0))
    .slice(0, 3)
    .map(p => p.name);
  if (names.length === 0) return null;
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} & ${names.at(-1)}`;
}

export async function suggestName(db: DatabaseSchema, activity: StravaActivity): Promise<string | null> {
  const sport = activity.sport_type || activity.type;
  if (HIKE_SPORTS.includes(sport) && activity.summary_polyline) {
    const tour = await findTour(decodePolyline(activity.summary_polyline)).catch(err => {
      console.warn(`Looking up the tour of activity ${activity.id} failed:`, err?.message);
      return null;
    });
    if (tour) return tour;
    const { summits } = await activitySummits(db, activity.id);
    return summitsName(summits);
  }
  if (isRun(activity) && activity.matchedWorkoutId && activity.workout_type !== STRAVA_RACE) {
    return workoutFor(db.trainingPlan, activity)?.title ?? null;
  }
  return null;
}

// Names a new upload on Strava. Called for webhook "create" events only.
export async function nameNewActivity(db: DatabaseSchema, activity: StravaActivity, now = new Date()): Promise<void> {
  if (!namingEnabled(db) || activity.autoNamedAt || db.activityNaming?.needsPermission) return;
  // Connected before the app asked for write access: no use trying
  if (db.stravaAuth.scope && !db.stravaAuth.scope.split(',').includes('activity:write')) {
    db.activityNaming = { enabled: true, needsPermission: true };
    return;
  }
  try {
    const name = (await suggestName(db, activity))?.trim().slice(0, MAX_NAME_LENGTH);
    if (!name || name === activity.name) return;
    if ((await renameStravaActivity(db, activity.id, name)) === 'forbidden') {
      db.activityNaming = { enabled: true, needsPermission: true };
      return;
    }
    activity.nameBefore = activity.name;
    activity.name = name;
    activity.autoNamedAt = now.toISOString();
  } catch (err: any) {
    console.warn(`Naming activity ${activity.id} on Strava failed:`, err?.message);
  }
}
