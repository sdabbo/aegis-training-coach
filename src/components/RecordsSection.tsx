import React, { useCallback, useEffect, useState } from 'react';
import { Footprints, Trophy } from 'lucide-react';
import { StravaActivity } from '../types';
import { Badge, Button, Card, SectionTitle, Spinner, cx } from './ui';
import { formatDayMonth, parseYMD } from '../lib/format';
import { openStravaAuthorization } from '../lib/strava';

interface RecordsData {
  bests: { label: string; meters: number; seconds: number; activityId: number; activityName: string; date: string }[];
  progress: { checked: number; total: number };
  shoes: {
    status: 'ok' | 'needs_permission' | 'not_connected' | 'unavailable';
    items: { id: string; name: string; km: number; primary: boolean }[];
    lifeKm: number;
  };
}

function formatTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

const paceLabel = (seconds: number, meters: number) => {
  const perKm = Math.round(seconds / (meters / 1000));
  return `${Math.floor(perKm / 60)}:${String(perKm % 60).padStart(2, '0')} /km`;
};

function dateLabel(ymd: string): string {
  const d = parseYMD(ymd);
  return d.getFullYear() === new Date().getFullYear() ? formatDayMonth(d) : `${formatDayMonth(d)}, ${d.getFullYear()}`;
}

// Personal bests from Strava's best efforts, and how worn the shoes are. Best efforts of older runs are
// fetched a batch at a time, so a long history fills in over a few visits.
export const RecordsSection: React.FC<{
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  activities: StravaActivity[];
  onSelectActivity: (activity: StravaActivity) => void;
}> = ({ apiFetch, activities, onSelectActivity }) => {
  const [data, setData] = useState<RecordsData | null>(null);
  const [failed, setFailed] = useState(false);
  const [permissionError, setPermissionError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await apiFetch('/api/records');
      if (!res.ok) throw new Error();
      setData(await res.json());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [apiFetch]);

  // Again when a new run arrives
  useEffect(() => {
    load();
  }, [load, activities.length]);

  // After the athlete allowed access to their shoes on Strava
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') load();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [load]);

  if (failed && !data) return null;
  if (!data) {
    return (
      <Card className="flex justify-center py-8">
        <Spinner />
      </Card>
    );
  }

  const { bests, progress, shoes } = data;
  const checking = progress.checked < progress.total;
  const byId = new Map(activities.map(a => [a.id, a]));

  const allowShoes = async () => {
    setPermissionError('');
    try {
      await openStravaAuthorization(apiFetch);
    } catch (err: any) {
      setPermissionError(err.message);
    }
  };

  const bestsCard = (
    <section>
      <SectionTitle
        aside={
          checking ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-ink-3 tabular-nums">
              <Spinner className="w-3 h-3" />
              {progress.checked.toLocaleString('en-US')} of {progress.total.toLocaleString('en-US')} runs checked
            </span>
          ) : undefined
        }
      >
        Personal bests
      </SectionTitle>
      <Card className="overflow-hidden">
        {bests.length === 0 ? (
          <div className="flex gap-3 px-4 py-4 text-sm text-ink-2">
            <Trophy className="w-4 h-4 mt-0.5 shrink-0 text-ink-3" aria-hidden="true" />
            <p>
              {checking
                ? 'Looking through your runs on Strava for your fastest 1 km, 5 km, 10 km and longer. This takes a few visits for a long history.'
                : 'Your fastest 1 km, 5 km, 10 km, half and full marathon show up here once you have runs that long on Strava.'}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {bests.map(best => {
              const activity = byId.get(best.activityId);
              return (
                <li key={best.meters}>
                  <button
                    type="button"
                    disabled={!activity}
                    onClick={() => activity && onSelectActivity(activity)}
                    className="w-full grid grid-cols-[6.5rem_minmax(0,1fr)_auto] items-baseline gap-3 px-4 py-2.5 text-left hover:bg-surface-2 transition-colors disabled:pointer-events-none"
                  >
                    <span className="text-[13px] text-ink-2">{best.label}</span>
                    <span className="min-w-0">
                      <span className="text-[15px] font-semibold text-ink tabular-nums">{formatTime(best.seconds)}</span>
                      <span className="ml-2 text-xs text-ink-3 tabular-nums">{paceLabel(best.seconds, best.meters)}</span>
                    </span>
                    <span className="text-xs text-ink-3 tabular-nums text-right" title={best.activityName}>
                      {dateLabel(best.date)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </section>
  );

  let shoesBody: React.ReactNode;
  if (shoes.status === 'needs_permission') {
    shoesBody = (
      <div className="space-y-3 px-4 py-4 text-sm text-ink-2">
        <p>To show how far your shoes have gone, Aegis needs permission to read your gear on Strava.</p>
        <Button variant="secondary" size="sm" onClick={allowShoes}>
          Allow on Strava
        </Button>
        {permissionError && (
          <p role="alert" className="text-[13px] text-danger">
            {permissionError}
          </p>
        )}
      </div>
    );
  } else if (shoes.status !== 'ok') {
    shoesBody = (
      <p className="px-4 py-4 text-sm text-ink-2">
        {shoes.status === 'not_connected' ? 'Connect Strava to see your shoes.' : 'Your shoes could not be loaded from Strava.'}
      </p>
    );
  } else if (shoes.items.length === 0) {
    shoesBody = (
      <div className="flex gap-3 px-4 py-4 text-sm text-ink-2">
        <Footprints className="w-4 h-4 mt-0.5 shrink-0 text-ink-3" aria-hidden="true" />
        <p>No shoes on Strava yet. Add them under Settings → My Gear on Strava and pick them for your runs.</p>
      </div>
    );
  } else {
    shoesBody = (
      <ul className="divide-y divide-line">
        {shoes.items.map(shoe => {
          const share = shoe.km / shoes.lifeKm;
          const left = shoes.lifeKm - shoe.km;
          return (
            <li key={shoe.id} className="px-4 py-3">
              <div className="flex items-baseline justify-between gap-3">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-sm font-medium text-ink">{shoe.name}</span>
                  {shoe.primary && <Badge>Default</Badge>}
                </span>
                <span className="shrink-0 text-[13px] text-ink tabular-nums">{shoe.km.toLocaleString('en-US')} km</span>
              </div>
              <div
                className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-3"
                role="meter"
                aria-label={`${shoe.name} wear`}
                aria-valuemin={0}
                aria-valuemax={shoes.lifeKm}
                aria-valuenow={Math.min(shoe.km, shoes.lifeKm)}
              >
                <div
                  className={cx('h-full rounded-full', share >= 1 ? 'bg-danger' : share >= 0.85 ? 'bg-warning' : 'bg-success')}
                  style={{ width: `${Math.min(100, share * 100)}%` }}
                />
              </div>
              <p className={cx('mt-1 text-xs tabular-nums', share >= 1 ? 'text-danger' : 'text-ink-3')}>
                {share >= 1
                  ? `${Math.abs(left).toLocaleString('en-US')} km past ${shoes.lifeKm} km: time for a new pair`
                  : `About ${left.toLocaleString('en-US')} km left of ${shoes.lifeKm} km`}
              </p>
            </li>
          );
        })}
      </ul>
    );
  }

  const shoesCard = (
    <section>
      <SectionTitle>Shoes</SectionTitle>
      <Card className="overflow-hidden">{shoesBody}</Card>
    </section>
  );

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {bestsCard}
      {shoesCard}
    </div>
  );
};
