// Summit selfies. The app shrinks each photo before uploading it (a JPEG of at most 1600 px and a small square
// preview for the map), so a photo fits one Firestore document. A photo belongs to one climb: a summit
// that one of the athlete's activities reached.
import crypto from 'crypto';
import { DatabaseSchema, Peak, SummitPhoto } from './types.js';
import { findClimbedPeaks } from './peaks.js';
import { deletePhotoImages, savePhotoImages } from './db.js';

// Firestore documents hold at most 1 MiB, the image and its preview together
export const MAX_IMAGE_BYTES = 900 * 1024;
export const MAX_THUMB_BYTES = 64 * 1024;
export const MAX_PHOTOS_PER_CLIMB = 6;

export class PhotoError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

function jpegFrom(base64: unknown, maxBytes: number, what: string): Buffer {
  if (typeof base64 !== 'string' || base64.length === 0) throw new PhotoError(`The ${what} is missing.`);
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > maxBytes) throw new PhotoError(`The ${what} is too large.`, 413);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw new PhotoError(`The ${what} is not a JPEG image.`);
  }
  return bytes;
}

// The summits an activity reached
export async function activitySummits(
  db: DatabaseSchema,
  activityId: number,
  waitMs?: number
): Promise<{ summits: Peak[]; incomplete: boolean }> {
  const { peaks, failedAreas, loadingAreas } = await findClimbedPeaks(db, waitMs);
  const summits = peaks
    .filter(p => p.climbs.some(c => c.activityId === activityId))
    .map(({ id, name, ele, lat, lon }) => ({ id, name, ele, lat, lon }))
    // Highest first: the main summit of the day leads
    .sort((a, b) => (b.ele ?? 0) - (a.ele ?? 0));
  return { summits, incomplete: failedAreas + loadingAreas > 0 };
}

export interface PhotoUpload {
  peakId: unknown;
  activityId: unknown;
  image: unknown; // base64 JPEG
  thumb: unknown; // base64 JPEG
}

// Stores a selfie for a summit one of the athlete's activities reached. The caller saves the database.
export async function addSummitPhoto(userId: string, db: DatabaseSchema, input: PhotoUpload, now = new Date()): Promise<SummitPhoto> {
  const peakId = Number(input.peakId);
  const activityId = Number(input.activityId);
  if (!Number.isSafeInteger(peakId) || !Number.isSafeInteger(activityId)) throw new PhotoError('Say which summit and activity the photo is from.');
  const activity = db.activities.find(a => a.id === activityId);
  if (!activity) throw new PhotoError('That activity was not found.', 404);
  const image = jpegFrom(input.image, MAX_IMAGE_BYTES, 'photo');
  const thumb = jpegFrom(input.thumb, MAX_THUMB_BYTES, 'preview');

  const { summits } = await activitySummits(db, activityId);
  const peak = summits.find(p => p.id === peakId);
  if (!peak) throw new PhotoError('That activity did not reach this summit.');
  if ((db.summitPhotos ?? []).filter(p => p.peakId === peakId && p.activityId === activityId).length >= MAX_PHOTOS_PER_CLIMB) {
    throw new PhotoError(`A climb can have up to ${MAX_PHOTOS_PER_CLIMB} photos.`);
  }

  const photo: SummitPhoto = {
    id: crypto.randomUUID(),
    peakId,
    peakName: peak.name,
    ele: peak.ele,
    lat: peak.lat,
    lon: peak.lon,
    activityId,
    date: activity.start_date_local.slice(0, 10),
    createdAt: now.toISOString(),
  };
  // Stored before the database names it, so a listed photo always has its images
  await savePhotoImages(userId, photo.id, { image, thumb });
  // Read again: another upload may have finished while this one was being stored
  db.summitPhotos = [photo, ...(db.summitPhotos ?? [])];
  return photo;
}

// Removes a selfie. The caller saves the database.
export async function removeSummitPhoto(userId: string, db: DatabaseSchema, id: string): Promise<boolean> {
  if (!db.summitPhotos?.some(p => p.id === id)) return false;
  db.summitPhotos = db.summitPhotos.filter(p => p.id !== id);
  await deletePhotoImages(userId, id).catch(err => console.warn(`Deleting photo ${id} failed:`, err?.message));
  return true;
}

export const isPhotoId = (id: string) => /^[0-9a-f-]{36}$/.test(id);
