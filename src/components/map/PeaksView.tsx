import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Mountain, X } from 'lucide-react';
import type { FeatureCollection } from 'geojson';
import { LngLatBounds, Marker, type Map as MapLibreMap, type MapMouseEvent } from 'maplibre-gl';
import { ClimbedPeak, MapTrack, Peak, SummitPhoto } from '../../types';
import { decodePolyline } from '../../lib/polyline';
import { toYMD } from '../../lib/format';
import { byClimbDate, photoUrl } from '../../lib/photos';
import { AddSelfieButton, PhotoThumb, PhotoViewer, climbDateLabel as dateLabel, eleLabel } from '../SummitPhotos';
import { Button, Card, IconButton, SegmentedControl, Spinner, cx } from '../ui';
import { sportName } from '../SportTabs';
import { Basemap, ICON_RATIO, MAP_FONT, MAP_PANEL, MapFrame, firstLabelLayer, mainArea, setGeoJson, triangleIcon, useMapLibre } from './mapCore';

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

// Same sports and tiles as the server (server/peaks.ts)
const SUMMIT_SPORTS = ['Hike', 'Walk', 'Run', 'TrailRun', 'BackcountrySki', 'Snowshoe', 'RockClimbing'];
// Where the map starts: the area of these, rather than of everyday runs at home
const MOUNTAIN_SPORTS = ['Hike', 'TrailRun', 'BackcountrySki', 'Snowshoe', 'RockClimbing'];
const TILE_DEG = 0.25;
const MAX_AREA_TILES = 40;
// Below this zoom the map area is too large to load every summit in it
const MIN_PEAK_ZOOM = 10;
const MAX_OPEN_LISTED = 100;
// While OpenStreetMap is still loading some areas, ask again this often
const RECHECK_MS = 5000;
// From this zoom on, summits with selfies show the latest one on the map
const PHOTO_ZOOM = 11;

type ListMode = 'climbed' | 'open';
type SortMode = 'recent' | 'highest' | 'most' | 'name';

const HEIGHTS = [
  { value: 0, label: 'Any height' },
  { value: 1000, label: '1,000 m+' },
  { value: 2000, label: '2,000 m+' },
  { value: 3000, label: '3,000 m+' },
];

const SORTS: { value: SortMode; label: string }[] = [
  { value: 'recent', label: 'Recent' },
  { value: 'highest', label: 'Highest' },
  { value: 'most', label: 'Most climbed' },
  { value: 'name', label: 'Name' },
];


function tilesInView(map: MapLibreMap): string[] {
  const b = map.getBounds();
  const keys: string[] = [];
  for (let y = Math.floor(b.getSouth() / TILE_DEG); y <= Math.floor(b.getNorth() / TILE_DEG); y++) {
    for (let x = Math.floor(b.getWest() / TILE_DEG); x <= Math.floor(b.getEast() / TILE_DEG); x++) keys.push(`${y}_${x}`);
  }
  return keys;
}

export const PeaksView: React.FC<{
  tracks: MapTrack[];
  apiFetch: ApiFetch;
  onSelectActivity: (id: number) => void;
}> = ({ tracks, apiFetch, onSelectActivity }) => {
  const [climbed, setClimbed] = useState<ClimbedPeak[] | null>(null);
  const [failedAreas, setFailedAreas] = useState(0);
  const [loadingAreas, setLoadingAreas] = useState(0);
  const [error, setError] = useState('');
  const [basemap, setBasemap] = useState<Basemap>('topo');
  const [minEle, setMinEle] = useState(0);
  const [listMode, setListMode] = useState<ListMode>('climbed');
  const [sort, setSort] = useState<SortMode>('recent');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [view, setView] = useState<{ zoom: number; bounds: LngLatBounds } | null>(null);
  const [areaState, setAreaState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [tilesVersion, setTilesVersion] = useState(0);
  const [photos, setPhotos] = useState<SummitPhoto[]>([]);
  const [viewing, setViewing] = useState<{ peakId: number; index: number } | null>(null);
  const tiles = useRef(new Map<string, Peak[]>());
  const requested = useRef(new Set<string>());
  const containerRef = useRef<HTMLDivElement>(null);
  const { map, styleVersion, dark, locateNotice } = useMapLibre(containerRef, basemap, { locate: true });

  // ---------- Data ----------

  const loadClimbed = useCallback(async () => {
    setError('');
    try {
      const res = await apiFetch('/api/peaks/climbed');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Summits could not be loaded.');
      setClimbed(data.peaks);
      setPhotos(data.photos ?? []);
      setFailedAreas(data.failedAreas);
      setLoadingAreas(data.loadingAreas ?? 0);
    } catch (err: any) {
      setError(err.message || 'Summits could not be loaded.');
    }
  }, [apiFetch]);

  // Reloads when new routes arrive (e.g. right after they were fetched from Strava)
  useEffect(() => {
    loadClimbed();
  }, [loadClimbed, tracks.length]);

  useEffect(() => {
    if (loadingAreas === 0) return;
    const timer = setTimeout(loadClimbed, RECHECK_MS);
    return () => clearTimeout(timer);
  }, [loadingAreas, climbed, loadClimbed]);

  const climbedById = useMemo(() => new Map((climbed ?? []).map(p => [p.id, p])), [climbed]);

  // Selfies per summit, newest climb first
  const photosByPeak = useMemo(() => {
    const byPeak = new Map<number, SummitPhoto[]>();
    for (const photo of [...photos].sort(byClimbDate)) byPeak.set(photo.peakId, [...(byPeak.get(photo.peakId) ?? []), photo]);
    return byPeak;
  }, [photos]);
  const addPhoto = useCallback((photo: SummitPhoto) => setPhotos(prev => [photo, ...prev]), []);
  const removePhoto = useCallback((id: string) => setPhotos(prev => prev.filter(p => p.id !== id)), []);

  // Summits around the current map area, loaded tile by tile as the map moves
  useEffect(() => {
    if (!map) return;
    let recheck: ReturnType<typeof setTimeout> | undefined;
    const update = async () => {
      clearTimeout(recheck);
      setView({ zoom: map.getZoom(), bounds: map.getBounds() });
      if (map.getZoom() < MIN_PEAK_ZOOM) return;
      const keys = tilesInView(map);
      if (keys.length > MAX_AREA_TILES) return;
      const missing = keys.filter(k => !tiles.current.has(k) && !requested.current.has(k));
      if (missing.length === 0) return;
      missing.forEach(k => requested.current.add(k));
      setAreaState('loading');
      try {
        const res = await apiFetch(`/api/peaks/tiles?keys=${missing.join(',')}`);
        if (!res.ok) throw new Error();
        const data: { tiles: Record<string, Peak[]>; failed: string[]; loading?: string[] } = await res.json();
        for (const [key, peaks] of Object.entries(data.tiles)) tiles.current.set(key, peaks);
        data.failed.forEach(k => requested.current.delete(k));
        // Tiles OpenStreetMap is still working on are asked for again shortly
        const loading = data.loading ?? [];
        loading.forEach(k => requested.current.delete(k));
        if (loading.length) recheck = setTimeout(update, RECHECK_MS);
        setAreaState(loading.length ? 'loading' : data.failed.length ? 'failed' : 'idle');
      } catch {
        missing.forEach(k => requested.current.delete(k));
        setAreaState('failed');
      }
      setTilesVersion(v => v + 1);
    };
    update();
    map.on('moveend', update);
    return () => {
      clearTimeout(recheck);
      map.off('moveend', update);
    };
  }, [map, apiFetch]);

  const allPeaks = useMemo(() => {
    const byId = new Map<number, Peak>();
    for (const peaks of tiles.current.values()) for (const p of peaks) byId.set(p.id, p);
    for (const p of climbed ?? []) byId.set(p.id, p);
    // A summit with a selfie stays on the map even if the activity that reached it was deleted
    for (const p of photos) if (!byId.has(p.peakId)) byId.set(p.peakId, { id: p.peakId, name: p.peakName, ele: p.ele, lat: p.lat, lon: p.lon });
    return byId;
    // tilesVersion marks changes to the tile cache, which lives in a ref
  }, [climbed, photos, tilesVersion]);

  const tallEnough = useCallback((p: Peak) => minEle === 0 || (p.ele ?? 0) >= minEle, [minEle]);

  const summitTracks = useMemo(() => tracks.filter(t => SUMMIT_SPORTS.includes(t.sport)), [tracks]);
  const summitRoutes = useMemo(() => summitTracks.map(t => decodePolyline(t.polyline)), [summitTracks]);

  // ---------- Map layers ----------

  const peaksGeojson = useMemo<FeatureCollection>(
    () => ({
      type: 'FeatureCollection',
      features: [...allPeaks.values()].filter(tallEnough).map(p => ({
        type: 'Feature',
        properties: { id: p.id, name: p.name, ele: p.ele ?? 0, climbed: climbedById.has(p.id) },
        geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
      })),
    }),
    [allPeaks, climbedById, tallEnough]
  );

  const routesGeojson = useMemo<FeatureCollection>(
    () => ({
      type: 'FeatureCollection',
      features: summitRoutes.map(coordinates => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } })),
    }),
    [summitRoutes]
  );

  useEffect(() => {
    if (!map || !styleVersion) return;
    setGeoJson(map, 'summit-routes', routesGeojson);
    setGeoJson(map, 'peaks', peaksGeojson);
    if (map.getLayer('peaks-climbed')) return;

    const success = dark ? '#51cf66' : '#2b8a3e';
    map.addImage('peak-climbed', triangleIcon(19, success, '#ffffff', true), { pixelRatio: ICON_RATIO });
    map.addImage('peak-open', triangleIcon(15, dark ? '#27292e' : '#ffffff', dark ? '#b4b2ad' : '#57534e', true), { pixelRatio: ICON_RATIO });

    const routeWidth = ['interpolate', ['linear'], ['zoom'], 6, 1.2, 14, 3] as any;
    const routeLayout = { 'line-join': 'round' as const, 'line-cap': 'round' as const };
    // The outline keeps the routes apart from the topographic map's own orange and yellow roads
    const labels = firstLabelLayer(map);
    map.addLayer(
      {
        id: 'summit-routes-casing',
        type: 'line',
        source: 'summit-routes',
        layout: routeLayout,
        paint: {
          'line-color': '#ffffff',
          'line-opacity': dark ? 0.35 : 0.8,
          'line-gap-width': routeWidth,
          'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.8, 14, 1.5],
        },
      },
      labels
    );
    map.addLayer(
      {
        id: 'summit-routes',
        type: 'line',
        source: 'summit-routes',
        layout: routeLayout,
        paint: { 'line-color': dark ? '#ff6a1a' : '#f04a00', 'line-opacity': 0.9, 'line-width': routeWidth },
      },
      labels
    );
    const label = {
      'text-font': MAP_FONT,
      'text-anchor': 'top' as const,
      'text-optional': true,
    };
    const labelPaint = { 'text-halo-color': dark ? '#111214' : '#ffffff', 'text-halo-width': 1.5 };
    map.addLayer({
      id: 'peaks-open',
      type: 'symbol',
      source: 'peaks',
      minzoom: MIN_PEAK_ZOOM - 0.5,
      filter: ['!', ['get', 'climbed']],
      // Higher summits win where markers would overlap
      layout: {
        ...label,
        'icon-image': 'peak-open',
        'symbol-sort-key': ['-', 0, ['get', 'ele']],
        'icon-padding': 1,
        'text-field': ['step', ['zoom'], '', 13, ['get', 'name']],
        'text-size': 10.5,
        'text-offset': [0, 0.75],
      },
      paint: { ...labelPaint, 'text-color': dark ? '#b4b2ad' : '#57534e' },
    });
    map.addLayer({
      id: 'peak-selected',
      type: 'circle',
      source: 'peaks',
      filter: ['==', ['get', 'id'], -1],
      paint: {
        'circle-radius': 15,
        'circle-color': dark ? '#7c9cff' : '#2e5bd8',
        'circle-opacity': 0.18,
        'circle-stroke-width': 2,
        'circle-stroke-color': dark ? '#7c9cff' : '#2e5bd8',
      },
    });
    map.addLayer({
      id: 'peaks-climbed',
      type: 'symbol',
      source: 'peaks',
      filter: ['get', 'climbed'],
      layout: {
        ...label,
        'icon-image': 'peak-climbed',
        'icon-allow-overlap': true,
        'text-field': ['step', ['zoom'], '', 11, ['get', 'name']],
        'text-size': 11.5,
        'text-offset': [0, 0.85],
      },
      paint: { ...labelPaint, 'text-color': dark ? '#ededeb' : '#1b1a18' },
    });
  }, [map, styleVersion, dark, routesGeojson, peaksGeojson]);

  useEffect(() => {
    if (map?.getLayer('peak-selected')) map.setFilter('peak-selected', ['==', ['get', 'id'], selectedId ?? -1]);
  }, [map, styleVersion, selectedId]);

  // The latest selfie of each summit, as a round marker above its triangle
  const photoMarkers = useRef(new Map<number, { marker: Marker; element: HTMLElement; key: string }>());
  useEffect(() => {
    if (!map) return;
    const markers = photoMarkers.current;
    const wanted = new Map<number, SummitPhoto[]>();
    for (const [peakId, list] of photosByPeak) {
      const peak = allPeaks.get(peakId);
      if (peak && tallEnough(peak)) wanted.set(peakId, list);
    }
    for (const [peakId, entry] of markers) {
      const list = wanted.get(peakId);
      if (!list || entry.key !== `${list[0].id}:${list.length}`) {
        entry.marker.remove();
        markers.delete(peakId);
      }
    }
    for (const [peakId, list] of wanted) {
      if (markers.has(peakId)) continue;
      const latest = list[0];
      const element = document.createElement('button');
      element.type = 'button';
      element.className = 'peak-photo-marker';
      element.setAttribute('aria-label', `${latest.peakName}: ${list.length === 1 ? '1 selfie' : `${list.length} selfies`}`);
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      element.appendChild(img);
      photoUrl(apiFetch, latest.id, 'thumb').then(url => (img.src = url), () => undefined);
      if (list.length > 1) {
        const count = document.createElement('span');
        count.className = 'peak-photo-count';
        count.textContent = String(list.length);
        element.appendChild(count);
      }
      element.addEventListener('click', e => {
        e.stopPropagation();
        setSelectedId(peakId);
      });
      const marker = new Marker({ element, anchor: 'bottom', offset: [0, -9] }).setLngLat([latest.lon, latest.lat]).addTo(map);
      markers.set(peakId, { marker, element, key: `${latest.id}:${list.length}` });
    }
  }, [map, apiFetch, photosByPeak, allPeaks, tallEnough]);

  useEffect(
    () => () => {
      for (const { marker } of photoMarkers.current.values()) marker.remove();
      photoMarkers.current.clear();
    },
    []
  );

  // Hidden when zoomed out, where they would cover each other
  const zoom = view?.zoom ?? 0;
  useEffect(() => {
    map?.getContainer().classList.toggle('peak-photos-hidden', zoom < PHOTO_ZOOM);
  }, [map, zoom]);

  useEffect(() => {
    for (const [peakId, { element }] of photoMarkers.current) element.classList.toggle('is-selected', peakId === selectedId);
  }, [selectedId, photosByPeak]);

  // Start where the hikes and ski tours are
  const fitted = useRef(false);
  useEffect(() => {
    if (!map || fitted.current) return;
    fitted.current = true;
    const mountain = summitTracks.filter(t => MOUNTAIN_SPORTS.includes(t.sport)).map(t => decodePolyline(t.polyline));
    const area = mainArea(mountain.length > 0 ? mountain : summitRoutes);
    if (area) map.fitBounds(area, { padding: 40, maxZoom: 12, duration: 0 });
  }, [map, summitTracks, summitRoutes]);

  useEffect(() => {
    if (!map || !styleVersion) return;
    const layers = ['peaks-climbed', 'peaks-open'];
    const onClick = (e: MapMouseEvent) => {
      const { x, y } = e.point;
      const hit = map.queryRenderedFeatures([[x - 8, y - 8], [x + 8, y + 8]], { layers: layers.filter(l => map.getLayer(l)) });
      setSelectedId(hit.length ? Number(hit[0].properties.id) : null);
    };
    const pointer = () => (map.getCanvas().style.cursor = 'pointer');
    const reset = () => (map.getCanvas().style.cursor = '');
    map.on('click', onClick);
    for (const layer of layers) {
      map.on('mouseenter', layer, pointer);
      map.on('mouseleave', layer, reset);
    }
    return () => {
      map.off('click', onClick);
      for (const layer of layers) {
        map.off('mouseenter', layer, pointer);
        map.off('mouseleave', layer, reset);
      }
    };
  }, [map, styleVersion]);

  const showPeak = (peak: Peak) => {
    setSelectedId(peak.id);
    map?.flyTo({ center: [peak.lon, peak.lat], zoom: Math.max(map.getZoom(), 13) });
    // On phones the list sits below the map
    if (!window.matchMedia('(min-width: 1024px)').matches) {
      containerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  // ---------- Lists ----------

  const climbedList = useMemo(() => {
    const list = (climbed ?? []).filter(tallEnough);
    const byName = (a: ClimbedPeak, b: ClimbedPeak) => a.name.localeCompare(b.name);
    if (sort === 'highest') return [...list].sort((a, b) => (b.ele ?? 0) - (a.ele ?? 0) || byName(a, b));
    if (sort === 'most') return [...list].sort((a, b) => b.climbs.length - a.climbs.length || byName(a, b));
    if (sort === 'name') return [...list].sort(byName);
    return list;
  }, [climbed, sort, tallEnough]);

  const zoomedIn = (view?.zoom ?? 0) >= MIN_PEAK_ZOOM;
  const openInView = useMemo(() => {
    if (!view || !zoomedIn) return [];
    return [...allPeaks.values()]
      .filter(p => !climbedById.has(p.id) && tallEnough(p) && view.bounds.contains([p.lon, p.lat]))
      .sort((a, b) => (b.ele ?? -1) - (a.ele ?? -1) || a.name.localeCompare(b.name));
  }, [view, zoomedIn, allPeaks, climbedById, tallEnough]);

  const stats = useMemo(() => {
    const peaks = climbed ?? [];
    const highest = peaks.reduce<ClimbedPeak | null>((top, p) => (!top || (p.ele ?? 0) > (top.ele ?? 0) ? p : top), null);
    const year = toYMD(new Date()).slice(0, 4);
    return { count: peaks.length, highest, thisYear: peaks.filter(p => p.climbs.some(c => c.date.startsWith(year))).length };
  }, [climbed]);

  const selected = selectedId !== null ? allPeaks.get(selectedId) : undefined;
  const selectedClimbs = selected ? climbedById.get(selected.id)?.climbs : undefined;
  const selectedPhotos = (selected && photosByPeak.get(selected.id)) || [];

  // ---------- Render ----------

  const listModes: { value: ListMode; label: React.ReactNode }[] = [
    { value: 'climbed', label: `Climbed${climbed ? ` ${climbedList.length}` : ''}` },
    { value: 'open', label: `Not yet${zoomedIn ? ` ${openInView.length}` : ''}` },
  ];

  let list: React.ReactNode;
  if (listMode === 'climbed') {
    if (error) {
      list = (
        <div className="p-4 text-sm text-ink-2 space-y-3">
          <p>{error}</p>
          <Button variant="secondary" size="sm" onClick={loadClimbed}>
            Try again
          </Button>
        </div>
      );
    } else if (climbed === null) {
      list = (
        <div className="p-4 flex gap-3 text-sm text-ink-2">
          <Spinner className="mt-0.5 shrink-0" />
          <p>Finding the summits on your routes. The first time takes up to a minute while summit data loads from OpenStreetMap.</p>
        </div>
      );
    } else if (climbedList.length === 0) {
      list = (
        <p className="p-4 text-sm text-ink-2">
          {climbed.length === 0
            ? 'No summits on your routes yet. Hikes, runs, walks and ski tours count when they pass the summit.'
            : 'No climbed summits at this height.'}
        </p>
      );
    } else {
      list = (
        <ul className="divide-y divide-line">
          {climbedList.map(p => {
            const latest = photosByPeak.get(p.id)?.[0];
            return (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => showPeak(p)}
                  className={cx(
                    'w-full flex items-center gap-3 text-left px-4 py-2.5 hover:bg-surface-2 transition-colors',
                    p.id === selectedId && 'bg-surface-2'
                  )}
                >
                  {latest && <PhotoThumb apiFetch={apiFetch} photo={latest} className="w-9 h-9 rounded-full" />}
                  <span className="block min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="truncate text-sm font-medium text-ink">{p.name}</span>
                      <span className="shrink-0 text-[13px] text-ink-2 tabular-nums">{eleLabel(p.ele)}</span>
                    </span>
                    <span className="block text-xs text-ink-3 tabular-nums">
                      {p.climbs.length > 1 ? `${p.climbs.length}× · last ` : ''}
                      {dateLabel(p.climbs[0].date)}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      );
    }
  } else if (!zoomedIn) {
    list = <p className="p-4 text-sm text-ink-2">Zoom in on the map to see the summits there that you haven't climbed yet.</p>;
  } else if (openInView.length === 0) {
    list = (
      <p className="p-4 text-sm text-ink-2">
        {areaState === 'loading' ? 'Loading summits…' : 'Every summit in this map area is climbed, or none is high enough.'}
      </p>
    );
  } else {
    list = (
      <ul className="divide-y divide-line">
        {openInView.slice(0, MAX_OPEN_LISTED).map(p => (
          <li key={p.id}>
            <button
              type="button"
              onClick={() => showPeak(p)}
              className={cx(
                'w-full flex items-baseline justify-between gap-3 text-left px-4 py-2.5 hover:bg-surface-2 transition-colors',
                p.id === selectedId && 'bg-surface-2'
              )}
            >
              <span className="truncate text-sm text-ink">{p.name}</span>
              <span className="shrink-0 text-[13px] text-ink-2 tabular-nums">{eleLabel(p.ele)}</span>
            </button>
          </li>
        ))}
        {openInView.length > MAX_OPEN_LISTED && (
          <li className="px-4 py-2.5 text-xs text-ink-3">
            Highest {MAX_OPEN_LISTED} of {openInView.length.toLocaleString('en-US')}. Zoom in for the rest.
          </li>
        )}
      </ul>
    );
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <MapFrame
        containerRef={containerRef}
        basemap={basemap}
        onBasemapChange={setBasemap}
        notice={locateNotice}
        className="h-[calc(100dvh-22rem)] min-h-[360px] sm:h-[60vh] lg:h-[calc(100vh-13rem)]"
      >
        {areaState !== 'idle' && zoomedIn && (
          <div className={cx('absolute top-2.5 left-2.5 z-10 rounded-full px-3 h-8 text-xs text-ink-2 flex items-center gap-2', MAP_PANEL)}>
            {areaState === 'loading' ? (
              <>
                <Spinner className="w-3 h-3" /> Loading summits
              </>
            ) : (
              'Some summits could not be loaded'
            )}
          </div>
        )}

        {selected && (
          <div
            className={cx(
              'absolute z-10 left-2.5 right-2.5 bottom-2.5 sm:right-auto sm:w-80 flex flex-col max-h-[60%] rounded-xl',
              MAP_PANEL
            )}
          >
            <div className="flex items-start justify-between gap-2 pl-3 pr-1 pt-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-ink">{selected.name}</p>
                <p className="text-xs text-ink-2 tabular-nums">
                  {eleLabel(selected.ele)} ·{' '}
                  {selectedClimbs ? (
                    <span className="text-success font-medium">Climbed {selectedClimbs.length === 1 ? 'once' : `${selectedClimbs.length} times`}</span>
                  ) : (
                    'Not climbed yet'
                  )}
                </p>
              </div>
              <IconButton label="Close" size="sm" onClick={() => setSelectedId(null)}>
                <X className="w-4 h-4" />
              </IconButton>
            </div>
            <div className="min-h-0 overflow-y-auto">
              {selectedPhotos.length > 0 && (
                <div className="flex gap-1.5 overflow-x-auto px-3 pt-2 pb-1" aria-label="Selfies on this summit">
                  {selectedPhotos.map((photo, i) => (
                    <PhotoThumb
                      key={photo.id}
                      apiFetch={apiFetch}
                      photo={photo}
                      className="w-16 h-16"
                      onClick={() => setViewing({ peakId: selected.id, index: i })}
                    />
                  ))}
                </div>
              )}
              {selectedClimbs && (
                <ul className="mt-1">
                  {selectedClimbs.map(c => {
                    const count = selectedPhotos.filter(p => p.activityId === c.activityId).length;
                    return (
                      <li key={c.activityId} className="flex flex-wrap items-center pr-1.5">
                        <button
                          type="button"
                          onClick={() => onSelectActivity(c.activityId)}
                          className="min-w-0 flex-1 text-left px-3 py-1.5 hover:bg-surface-2/70 transition-colors rounded-r-lg"
                        >
                          <span className="block truncate text-[13px] text-ink">{c.name}</span>
                          <span className="block text-xs text-ink-3 tabular-nums">
                            {dateLabel(c.date)} · {sportName(c.sport)}
                            {count > 0 && ` · ${count === 1 ? '1 selfie' : `${count} selfies`}`}
                          </span>
                        </button>
                        <AddSelfieButton
                          apiFetch={apiFetch}
                          peakId={selected.id}
                          activityId={c.activityId}
                          onAdded={addPhoto}
                          compact
                          label={`Add a selfie from ${dateLabel(c.date)}`}
                        />
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <a
              href={`https://www.openstreetmap.org/node/${selected.id}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1.5 px-3 py-2 text-xs text-accent hover:underline"
            >
              View on OpenStreetMap <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </a>
          </div>
        )}
      </MapFrame>

      {viewing && (
        <PhotoViewer
          apiFetch={apiFetch}
          photos={photosByPeak.get(viewing.peakId) ?? []}
          index={viewing.index}
          onClose={() => setViewing(null)}
          onDeleted={removePhoto}
        />
      )}

      <Card className="flex flex-col overflow-hidden lg:h-[calc(100vh-13rem)]">
        <div className="grid grid-cols-3 border-b border-line">
          <div className="px-4 py-3 border-r border-line">
            <p className="text-xs text-ink-3">Climbed</p>
            <p className="text-lg font-semibold text-ink tabular-nums">{climbed ? stats.count : '–'}</p>
          </div>
          <div className="px-4 py-3 border-r border-line">
            <p className="text-xs text-ink-3">This year</p>
            <p className="text-lg font-semibold text-ink tabular-nums">{climbed ? stats.thisYear : '–'}</p>
          </div>
          <div className="px-4 py-3 min-w-0">
            <p className="text-xs text-ink-3">Highest</p>
            <p className="text-lg font-semibold text-ink tabular-nums truncate" title={stats.highest?.name}>
              {stats.highest?.ele !== undefined ? `${stats.highest.ele.toLocaleString('en-US')} m` : '–'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 border-b border-line">
          <SegmentedControl options={listModes} value={listMode} onChange={setListMode} ariaLabel="Summits to list" />
          <select
            aria-label="Minimum height"
            value={minEle}
            onChange={e => setMinEle(Number(e.target.value))}
            className="ml-auto h-8 rounded-lg border border-line bg-surface px-2 text-[13px] text-ink"
          >
            {HEIGHTS.map(h => (
              <option key={h.value} value={h.value}>
                {h.label}
              </option>
            ))}
          </select>
        </div>

        {listMode === 'climbed' && climbedList.length > 1 && (
          <div className="flex items-center gap-2 px-4 pt-2.5 text-xs text-ink-3">
            <Mountain className="w-3.5 h-3.5" aria-hidden="true" />
            <label htmlFor="peak-sort">Sort by</label>
            <select
              id="peak-sort"
              value={sort}
              onChange={e => setSort(e.target.value as SortMode)}
              className="bg-transparent text-ink font-medium focus-visible:outline-offset-2"
            >
              {SORTS.map(s => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="flex-1 lg:overflow-y-auto">{list}</div>

        {loadingAreas > 0 && (
          <div role="status" className="flex items-center gap-2 border-t border-line px-4 py-2.5 text-xs text-ink-3">
            <Spinner className="w-3 h-3 shrink-0" />
            Still checking {loadingAreas === 1 ? '1 area' : `${loadingAreas} areas`}. OpenStreetMap is slow right now.
          </div>
        )}

        {failedAreas > 0 && loadingAreas === 0 && (
          <div className="flex items-center gap-3 border-t border-line px-4 py-2.5 text-xs text-ink-3">
            <p className="flex-1">Summits for some of your routes could not be checked, because OpenStreetMap is busy.</p>
            <Button variant="secondary" size="sm" onClick={loadClimbed}>
              Retry
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
};
