// Summit selfies: shrunk on the phone before they are uploaded (see server/photos.ts), and loaded with the
// signed-in user's credentials, which a plain <img src> can't send.
import { useEffect, useState } from 'react';
import type { SummitPhoto } from '../types';

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

// Must match server/routes.ts and stay under its size limits
const PHOTO_MEDIA_TYPE = 'application/x-aegis-photo';
const MAX_IMAGE_BYTES = 880 * 1024;
const THUMB_PX = 192;

export class PhotoUploadError extends Error {}

async function readImage(file: File): Promise<ImageBitmap> {
  try {
    // Turned the way the camera held it (EXIF orientation); the JPEG written below carries no EXIF, so no location
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new PhotoUploadError('This photo could not be read. Choose a JPEG or PNG photo.');
  }
}

function toJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new PhotoUploadError('The photo could not be prepared.'))), 'image/jpeg', quality)
  );
}

function draw(image: ImageBitmap, width: number, height: number, crop?: { x: number; y: number; size: number }): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  if (crop) ctx.drawImage(image, crop.x, crop.y, crop.size, crop.size, 0, 0, width, height);
  else ctx.drawImage(image, 0, 0, width, height);
  return canvas;
}

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// A JPEG of at most 1600 px on its longer side, and a square preview cut from its middle
export async function prepareSelfie(file: File): Promise<{ image: string; thumb: string }> {
  const bitmap = await readImage(file);
  try {
    let image: Blob | null = null;
    for (const [maxSide, quality] of [[1600, 0.84], [1600, 0.74], [1280, 0.72], [1024, 0.7]] as const) {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      image = await toJpeg(draw(bitmap, Math.round(bitmap.width * scale), Math.round(bitmap.height * scale)), quality);
      if (image.size <= MAX_IMAGE_BYTES) break;
    }
    if (!image || image.size > MAX_IMAGE_BYTES) throw new PhotoUploadError('This photo is too large.');
    const side = Math.min(bitmap.width, bitmap.height);
    const crop = { x: (bitmap.width - side) / 2, y: (bitmap.height - side) / 2, size: side };
    const thumb = await toJpeg(draw(bitmap, THUMB_PX, THUMB_PX, crop), 0.8);
    return { image: await base64(image), thumb: await base64(thumb) };
  } finally {
    bitmap.close();
  }
}

export async function uploadSelfie(apiFetch: ApiFetch, file: File, peakId: number, activityId: number): Promise<SummitPhoto> {
  const prepared = await prepareSelfie(file);
  const res = await apiFetch('/api/photos', {
    method: 'POST',
    headers: { 'Content-Type': PHOTO_MEDIA_TYPE },
    body: JSON.stringify({ peakId, activityId, ...prepared }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 413) throw new PhotoUploadError(data.error || 'This photo is too large to upload.');
  if (!res.ok) throw new PhotoUploadError(data.error || 'The photo could not be uploaded. Please try again.');
  return data;
}

export async function deleteSelfie(apiFetch: ApiFetch, id: string): Promise<void> {
  const res = await apiFetch(`/api/photos/${id}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw new PhotoUploadError('The photo could not be deleted.');
  forget(id);
}

// ---------- Showing photos ----------

export type PhotoSize = 'thumb' | 'full';
// Object URLs of loaded photos; a photo never changes, so each is fetched once per session
const urls = new Map<string, Promise<string>>();

function forget(id: string) {
  for (const size of ['thumb', 'full'] as const) {
    const key = `${id}:${size}`;
    urls.get(key)?.then(URL.revokeObjectURL, () => undefined);
    urls.delete(key);
  }
}

export function photoUrl(apiFetch: ApiFetch, id: string, size: PhotoSize): Promise<string> {
  const key = `${id}:${size}`;
  let url = urls.get(key);
  if (!url) {
    url = apiFetch(`/api/photos/${id}${size === 'thumb' ? '?size=thumb' : ''}`).then(async res => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return URL.createObjectURL(await res.blob());
    });
    // A failed load is tried again next time
    url.catch(() => urls.delete(key));
    urls.set(key, url);
  }
  return url;
}

export function usePhotoUrl(apiFetch: ApiFetch, id: string | undefined, size: PhotoSize): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!id) return;
    let active = true;
    photoUrl(apiFetch, id, size).then(
      value => active && setUrl(value),
      () => undefined
    );
    return () => {
      active = false;
    };
  }, [apiFetch, id, size]);
  return url;
}

// Newest climb first, and within a climb the photo added first
export const byClimbDate = (a: SummitPhoto, b: SummitPhoto) => b.date.localeCompare(a.date) || a.createdAt.localeCompare(b.createdAt);
