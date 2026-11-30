import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { FeatureCollection } from 'geojson';
import type { MapGeoJSONFeature, MapMouseEvent } from 'maplibre-gl';
import { MapTrack } from '../../types';
import { decodePolyline } from '../../lib/polyline';
import { formatDayMonth, parseYMD } from '../../lib/format';
import { IconButton, cx } from '../ui';
import { SportTabs, buildSportTabs, matchesSport, sportName } from '../SportTabs';
import { Basemap, MAP_PANEL, MapFrame, firstLabelLayer, mainArea, setGeoJson, useMapLibre } from './mapCore';

const MAX_SELECTED = 6;

const kmLabel = (meters: number) => `${(meters / 1000).toLocaleString('en-US', { maximumFractionDigits: meters < 100000 ? 1 : 0 })} km`;

export const HeatmapView: React.FC<{ tracks: MapTrack[]; onSelectActivity: (id: number) => void }> = ({ tracks, onSelectActivity }) => {
  const [sport, setSport] = useState('all');
  const [year, setYear] = useState('all');
  const [basemap, setBasemap] = useState<Basemap>('streets');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);
  const { map, styleVersion, dark, locateNotice } = useMapLibre(containerRef, basemap, { scale: false, locate: true });

  const routes = useMemo(() => new Map(tracks.map(t => [t.id, decodePolyline(t.polyline)])), [tracks]);
  const { tabs, frequent } = useMemo(() => buildSportTabs(tracks.map(t => t.sport)), [tracks]);
  const years = useMemo(() => [...new Set(tracks.map(t => t.date.slice(0, 4)))].sort().reverse(), [tracks]);
  const activeSport = tabs.some(t => t.value === sport) ? sport : 'all';

  const visible = useMemo(
    () => tracks.filter(t => matchesSport(t.sport, activeSport, frequent) && (year === 'all' || t.date.startsWith(year))),
    [tracks, activeSport, frequent, year]
  );
  const totalMeters = useMemo(() => visible.reduce((sum, t) => sum + t.distance, 0), [visible]);

  const geojson = useMemo<FeatureCollection>(
    () => ({
      type: 'FeatureCollection',
      features: visible.map(t => ({
        type: 'Feature',
        properties: { id: t.id },
        geometry: { type: 'LineString', coordinates: routes.get(t.id)! },
      })),
    }),
    [visible, routes]
  );

  // Routes as overlapping translucent lines. Each also leaves a faint hot trace, which only adds up where many
  // routes share a way: often used ways glow near white on the dark map and deep red on the light one.
  useEffect(() => {
    if (!map || !styleVersion) return;
    setGeoJson(map, 'routes', geojson);
    if (map.getLayer('routes-line')) return;
    const color = dark ? '#ff6a1a' : '#fc4c02';
    const width = (z5: number, z12: number, z16: number) => ['interpolate', ['linear'], ['zoom'], 5, z5, 12, z12, 16, z16] as any;
    const line = { type: 'line' as const, source: 'routes', layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const } };
    const labels = firstLabelLayer(map);
    map.addLayer(
      {
        ...line,
        id: 'routes-glow',
        paint: { 'line-color': color, 'line-opacity': dark ? 0.1 : 0.06, 'line-blur': 4, 'line-width': width(4, 8, 14) },
      },
      labels
    );
    map.addLayer({ ...line, id: 'routes-line', paint: { 'line-color': color, 'line-opacity': dark ? 0.5 : 0.42, 'line-width': width(1, 1.8, 3.5) } }, labels);
    map.addLayer(
      {
        ...line,
        id: 'routes-hot',
        paint: { 'line-color': dark ? '#ffe3a1' : '#9c1c00', 'line-opacity': dark ? 0.12 : 0.1, 'line-width': width(0.7, 1.2, 2.2) },
      },
      labels
    );
    // The routes picked by a tap stay on top of everything
    const selected = ['in', ['get', 'id'], ['literal', []]] as any;
    map.addLayer({
      ...line,
      id: 'routes-selected-casing',
      filter: selected,
      paint: { 'line-color': dark ? '#111214' : '#ffffff', 'line-opacity': 0.85, 'line-width': width(4.5, 6, 9) },
    });
    map.addLayer({
      ...line,
      id: 'routes-selected',
      filter: selected,
      paint: { 'line-color': dark ? '#ffffff' : '#1b1a18', 'line-width': width(2, 3, 5) },
    });
  }, [map, styleVersion, geojson, dark]);

  useEffect(() => {
    const filter = ['in', ['get', 'id'], ['literal', selectedIds]] as any;
    for (const layer of ['routes-selected-casing', 'routes-selected']) if (map?.getLayer(layer)) map.setFilter(layer, filter);
  }, [map, styleVersion, selectedIds]);

  // Zoom to the routes whenever the filter changes
  const fittedFor = useRef('');
  useEffect(() => {
    const key = `${activeSport}|${year}|${tracks.length}`;
    if (!map || fittedFor.current === key) return;
    const firstFit = fittedFor.current === '';
    fittedFor.current = key;
    setSelectedIds([]);
    const area = mainArea(visible.map(t => routes.get(t.id)!));
    if (area) map.fitBounds(area, { padding: 40, maxZoom: 13, duration: firstFit ? 0 : 600 });
  }, [map, activeSport, year, tracks.length, visible, routes]);

  // Clicking routes lists the activities there
  useEffect(() => {
    if (!map || !styleVersion) return;
    const onClick = (e: MapMouseEvent) => {
      const { x, y } = e.point;
      const features: MapGeoJSONFeature[] = map.getLayer('routes-line')
        ? map.queryRenderedFeatures([[x - 6, y - 6], [x + 6, y + 6]], { layers: ['routes-line'] })
        : [];
      setSelectedIds([...new Set(features.map(f => Number(f.properties.id)))].slice(0, MAX_SELECTED));
    };
    const pointer = () => (map.getCanvas().style.cursor = 'pointer');
    const reset = () => (map.getCanvas().style.cursor = '');
    map.on('click', onClick);
    map.on('mouseenter', 'routes-line', pointer);
    map.on('mouseleave', 'routes-line', reset);
    return () => {
      map.off('click', onClick);
      map.off('mouseenter', 'routes-line', pointer);
      map.off('mouseleave', 'routes-line', reset);
    };
  }, [map, styleVersion]);

  const selected = selectedIds
    .map(id => tracks.find(t => t.id === id))
    .filter((t): t is MapTrack => Boolean(t))
    .sort((a, b) => b.date.localeCompare(a.date));

  return (
    <div className="space-y-3">
      <SportTabs tabs={tabs} value={activeSport} onChange={setSport} />
      <MapFrame
        containerRef={containerRef}
        basemap={basemap}
        onBasemapChange={setBasemap}
        notice={locateNotice}
        className="h-[calc(100dvh-21rem)] min-h-[360px] sm:h-[65vh] lg:h-[calc(100vh-14rem)]"
      >
        <div className={cx('absolute top-2.5 left-2.5 z-10 rounded-xl pl-3 pr-1.5 py-2', MAP_PANEL)}>
          <p className="text-lg font-semibold leading-tight text-ink tabular-nums">{kmLabel(totalMeters)}</p>
          <div className="flex items-center gap-1 text-xs text-ink-2 tabular-nums">
            <span>
              {visible.length.toLocaleString('en-US')} {visible.length === 1 ? 'route' : 'routes'} ·
            </span>
            <select
              aria-label="Year"
              value={year}
              onChange={e => setYear(e.target.value)}
              className="-my-0.5 rounded bg-transparent py-0.5 font-medium text-ink hover:bg-surface-2"
            >
              <option value="all">All years</option>
              {years.map(y => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </div>
        </div>

        {selected.length > 0 && (
          <div
            className={cx(
              'absolute z-10 left-2.5 right-2.5 bottom-2.5 sm:right-auto sm:w-80 flex flex-col max-h-[55%] rounded-xl',
              MAP_PANEL
            )}
          >
            <div className="flex items-center justify-between pl-3 pr-1 pt-1">
              <p className="text-[13px] font-medium text-ink">
                {selected.length === 1 ? '1 activity here' : `${selected.length}${selected.length === MAX_SELECTED ? '+' : ''} activities here`}
              </p>
              <IconButton label="Close" size="sm" onClick={() => setSelectedIds([])}>
                <X className="w-4 h-4" />
              </IconButton>
            </div>
            <ul className="pb-1.5 overflow-y-auto">
              {selected.map(t => (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => onSelectActivity(t.id)}
                    className="w-full text-left px-3 py-1.5 hover:bg-surface-2/70 transition-colors"
                  >
                    <span className="block truncate text-sm text-ink">{t.name}</span>
                    <span className="block text-xs text-ink-3 tabular-nums">
                      {formatDayMonth(parseYMD(t.date))}, {t.date.slice(0, 4)} · {sportName(t.sport)} · {kmLabel(t.distance)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </MapFrame>
    </div>
  );
};
