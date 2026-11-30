import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ClimbedPeak, DatabaseSchema, StravaActivity } from './types.js';

const stored = new Map<string, { image: Buffer; thumb: Buffer }>();
vi.mock('./db.js', () => ({
  savePhotoImages: vi.fn(async (_user: string, id: string, photo: { image: Buffer; thumb: Buffer }) => void stored.set(id, photo)),
  deletePhotoImages: vi.fn(async (_user: string, id: string) => void stored.delete(id)),
}));

let climbed: ClimbedPeak[] = [];
vi.mock('./peaks.js', () => ({
  findClimbedPeaks: vi.fn(async () => ({ peaks: climbed, failedAreas: 0, loadingAreas: 0 })),
}));

const { addSummitPhoto, activitySummits, removeSummitPhoto, MAX_PHOTOS_PER_CLIMB, PhotoError } = await import('./photos.js');
const { checkInMessage, shouldSendCheckIn } = await import('./checkIns.js');

const jpeg = (bytes = 100) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(bytes)]).toString('base64');

const hike: StravaActivity = {
  id: 7, name: 'Zugspitzrunde', type: 'Hike', sport_type: 'Hike', distance: 28600, moving_time: 30000, elapsed_time: 34000,
  total_elevation_gain: 2241, start_date: '2026-10-17T05:00:00Z', start_date_local: '2026-10-17T07:00:00', average_speed: 1, max_speed: 2,
  summary_polyline: 'abc',
};

function sampleDb(): DatabaseSchema {
  return {
    athlete: { id: 'u', firstname: '', lastname: '', restingHeartRate: 55, maxHeartRate: 185, thresholdPaceMinKm: '5:00', preferredUnits: 'km', autoSyncDaily: true },
    stravaAuth: { isConnected: true },
    activities: [hike, { ...hike, id: 8, start_date_local: '2025-08-02T07:00:00' }],
    goals: [],
    trainingPlan: null,
    swapRecommendations: [],
    chatMessages: [],
    pushSubscriptions: [{ endpoint: 'https://push.example/1', keys: { p256dh: 'x', auth: 'y' }, createdAt: '' }],
  };
}

const zugspitze = { id: 101, name: 'Zugspitze', ele: 2962, lat: 47.42, lon: 10.98 };
const schneefernerkopf = { id: 102, name: 'Schneefernerkopf', ele: 2874, lat: 47.41, lon: 10.97 };
const climb = (activityId: number, date: string) => ({ activityId, date, name: 'Zugspitzrunde', sport: 'Hike' });

beforeEach(() => {
  stored.clear();
  climbed = [
    { ...schneefernerkopf, climbs: [climb(7, '2026-10-17')] },
    { ...zugspitze, climbs: [climb(7, '2026-10-17'), climb(8, '2025-08-02')] },
  ];
});

describe('summits of an activity', () => {
  it('are the ones its route reached, highest first', async () => {
    expect((await activitySummits(sampleDb(), 7)).summits.map(s => s.name)).toEqual(['Zugspitze', 'Schneefernerkopf']);
    expect((await activitySummits(sampleDb(), 8)).summits.map(s => s.name)).toEqual(['Zugspitze']);
  });
});

describe('adding a selfie', () => {
  it('stores the images and remembers the summit and climb', async () => {
    const db = sampleDb();
    const photo = await addSummitPhoto('u', db, { peakId: 101, activityId: 8, image: jpeg(5000), thumb: jpeg() }, new Date('2026-10-17T18:00:00Z'));
    expect(photo).toMatchObject({ peakId: 101, peakName: 'Zugspitze', ele: 2962, lat: 47.42, lon: 10.98, activityId: 8, date: '2025-08-02' });
    expect(db.summitPhotos).toEqual([photo]);
    expect(stored.get(photo.id)?.image.length).toBe(5004);
  });

  it('refuses a summit the activity did not reach, a non-JPEG, a large image and too many photos', async () => {
    const db = sampleDb();
    const add = (input: object) => addSummitPhoto('u', db, { peakId: 101, activityId: 7, image: jpeg(), thumb: jpeg(), ...input });
    await expect(add({ peakId: 102, activityId: 8 })).rejects.toThrow('did not reach');
    await expect(add({ activityId: 9 })).rejects.toThrow('not found');
    await expect(add({ image: Buffer.from('<svg/>').toString('base64') })).rejects.toThrow('not a JPEG');
    await expect(add({ image: jpeg(950 * 1024) })).rejects.toMatchObject({ status: 413 });
    for (let i = 0; i < MAX_PHOTOS_PER_CLIMB; i++) await add({});
    await expect(add({})).rejects.toBeInstanceOf(PhotoError);
    expect(stored.size).toBe(MAX_PHOTOS_PER_CLIMB);
  });

  it('can be undone', async () => {
    const db = sampleDb();
    const photo = await addSummitPhoto('u', db, { peakId: 101, activityId: 7, image: jpeg(), thumb: jpeg() });
    expect(await removeSummitPhoto('u', db, photo.id)).toBe(true);
    expect(db.summitPhotos).toEqual([]);
    expect(stored.size).toBe(0);
    expect(await removeSummitPhoto('u', db, photo.id)).toBe(false);
  });
});

describe('the check-in after a hike', () => {
  const now = new Date('2026-10-17T16:00:00Z');

  it('goes out for hikes, and names the summits with a request for selfies', () => {
    const db = sampleDb();
    expect(shouldSendCheckIn(db, hike, now)).toBe(true);
    expect(shouldSendCheckIn(db, { ...hike, sport_type: 'Walk', type: 'Walk' }, now)).toBe(false);
    expect(shouldSendCheckIn(db, { ...hike, sport_type: 'Walk', type: 'Walk' }, now, [zugspitze])).toBe(true);

    expect(checkInMessage(db, hike, [zugspitze])).toMatchObject({
      title: 'Zugspitzrunde · 28.6 km',
      body: 'On top of Zugspitze (2,962 m). 28.6 km in 8 h 20 min. Add your summit selfie and say how it felt.',
      url: '/?activity=7#checkin',
    });
    expect(checkInMessage(db, hike, [zugspitze, schneefernerkopf]).body).toBe(
      '2 summits: Zugspitze and Schneefernerkopf. 28.6 km in 8 h 20 min. Add a selfie from each summit and say how it felt.'
    );
    expect(checkInMessage(db, hike).body).toBe('28.6 km in 8 h 20 min. How did it feel?');
  });
});
