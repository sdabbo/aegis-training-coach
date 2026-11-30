import React, { useCallback, useEffect, useState } from 'react';
import { Map as MapIcon } from 'lucide-react';
import { MapTrack } from '../types';
import { Button, Card, EmptyState, PageHeader, SegmentedControl, Spinner } from './ui';
import { HeatmapView } from './map/HeatmapView';
import { PeaksView } from './map/PeaksView';
import type { MapMode } from '../lib/router';

const MODES: { value: MapMode; label: string }[] = [
  { value: 'heatmap', label: 'Heatmap' },
  { value: 'peaks', label: 'Peaks' },
];

const ROUTE_POLL_MS = 4000;

export const MapView: React.FC<{
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  isStravaConnected: boolean;
  // Heatmap or peaks, from the page's address (/map or /map/peaks)
  mode: MapMode;
  onModeChange: (mode: MapMode) => void;
  onSelectActivity: (id: number) => void;
  onOpenSettings: () => void;
}> = ({ apiFetch, isStravaConnected, mode, onModeChange, onSelectActivity, onOpenSettings }) => {
  const [tracks, setTracks] = useState<MapTrack[] | null>(null);
  const [loadingRoutes, setLoadingRoutes] = useState(false);
  const [error, setError] = useState('');

  const loadTracks = useCallback(async () => {
    try {
      const res = await apiFetch('/api/map/tracks');
      if (!res.ok) throw new Error();
      const data: { tracks: MapTrack[]; loadingRoutes: boolean } = await res.json();
      setTracks(data.tracks);
      setLoadingRoutes(data.loadingRoutes);
      setError('');
    } catch {
      setError('Your routes could not be loaded.');
    }
  }, [apiFetch]);

  useEffect(() => {
    loadTracks();
  }, [loadTracks]);

  // The first visit fetches routes from Strava for activities imported before routes were stored
  useEffect(() => {
    if (!loadingRoutes) return;
    const timer = setInterval(loadTracks, ROUTE_POLL_MS);
    return () => clearInterval(timer);
  }, [loadingRoutes, loadTracks]);

  const header = (
    <PageHeader
      title="Map"
      description="Everywhere your activities took you, and the summits you've reached."
      actions={<SegmentedControl options={MODES} value={mode} onChange={onModeChange} ariaLabel="Map view" />}
    />
  );

  let body: React.ReactNode;
  if (error && !tracks) {
    body = (
      <Card>
        <EmptyState
          icon={<MapIcon className="w-5 h-5" />}
          title="Routes could not be loaded"
          description="Check your connection and try again."
          action={
            <Button variant="secondary" onClick={loadTracks}>
              Try again
            </Button>
          }
        />
      </Card>
    );
  } else if (!tracks || (tracks.length === 0 && loadingRoutes)) {
    body = (
      <Card>
        <EmptyState
          icon={<Spinner />}
          title={loadingRoutes ? 'Fetching your routes from Strava…' : 'Loading your routes…'}
          description={loadingRoutes ? 'This happens once and takes about a minute for a long history.' : undefined}
        />
      </Card>
    );
  } else if (tracks.length === 0) {
    body = (
      <Card>
        <EmptyState
          icon={<MapIcon className="w-5 h-5" />}
          title={isStravaConnected ? 'No routes yet' : 'Connect Strava'}
          description={
            isStravaConnected
              ? 'Activities recorded with GPS show up here after they are synced from Strava.'
              : 'Your routes come from Strava. Connect it to see your heatmap and the summits you have climbed.'
          }
          action={
            isStravaConnected ? undefined : (
              <Button variant="strava" onClick={onOpenSettings}>
                Connect Strava
              </Button>
            )
          }
        />
      </Card>
    );
  } else {
    body = (
      <>
        {loadingRoutes && (
          <div role="status" className="mb-3 flex items-center gap-2 text-[13px] text-ink-2">
            <Spinner />
            Fetching the rest of your routes from Strava…
          </div>
        )}
        {mode === 'heatmap' ? (
          <HeatmapView tracks={tracks} onSelectActivity={onSelectActivity} />
        ) : (
          <PeaksView tracks={tracks} apiFetch={apiFetch} onSelectActivity={onSelectActivity} />
        )}
      </>
    );
  }

  return (
    <div>
      {header}
      {body}
    </div>
  );
};
