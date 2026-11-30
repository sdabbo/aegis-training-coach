// In-memory user databases backed by the configured store (see storage.ts). The cache is the source of
// truth while the server runs; saves are queued per user and merged, so frequent saves stay cheap.
import { DatabaseSchema, AthleteProfile, StravaAuthConfig, StravaActivity } from './types.js';
import { createStore, DailyUsage, PhotoImages, PhotoSize } from './storage.js';
import type { Peak } from './types.js';
import { markHillSessions } from './zones.js';

const store = createStore();
console.log(`User data is stored in ${store.name}.`);
// Cloud Run sets K_SERVICE; its disk is wiped on every restart
if (process.env.K_SERVICE && store.name !== 'firestore') {
  console.warn('WARNING: running on Cloud Run without STORAGE=firestore. All user data is lost when the instance stops.');
}

// Generate default clean empty dataset for a new user
export function getDefaultDatabase(userId: string = 'default'): DatabaseSchema {
  const defaultAthlete: AthleteProfile = {
    id: userId,
    firstname: '',
    lastname: '',
    restingHeartRate: 55,
    maxHeartRate: 185,
    thresholdPaceMinKm: '5:00',
    preferredUnits: 'km',
    autoSyncDaily: true,
  };

  // App-wide Strava credentials stay in the environment; only per-user overrides are stored here
  const defaultAuth: StravaAuthConfig = {
    clientId: '',
    clientSecret: '',
    isConnected: false,
  };

  return {
    athlete: defaultAthlete,
    stravaAuth: defaultAuth,
    activities: [],
    goals: [],
    trainingPlan: null,
    swapRecommendations: [],
    chatMessages: [],
  };
}

const userCache = new Map<string, DatabaseSchema>();
const loading = new Map<string, Promise<DatabaseSchema>>();

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
}

// Sanitize user database to ensure no stale mock entries
function sanitizeDatabase(db: DatabaseSchema): DatabaseSchema {
  if (!Array.isArray(db.activities)) {
    db.activities = [];
  } else {
    // Strictly deduplicate by activity ID
    const dedupMap = new Map<string, StravaActivity>();
    for (const act of db.activities) {
      if (!act || !act.id) continue;
      const isMock = (act.id >= 9800000 && act.id <= 9800008) || act.id === 99999999;
      if (!isMock && !dedupMap.has(String(act.id))) {
        dedupMap.set(String(act.id), act);
      }
    }
    db.activities = Array.from(dedupMap.values()).sort(
      (a, b) => new Date(b.start_date_local).getTime() - new Date(a.start_date_local).getTime()
    );
  }

  if (!Array.isArray(db.goals)) {
    db.goals = [];
  } else {
    db.goals = db.goals.filter(g => g.id !== 'goal-marathon-2026');
  }

  if (db.trainingPlan && db.trainingPlan.id === 'plan-berlin-sub330') {
    db.trainingPlan = null;
  }
  markHillSessions(db.trainingPlan);

  if (!Array.isArray(db.chatMessages)) {
    db.chatMessages = [];
  } else {
    db.chatMessages = db.chatMessages.filter(m => m.id !== 'msg-init-1');
  }

  if (!Array.isArray(db.swapRecommendations)) {
    db.swapRecommendations = [];
  }

  return db;
}

export async function getUserDatabase(userId: string): Promise<DatabaseSchema> {
  const id = sanitizeId(userId);
  const cached = userCache.get(id);
  if (cached) return cached;
  // Concurrent requests for a user who isn't loaded yet share one load
  const pending = loading.get(id);
  if (pending) return pending;

  const load = (async () => {
    const stored = await store.load(id);
    const db = stored ? sanitizeDatabase(stored) : getDefaultDatabase(id);
    userCache.set(id, db);
    saveUserDatabase(id, db);
    return db;
  })();
  loading.set(id, load);
  try {
    return await load;
  } finally {
    loading.delete(id);
  }
}

// Writes the user's current state. Saves made while a write is queued or running are merged into
// the next write. The returned promise resolves once the state is written (errors are logged).
const writeChains = new Map<string, Promise<void>>();
const writeQueued = new Set<string>();

// Told about every save, e.g. to pass plan changes on to intervals.icu (see intervals.ts)
type SaveListener = (userId: string, db: DatabaseSchema) => void;
const saveListeners: SaveListener[] = [];

export function onUserSaved(listener: SaveListener) {
  saveListeners.push(listener);
}

export function saveUserDatabase(userId: string, db: DatabaseSchema): Promise<void> {
  const id = sanitizeId(userId);
  userCache.set(id, db);
  for (const listener of saveListeners) listener(userId, db);
  if (writeQueued.has(id)) return writeChains.get(id)!;

  writeQueued.add(id);
  const next = (writeChains.get(id) ?? Promise.resolve()).then(async () => {
    writeQueued.delete(id);
    try {
      await store.save(id, userCache.get(id)!);
    } catch (err) {
      console.error(`Saving data for user ${id} failed:`, err);
    }
  });
  writeChains.set(id, next);
  return next;
}

// The user a loaded database belongs to
export function userIdOf(db: DatabaseSchema): string | undefined {
  for (const [id, cached] of userCache) if (cached === db) return id;
  return undefined;
}

export async function updateUserDatabase(userId: string, updater: (db: DatabaseSchema) => void): Promise<DatabaseSchema> {
  const db = await getUserDatabase(userId);
  updater(db);
  saveUserDatabase(userId, db);
  return db;
}

// IDs of all users with stored data
export function listUserIds(): Promise<string[]> {
  return store.listUserIds();
}

// App-wide Gemini usage per day; writes are chained so totals are saved in order
let usageWrites: Promise<void> = Promise.resolve();

export function loadDailyUsage(date: string): Promise<DailyUsage | null> {
  return store.loadDailyUsage(date);
}

export function saveDailyUsage(date: string, usage: DailyUsage): Promise<void> {
  usageWrites = usageWrites
    .then(() => store.saveDailyUsage(date, usage))
    .catch(err => console.error('Saving Gemini usage failed:', err));
  return usageWrites;
}

export function loadPeakTile(key: string): Promise<Peak[] | null> {
  return store.loadPeakTile(key);
}

export function savePeakTile(key: string, peaks: Peak[]): Promise<void> {
  return store.savePeakTile(key, peaks);
}

export function savePhotoImages(userId: string, id: string, photo: PhotoImages): Promise<void> {
  return store.savePhoto(sanitizeId(userId), id, photo);
}

export function loadPhotoImage(userId: string, id: string, size: PhotoSize): Promise<Buffer | null> {
  return store.loadPhoto(sanitizeId(userId), id, size);
}

export function deletePhotoImages(userId: string, id: string): Promise<void> {
  return store.deletePhoto(sanitizeId(userId), id);
}
