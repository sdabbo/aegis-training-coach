// Where user data lives. STORAGE=firestore keeps it in Firestore (needed for any deployment, where the
// server's disk is not persistent); otherwise JSON files under data/ are used, which suits local development.
import fs from 'fs';
import path from 'path';
import { App, applicationDefault, initializeApp } from 'firebase-admin/app';
import { Firestore, WriteBatch, getFirestore } from 'firebase-admin/firestore';
import { DatabaseSchema, Peak } from './types.js';

export interface DailyUsage {
  requests: number;
  tokens: number;
}

export interface UserStore {
  readonly name: string;
  load(userId: string): Promise<DatabaseSchema | null>;
  save(userId: string, db: DatabaseSchema): Promise<void>;
  listUserIds(): Promise<string[]>;
  // App-wide Gemini usage per day (YYYY-MM-DD), for the daily budget
  loadDailyUsage(date: string): Promise<DailyUsage | null>;
  saveDailyUsage(date: string, usage: DailyUsage): Promise<void>;
  // Shared cache of OpenStreetMap summits per map tile (see peaks.ts)
  loadPeakTile(key: string): Promise<Peak[] | null>;
  savePeakTile(key: string, peaks: Peak[]): Promise<void>;
  // Summit selfies (see photos.ts): a JPEG and its small square preview
  savePhoto(userId: string, id: string, photo: PhotoImages): Promise<void>;
  loadPhoto(userId: string, id: string, size: PhotoSize): Promise<Buffer | null>;
  deletePhoto(userId: string, id: string): Promise<void>;
}

export interface PhotoImages {
  image: Buffer;
  thumb: Buffer;
}
export type PhotoSize = 'full' | 'thumb';

// ---------- Files ----------

const USERS_DIR = path.resolve(process.cwd(), 'data', 'users');
const USAGE_FILE = path.resolve(process.cwd(), 'data', 'usage.json');
const PEAKS_DIR = path.resolve(process.cwd(), 'data', 'peaks');
const PHOTOS_DIR = path.resolve(process.cwd(), 'data', 'photos');

export class FileStore implements UserStore {
  readonly name = 'files';

  private file(userId: string) {
    return path.join(USERS_DIR, `${userId}.json`);
  }

  async load(userId: string): Promise<DatabaseSchema | null> {
    try {
      return JSON.parse(await fs.promises.readFile(this.file(userId), 'utf-8'));
    } catch (err: any) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async save(userId: string, db: DatabaseSchema): Promise<void> {
    await fs.promises.mkdir(USERS_DIR, { recursive: true });
    const file = this.file(userId);
    await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(db, null, 2), 'utf-8');
    await fs.promises.rename(`${file}.tmp`, file);
  }

  private async readUsage(): Promise<Record<string, DailyUsage>> {
    try {
      return JSON.parse(await fs.promises.readFile(USAGE_FILE, 'utf-8'));
    } catch {
      return {};
    }
  }

  async loadDailyUsage(date: string): Promise<DailyUsage | null> {
    return (await this.readUsage())[date] ?? null;
  }

  async saveDailyUsage(date: string, usage: DailyUsage): Promise<void> {
    const all = await this.readUsage();
    all[date] = usage;
    // Keep a month of history
    const kept = Object.fromEntries(Object.entries(all).sort().slice(-31));
    await fs.promises.mkdir(path.dirname(USAGE_FILE), { recursive: true });
    await fs.promises.writeFile(USAGE_FILE, JSON.stringify(kept, null, 2), 'utf-8');
  }

  async loadPeakTile(key: string): Promise<Peak[] | null> {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(PEAKS_DIR, `${key}.json`), 'utf-8'));
    } catch {
      return null;
    }
  }

  async savePeakTile(key: string, peaks: Peak[]): Promise<void> {
    await fs.promises.mkdir(PEAKS_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(PEAKS_DIR, `${key}.json`), JSON.stringify(peaks), 'utf-8');
  }

  private photoFile(userId: string, id: string, size: PhotoSize) {
    return path.join(PHOTOS_DIR, userId, size === 'thumb' ? `${id}.thumb.jpg` : `${id}.jpg`);
  }

  async savePhoto(userId: string, id: string, photo: PhotoImages): Promise<void> {
    await fs.promises.mkdir(path.join(PHOTOS_DIR, userId), { recursive: true });
    await fs.promises.writeFile(this.photoFile(userId, id, 'thumb'), photo.thumb);
    await fs.promises.writeFile(this.photoFile(userId, id, 'full'), photo.image);
  }

  async loadPhoto(userId: string, id: string, size: PhotoSize): Promise<Buffer | null> {
    try {
      return await fs.promises.readFile(this.photoFile(userId, id, size));
    } catch (err: any) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async deletePhoto(userId: string, id: string): Promise<void> {
    await Promise.all((['full', 'thumb'] as const).map(size => fs.promises.rm(this.photoFile(userId, id, size), { force: true })));
  }

  async listUserIds(): Promise<string[]> {
    try {
      const files = await fs.promises.readdir(USERS_DIR);
      return files.filter(f => f.endsWith('.json')).map(f => f.slice(0, -'.json'.length));
    } catch (err: any) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }
}

// ---------- Firestore ----------

/*
  athletes/{userId}                    everything except activities and chat (a document is limited to 1 MiB)
  athletes/{userId}/activities/{id}    one document per Strava activity
  athletes/{userId}/messages/{id}      one document per chat message
  athletes/{userId}/photos/{id}        one document per summit selfie: its JPEG and preview as bytes
  usage/{YYYY-MM-DD}                   app-wide Gemini usage per day
  peakTiles/{tile}                     cached OpenStreetMap summits, shared by all users
  Only the server reads and writes these (Admin SDK); the security rules deny all client access to them.
*/
const COLLECTION = 'athletes';
const MAX_BATCH = 400;

type Remembered = { activities: Map<string, string>; messages: Map<string, string> };

export class FirestoreStore implements UserStore {
  readonly name = 'firestore';
  private firestore: Firestore;
  // What was last written per user, so a save only writes activities and messages that changed
  private written = new Map<string, Remembered>();

  constructor(private fallback?: UserStore) {
    const config = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf-8'));
    const app: App = initializeApp({ credential: applicationDefault(), projectId: config.projectId }, 'aegis-server');
    this.firestore = getFirestore(app, config.firestoreDatabaseId || '(default)');
    this.firestore.settings({ ignoreUndefinedProperties: true });
  }

  private athlete(userId: string) {
    return this.firestore.collection(COLLECTION).doc(userId);
  }

  async load(userId: string): Promise<DatabaseSchema | null> {
    const ref = this.athlete(userId);
    const [main, activities, messages] = await Promise.all([
      ref.get(),
      ref.collection('activities').get(),
      ref.collection('messages').orderBy('timestamp').get(),
    ]);

    if (!main.exists) {
      // First load in Firestore: bring over data saved in local files before Firestore was switched on
      const migrated = (await this.fallback?.load(userId)) ?? null;
      if (migrated) console.log(`Moving user ${userId} from local files to Firestore.`);
      this.written.delete(userId);
      return migrated;
    }

    const db = {
      ...(main.data() as Omit<DatabaseSchema, 'activities' | 'chatMessages'>),
      activities: activities.docs.map(d => d.data() as DatabaseSchema['activities'][number]),
      chatMessages: messages.docs.map(d => d.data() as DatabaseSchema['chatMessages'][number]),
    } as DatabaseSchema;
    this.written.set(userId, {
      activities: new Map(db.activities.map(a => [String(a.id), JSON.stringify(a)])),
      messages: new Map(db.chatMessages.map(m => [m.id, JSON.stringify(m)])),
    });
    return db;
  }

  async save(userId: string, db: DatabaseSchema): Promise<void> {
    const ref = this.athlete(userId);
    const { activities, chatMessages, ...main } = db;
    const before = this.written.get(userId) ?? { activities: new Map(), messages: new Map() };
    const after: Remembered = { activities: new Map(), messages: new Map() };

    type Op = (batch: WriteBatch) => void;
    const ops: Op[] = [batch => batch.set(ref, { ...main, updatedAt: new Date().toISOString() })];

    const diff = (items: { key: string; value: object }[], collection: string, prev: Map<string, string>, next: Map<string, string>) => {
      for (const { key, value } of items) {
        const json = JSON.stringify(value);
        next.set(key, json);
        if (prev.get(key) !== json) ops.push(batch => batch.set(ref.collection(collection).doc(key), value));
      }
      for (const key of prev.keys()) {
        if (!next.has(key)) ops.push(batch => batch.delete(ref.collection(collection).doc(key)));
      }
    };
    diff(activities.map(a => ({ key: String(a.id), value: a })), 'activities', before.activities, after.activities);
    diff(chatMessages.map(m => ({ key: m.id, value: m })), 'messages', before.messages, after.messages);

    for (let i = 0; i < ops.length; i += MAX_BATCH) {
      const batch = this.firestore.batch();
      for (const op of ops.slice(i, i + MAX_BATCH)) op(batch);
      await batch.commit();
    }
    this.written.set(userId, after);
  }

  async listUserIds(): Promise<string[]> {
    const refs = await this.firestore.collection(COLLECTION).listDocuments();
    return refs.map(r => r.id);
  }

  async loadDailyUsage(date: string): Promise<DailyUsage | null> {
    const snap = await this.firestore.collection('usage').doc(date).get();
    return snap.exists ? (snap.data() as DailyUsage) : null;
  }

  async saveDailyUsage(date: string, usage: DailyUsage): Promise<void> {
    await this.firestore.collection('usage').doc(date).set(usage);
  }

  async loadPeakTile(key: string): Promise<Peak[] | null> {
    const snap = await this.firestore.collection('peakTiles').doc(key).get();
    return snap.exists ? (snap.data() as { peaks: Peak[] }).peaks : null;
  }

  async savePeakTile(key: string, peaks: Peak[]): Promise<void> {
    await this.firestore.collection('peakTiles').doc(key).set({ peaks, fetchedAt: new Date().toISOString() });
  }

  // A document holds at most 1 MiB, which photos.ts keeps each photo under
  private photo(userId: string, id: string) {
    return this.athlete(userId).collection('photos').doc(id);
  }

  async savePhoto(userId: string, id: string, photo: PhotoImages): Promise<void> {
    await this.photo(userId, id).set({ image: photo.image, thumb: photo.thumb, createdAt: new Date().toISOString() });
  }

  async loadPhoto(userId: string, id: string, size: PhotoSize): Promise<Buffer | null> {
    const snap = await this.photo(userId, id).get();
    if (!snap.exists) return null;
    const data = snap.data()!;
    const bytes = size === 'thumb' ? data.thumb : data.image;
    return bytes ? Buffer.from(bytes) : null;
  }

  async deletePhoto(userId: string, id: string): Promise<void> {
    await this.photo(userId, id).delete();
  }
}

export function createStore(): UserStore {
  const files = new FileStore();
  if (process.env.STORAGE === 'firestore') return new FirestoreStore(files);
  return files;
}
