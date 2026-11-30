// An activity's route on a small map in its dialog, with the start and finish, the summits it reached and
// the selfies taken on them
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { LngLatBounds, Marker } from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import type { Peak, SummitPhoto } from '../../types';
import { decodePolyline } from '../../lib/polyline';
import { byClimbDate, photoUrl } from '../../lib/photos';
import { Basemap, ICON_RATIO, MAP_FONT, MapFrame, firstLabelLayer, setGeoJson, triangleIcon, useMapLibre } from './mapCore';

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

// Start and finish closer than this are one point: a loop
const SAME_PLACE_DEG = 0.0015;

const ActivityRouteMap: React.FC<{
  apiFetch: ApiFetch;
  polyline: string;
  summits: Peak[];
  photos: SummitPhoto[];
  mountains: boolean;
}> = ({ apiFetch, polyline, summits, photos, mountains }) => {
  const [basemap, setBasemap] = useState<Basemap>(mountains ? 'topo' : 'streets');
  const containerRef = useRef<HTMLDivElement>(null);
  const { map, styleVersion, dark } = useMapLibre(containerRef, basemap, { cooperative: true, scale: false });
  const route = useMemo(() => decodePolyline(polyline), [polyline]);

  const routeGeojson = useMemo<FeatureCollection>(
    () => ({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: route } }] }),
    [route]
  );

  const pointsGeojson = useMemo<FeatureCollection>(() => {
    const start = route[0];
    const end = route[route.length - 1];
    const loop = start && end && Math.abs(start[0] - end[0]) < SAME_PLACE_DEG && Math.abs(start[1] - end[1]) < SAME_PLACE_DEG;
    const ends = start ? (loop ? [{ kind: 'start', at: start }] : [{ kind: 'start', at: start }, { kind: 'end', at: end }]) : [];
    return {
      type: 'FeatureCollection',
      features: [
        ...ends.map(e => ({ type: 'Feature' as const, properties: { kind: e.kind }, geometry: { type: 'Point' as const, coordinates: e.at } })),
        ...summits.map(p => ({
          type: 'Feature' as const,
          properties: { kind: 'summit', label: p.ele !== undefined ? `${p.name}\n${p.ele.toLocaleString('en-US')} m` : p.name },
          geometry: { type: 'Point' as const, coordinates: [p.lon, p.lat] },
        })),
      ],
    };
  }, [route, summits]);

  // The whole route in view, with room above for selfies and the base-map switch. Fitted once the map has
  // its final size: the dialog is still opening when the map is created.
  useEffect(() => {
    if (!map || route.length === 0) return;
    const bounds = new LngLatBounds();
    for (const point of route) bounds.extend(point);
    const fit = () => {
      map.resize();
      map.fitBounds(bounds, { padding: { top: 76, bottom: 36, left: 32, right: 32 }, maxZoom: 15, duration: 0 });
      // A small map keeps its credits folded behind the (i)
      map.getContainer().querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
    };
    if (map.loaded()) fit();
    else map.once('load', fit);
    return () => {
      map.off('load', fit);
    };
  }, [map, route]);

  useEffect(() => {
    if (!map || !styleVersion) return;
    setGeoJson(map, 'route', routeGeojson);
    setGeoJson(map, 'route-points', pointsGeojson);
    if (map.getLayer('route-line')) return;

    map.addImage('summit', triangleIcon(19, dark ? '#51cf66' : '#2b8a3e', '#ffffff', true), { pixelRatio: ICON_RATIO });
    const labels = firstLabelLayer(map);
    const width = ['interpolate', ['linear'], ['zoom'], 8, 2.5, 15, 4.5] as any;
    map.addLayer(
      {
        id: 'route-casing',
        type: 'line',
        source: 'route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-opacity': dark ? 0.45 : 0.9, 'line-gap-width': width, 'line-width': 1.5 },
      },
      labels
    );
    map.addLayer(
      {
        id: 'route-line',
        type: 'line',
        source: 'route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': dark ? '#ff6a1a' : '#f04a00', 'line-width': width },
      },
      labels
    );
    map.addLayer({
      id: 'route-ends',
      type: 'circle',
      source: 'route-points',
      filter: ['!=', ['get', 'kind'], 'summit'],
      paint: {
        'circle-radius': 6,
        'circle-color': ['match', ['get', 'kind'], 'start', '#2b8a3e', '#e03131'],
        'circle-stroke-width': 2.5,
        'circle-stroke-color': '#ffffff',
      },
    });
    map.addLayer({
      id: 'route-summits',
      type: 'symbol',
      source: 'route-points',
      filter: ['==', ['get', 'kind'], 'summit'],
      layout: {
        'icon-image': 'summit',
        'icon-allow-overlap': true,
        'text-field': ['get', 'label'],
        'text-font': MAP_FONT,
        'text-size': 11.5,
        'text-anchor': 'top',
        'text-offset': [0, 0.85],
        'text-optional': true,
      },
      paint: { 'text-color': dark ? '#ededeb' : '#1b1a18', 'text-halo-color': dark ? '#111214' : '#ffffff', 'text-halo-width': 1.5 },
    });
  }, [map, styleVersion, dark, routeGeojson, pointsGeojson]);

  // Each summit's first selfie from this activity, above its triangle
  useEffect(() => {
    if (!map) return;
    const markers: Marker[] = [];
    for (const summit of summits) {
      const own = photos.filter(p => p.peakId === summit.id).sort(byClimbDate);
      if (own.length === 0) continue;
      const element = document.createElement('div');
      element.className = 'peak-photo-marker';
      element.setAttribute('role', 'img');
      element.setAttribute('aria-label', `Selfie on ${summit.name}`);
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      element.appendChild(img);
      photoUrl(apiFetch, own[0].id, 'thumb').then(url => (img.src = url), () => undefined);
      if (own.length > 1) {
        const count = document.createElement('span');
        count.className = 'peak-photo-count';
        count.textContent = String(own.length);
        element.appendChild(count);
      }
      markers.push(new Marker({ element, anchor: 'bottom', offset: [0, -9] }).setLngLat([summit.lon, summit.lat]).addTo(map));
    }
    return () => markers.forEach(m => m.remove());
  }, [map, apiFetch, summits, photos]);

  return <MapFrame containerRef={containerRef} basemap={basemap} onBasemapChange={setBasemap} inset className="h-60 sm:h-72" />;
};

export default ActivityRouteMap;
