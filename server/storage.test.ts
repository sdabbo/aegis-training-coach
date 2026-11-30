import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DatabaseSchema } from './types.js';

// In-memory stand-in for the parts of the Firestore Admin SDK that FirestoreStore uses
const docs = new Map<string, object>();
const writes: string[] = [];

function docRef(path: string): any {
  return {
    id: path.split('/').pop(),
    path,
    collection: (name: string) => collectionRef(`${path}/${name}`),
    get: async () => ({ exists: docs.has(path), data: () => structuredClone(docs.get(path)) }),
    set: async (value: object) => {
      docs.set(path, structuredClone(value));
    },
  };
}

function collectionRef(path: string): any {
  const children = () =>
    [...docs.keys()].filter(key => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes('/'));
  const query = (orderBy?: string) => ({
    get: async () => {
      let keys = children();
      if (orderBy) keys = keys.sort((a, b) => String((docs.get(a) as any)[orderBy]).localeCompare(String((docs.get(b) as any)[orderBy])));
      return { docs: keys.map(key => ({ id: key.split('/').pop(), data: () => structuredClone(docs.get(key)) })) };
    },
  });
  return {
    doc: (id: string) => docRef(`${path}/${id}`),
    ...query(),
    orderBy: (field: string) => query(field),
    listDocuments: async () => [...new Set([...docs.keys()].filter(k => k.startsWith(`${path}/`)).map(k => k.slice(path.length + 1).split('/')[0]))].map(id => docRef(`${path}/${id}`)),
  };
}

vi.mock('firebase-admin/app', () => ({ initializeApp: () => ({}), applicationDefault: () => ({}) }));
vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    settings: () => {},
    collection: (name: string) => collectionRef(name),
    batch: () => {
      const ops: (() => void)[] = [];
      return {
        set: (ref: any, value: object) => ops.push(() => {
          docs.set(ref.path, structuredClone(value));
          writes.push(`set ${ref.path}`);
        }),
        delete: (ref: any) => ops.push(() => {
          docs.delete(ref.path);
          writes.push(`delete ${ref.path}`);
        }),
        commit: async () => ops.forEach(op => op()),
      };
    },
  }),
}));

const { FirestoreStore } = await import('./storage.js');

function sampleDb(activityCount: number): DatabaseSchema {
  return {
    athlete: { id: 'u1', firstname: 'Alex', lastname: '', restingHeartRate: 50, maxHeartRate: 190, thresholdPaceMinKm: '4:30', preferredUnits: 'km', autoSyncDaily: true },
    stravaAuth: { isConnected: true, clientId: '', clientSecret: '' },
    activities: Array.from({ length: activityCount }, (_, i) => ({
      id: 1000 + i,
      name: `Run ${i}`,
      type: 'Run',
      distance: 10000,
      moving_time: 3000,
      elapsed_time: 3100,
      total_elevation_gain: 20,
      start_date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}T07:00:00Z`,
      start_date_local: `2026-10-${String((i % 28) + 1).padStart(2, '0')}T09:00:00Z`,
      average_speed: 3.3,
      max_speed: 4,
    })),
    goals: [],
    trainingPlan: null,
    swapRecommendations: [],
    chatMessages: [
      { id: 'msg-1-user', role: 'user', text: 'Hi', timestamp: '2026-10-14T10:00:00Z' },
      { id: 'msg-2-coach', role: 'assistant', text: 'Hello', timestamp: '2026-10-14T10:00:01Z' },
    ],
  };
}

describe('FirestoreStore', () => {
  beforeEach(() => {
    docs.clear();
    writes.length = 0;
  });

  it('moves data from the fallback store on first load, then reads it back from Firestore', async () => {
    const original = sampleDb(3);
    const fallback = { load: vi.fn(async () => structuredClone(original)) } as any;
    const store = new FirestoreStore(fallback);

    const migrated = await store.load('u1');
    expect(fallback.load).toHaveBeenCalledWith('u1');
    await store.save('u1', migrated!);
    expect(writes.filter(w => w.includes('/activities/'))).toHaveLength(3);
    expect(writes.filter(w => w.includes('/messages/'))).toHaveLength(2);

    const reloaded = await new FirestoreStore().load('u1');
    expect(reloaded?.activities).toHaveLength(3);
    expect(reloaded?.chatMessages.map(m => m.id)).toEqual(['msg-1-user', 'msg-2-coach']);
    expect(reloaded?.athlete.maxHeartRate).toBe(190);
  });

  it('only writes activities and messages that changed, and deletes removed ones', async () => {
    const store = new FirestoreStore();
    const db = sampleDb(5);
    await store.save('u1', db);
    writes.length = 0;

    db.activities[2].matchedWorkoutId = 'wkt-1-3';
    db.activities.pop();
    db.chatMessages.push({ id: 'msg-3-user', role: 'user', text: 'Another', timestamp: '2026-10-14T10:01:00Z' });
    await store.save('u1', db);

    expect(writes).toEqual([
      'set athletes/u1',
      'set athletes/u1/activities/1002',
      'delete athletes/u1/activities/1004',
      'set athletes/u1/messages/msg-3-user',
    ]);
  });

  it('splits large imports into several batches', async () => {
    const store = new FirestoreStore();
    await store.save('u1', sampleDb(1043));
    expect(writes.filter(w => w.includes('/activities/'))).toHaveLength(1043);
    expect((await new FirestoreStore().load('u1'))?.activities).toHaveLength(1043);
  });

  it('lists users and stores daily usage', async () => {
    const store = new FirestoreStore();
    await store.save('u1', sampleDb(1));
    await store.save('guest-x', sampleDb(0));
    expect((await store.listUserIds()).sort()).toEqual(['guest-x', 'u1']);

    await store.saveDailyUsage('2026-10-14', { requests: 3, tokens: 1200 });
    expect(await store.loadDailyUsage('2026-10-14')).toEqual({ requests: 3, tokens: 1200 });
    expect(await store.loadDailyUsage('2026-10-15')).toBeNull();
  });
});
