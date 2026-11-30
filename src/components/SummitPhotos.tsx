import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, ChevronLeft, ChevronRight, ImagePlus, Mountain, Trash2, X } from 'lucide-react';
import type { Peak, SummitPhoto } from '../types';
import { Button, IconButton, Spinner, cx } from './ui';
import { formatDayMonth, parseYMD } from '../lib/format';
import { PhotoUploadError, byClimbDate, deleteSelfie, uploadSelfie, usePhotoUrl } from '../lib/photos';

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export const eleLabel = (ele?: number) => (ele !== undefined ? `${ele.toLocaleString('en-US')} m` : 'Height unknown');
export const climbDateLabel = (ymd: string) => `${formatDayMonth(parseYMD(ymd))}, ${ymd.slice(0, 4)}`;

// A square preview of a photo
export const PhotoThumb: React.FC<{
  apiFetch: ApiFetch;
  photo: SummitPhoto;
  className?: string;
  onClick?: () => void;
  label?: string;
}> = ({ apiFetch, photo, className, onClick, label }) => {
  const url = usePhotoUrl(apiFetch, photo.id, 'thumb');
  const image = url ? (
    <img src={url} alt="" className="w-full h-full object-cover" draggable={false} />
  ) : (
    <span className="w-full h-full bg-surface-3 animate-pulse block" />
  );
  const classes = cx('block shrink-0 overflow-hidden rounded-lg bg-surface-3', className);
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      aria-label={label ?? `Selfie on ${photo.peakName}, ${climbDateLabel(photo.date)}`}
      className={cx(classes, 'focus-visible:outline-offset-2')}
    >
      {image}
    </button>
  ) : (
    <span className={classes}>{image}</span>
  );
};

// Picks a photo from the phone (or takes one) and uploads it for a climb of a summit
export const AddSelfieButton: React.FC<{
  apiFetch: ApiFetch;
  peakId: number;
  activityId: number;
  onAdded: (photo: SummitPhoto) => void;
  compact?: boolean;
  label?: string;
}> = ({ apiFetch, peakId, activityId, onAdded, compact, label = 'Add selfie' }) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');

  const upload = async (files: FileList | null) => {
    const chosen = [...(files ?? [])];
    if (inputRef.current) inputRef.current.value = '';
    if (chosen.length === 0) return;
    setUploading(true);
    setError('');
    try {
      for (const file of chosen) onAdded(await uploadSelfie(apiFetch, file, peakId, activityId));
    } catch (err) {
      setError(err instanceof PhotoUploadError ? err.message : 'The photo could not be uploaded. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  return (
    <>
      <input ref={inputRef} type="file" accept="image/*" multiple hidden onChange={e => upload(e.target.files)} />
      {compact ? (
        <IconButton label={label} size="sm" disabled={uploading} onClick={() => inputRef.current?.click()}>
          {uploading ? <Spinner className="w-3.5 h-3.5" /> : <Camera className="w-4 h-4" />}
        </IconButton>
      ) : (
        <button
          type="button"
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
          className="w-16 h-16 shrink-0 rounded-lg border border-dashed border-line-strong text-ink-2 hover:text-ink hover:border-ink-3 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors disabled:opacity-60"
        >
          {uploading ? <Spinner className="w-4 h-4" /> : <ImagePlus className="w-5 h-5" aria-hidden="true" />}
          {uploading ? 'Uploading' : label === 'Add selfie' ? 'Selfie' : label}
        </button>
      )}
      {error && (
        <p role="alert" className="basis-full text-xs text-danger">
          {error}
        </p>
      )}
    </>
  );
};

// Full-screen photos, swiped or stepped through with the arrows
export const PhotoViewer: React.FC<{
  apiFetch: ApiFetch;
  photos: SummitPhoto[];
  index: number;
  onClose: () => void;
  onDeleted?: (id: string) => void;
}> = ({ apiFetch, photos, index: initial, onClose, onDeleted }) => {
  const [index, setIndex] = useState(Math.min(initial, photos.length - 1));
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const photo = photos[index];
  const full = usePhotoUrl(apiFetch, photo?.id, 'full');
  const thumb = usePhotoUrl(apiFetch, photo?.id, 'thumb');
  const touchX = useRef<number | null>(null);

  const step = useCallback(
    (by: number) => {
      setConfirming(false);
      setIndex(i => Math.min(Math.max(i + by, 0), photos.length - 1));
    },
    [photos.length]
  );

  useEffect(() => {
    if (photos.length === 0) onClose();
    else if (index > photos.length - 1) setIndex(photos.length - 1);
  }, [photos.length, index, onClose]);

  // Captured first, so Escape closes only the viewer and not a dialog underneath
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft') step(-1);
      else if (e.key === 'ArrowRight') step(1);
      else return;
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, step]);

  if (!photo) return null;

  const remove = async () => {
    setDeleting(true);
    try {
      await deleteSelfie(apiFetch, photo.id);
      setConfirming(false);
      onDeleted?.(photo.id);
    } catch {
      // Stays on screen; the button can be tried again
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Selfie on ${photo.peakName}`}
      className="fixed inset-0 z-[60] bg-black flex flex-col text-white"
      onTouchStart={e => (touchX.current = e.touches[0].clientX)}
      onTouchEnd={e => {
        if (touchX.current === null) return;
        const dx = e.changedTouches[0].clientX - touchX.current;
        touchX.current = null;
        if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1);
      }}
    >
      <div className="flex items-start gap-3 px-4 pt-[max(env(safe-area-inset-top),0.75rem)] pb-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{photo.peakName}</p>
          <p className="text-xs text-white/70 tabular-nums">
            {eleLabel(photo.ele)} · {climbDateLabel(photo.date)}
            {photos.length > 1 && ` · ${index + 1} of ${photos.length}`}
          </p>
        </div>
        {onDeleted && (
          <button
            type="button"
            onClick={() => setConfirming(c => !c)}
            aria-label="Delete photo"
            className="w-9 h-9 rounded-full flex items-center justify-center text-white/80 hover:bg-white/10"
          >
            <Trash2 className="w-4.5 h-4.5" />
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="w-9 h-9 rounded-full flex items-center justify-center text-white/80 hover:bg-white/10"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {confirming && (
        <div className="mx-4 mb-3 flex items-center gap-3 rounded-lg bg-white/10 px-3 py-2 text-sm">
          <span className="flex-1">Delete this photo?</span>
          <Button variant="danger" size="sm" loading={deleting} onClick={remove}>
            Delete
          </Button>
        </div>
      )}

      <div className="relative flex-1 min-h-0 flex items-center justify-center" onClick={onClose}>
        {full || thumb ? (
          <img
            src={full ?? thumb!}
            alt={`Selfie on ${photo.peakName}`}
            onClick={e => e.stopPropagation()}
            className={cx('max-w-full max-h-full object-contain select-none', !full && 'blur-sm')}
            draggable={false}
          />
        ) : (
          <Spinner className="w-6 h-6 text-white" />
        )}
        {index > 0 && (
          <button
            type="button"
            onClick={e => {
              e.stopPropagation();
              step(-1);
            }}
            aria-label="Previous photo"
            className="absolute left-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/50 flex items-center justify-center hover:bg-black/70"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
        )}
        {index < photos.length - 1 && (
          <button
            type="button"
            onClick={e => {
              e.stopPropagation();
              step(1);
            }}
            aria-label="Next photo"
            className="absolute right-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-black/50 flex items-center justify-center hover:bg-black/70"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        )}
      </div>
      <div className="h-[max(env(safe-area-inset-bottom),1rem)]" />
    </div>
  );
};

// ---------- In an activity: a selfie for each summit it reached ----------

const SUMMIT_SPORTS = ['Hike', 'Walk', 'Run', 'TrailRun', 'BackcountrySki', 'Snowshoe', 'RockClimbing'];

// An activity's route, the summits it reached and the selfies taken there; shared by the activity's map
// and its selfie section, so a new selfie shows on both
export interface ActivityRoute {
  polyline: string | null;
  summits: Peak[];
  photos: SummitPhoto[];
}

export function useActivityRoute(apiFetch: ApiFetch, activityId: number) {
  const [route, setRoute] = useState<ActivityRoute | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setRoute(null);
    setFailed(false);
    apiFetch(`/api/activities/${activityId}/summits`)
      .then(async res => {
        if (!res.ok) throw new Error();
        const data: ActivityRoute = await res.json();
        if (active) setRoute({ polyline: data.polyline ?? null, summits: data.summits ?? [], photos: data.photos ?? [] });
      })
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
  }, [apiFetch, activityId]);

  const setPhotos = useCallback(
    (update: (photos: SummitPhoto[]) => SummitPhoto[]) => setRoute(r => (r ? { ...r, photos: update(r.photos) } : r)),
    []
  );
  return { route, failed, setPhotos };
}

export const ActivitySummits: React.FC<{
  apiFetch: ApiFetch;
  activityId: number;
  sport: string;
  route: ActivityRoute | null;
  failed: boolean;
  onPhotosChange: (update: (photos: SummitPhoto[]) => SummitPhoto[]) => void;
  // Opened from the check-in notification: say what's being asked for
  prompt?: boolean;
}> = ({ apiFetch, activityId, sport, route, failed, onPhotosChange: setPhotos, prompt }) => {
  const [viewing, setViewing] = useState<{ peakId: number; index: number } | null>(null);
  const summits = route ? route.summits : null;
  const photos = route?.photos ?? [];

  if (!SUMMIT_SPORTS.includes(sport) || failed || (route && (!route.polyline || route.summits.length === 0))) return null;

  const photosOf = (peakId: number) => photos.filter(p => p.peakId === peakId).sort(byClimbDate);
  const missing = summits?.filter(s => !photos.some(p => p.peakId === s.id)).length ?? 0;

  return (
    <section className="border-t border-line pt-4" aria-labelledby="summits-title">
      <h3 id="summits-title" className="text-[13px] font-medium text-ink">
        {summits && summits.length > 1 ? `Summit selfies · ${summits.length} summits` : 'Summit selfie'}
      </h3>
      {summits === null ? (
        <p className="mt-2 flex items-center gap-2 text-[13px] text-ink-2">
          <Spinner className="w-3.5 h-3.5" /> Looking for the summits on this route…
        </p>
      ) : (
        <>
          {prompt && missing > 0 && (
            <p className="mt-1 text-[13px] text-ink-2">
              {summits.length === 1 ? 'Add a selfie from the top.' : 'Add a selfie from each summit you reached.'} They show on the
              summit map.
            </p>
          )}
          <ul className="mt-3 space-y-3">
            {summits.map(summit => {
              const own = photosOf(summit.id);
              return (
                <li key={summit.id}>
                  <p className="flex items-baseline gap-2 text-sm">
                    <Mountain className="w-3.5 h-3.5 self-center text-success shrink-0" aria-hidden="true" />
                    <span className="font-medium text-ink truncate">{summit.name}</span>
                    <span className="shrink-0 text-[13px] text-ink-3 tabular-nums">{eleLabel(summit.ele)}</span>
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {own.map((photo, i) => (
                      <PhotoThumb
                        key={photo.id}
                        apiFetch={apiFetch}
                        photo={photo}
                        className="w-16 h-16"
                        onClick={() => setViewing({ peakId: summit.id, index: i })}
                      />
                    ))}
                    <AddSelfieButton
                      apiFetch={apiFetch}
                      peakId={summit.id}
                      activityId={activityId}
                      onAdded={photo => setPhotos(prev => [photo, ...prev])}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {viewing && (
        <PhotoViewer
          apiFetch={apiFetch}
          photos={photosOf(viewing.peakId)}
          index={viewing.index}
          onClose={() => setViewing(null)}
          onDeleted={id => setPhotos(prev => prev.filter(p => p.id !== id))}
        />
      )}
    </section>
  );
};
