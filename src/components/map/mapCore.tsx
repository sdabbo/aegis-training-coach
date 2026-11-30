// Shared map setup: MapLibre with OpenFreeMap (streets) or OpenTopoMap (topographic) as the base map,
// following the app's light or dark theme.
import React, { RefObject, useEffect, useRef, useState } from 'react';
import {
  FullscreenControl,
  GeoJSONSource,
  GeolocateControl,
  LngLatBounds,
  Map as MapLibreMap,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
  type StyleSpecification,
} from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { FeatureCollection } from 'geojson';
import { SegmentedControl, cx } from '../ui';

// MapLibre looks for its worker next to its own file, which the bundler moves; point it at the bundled one
setWorkerUrl(workerUrl);

export type Basemap = 'streets' | 'topo';

const BASEMAP_OPTIONS: { value: Basemap; label: string }[] = [
  { value: 'streets', label: 'Map' },
  { value: 'topo', label: 'Topo' },
];

const FONTS_URL = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
export const MAP_FONT = ['Noto Sans Regular'];

function styleFor(basemap: Basemap, dark: boolean): string | StyleSpecification {
  if (basemap === 'streets') return `https://tiles.openfreemap.org/styles/${dark ? 'dark' : 'positron'}`;
  return {
    version: 8,
    glyphs: FONTS_URL,
    sources: {
      topo: {
        type: 'raster',
        tiles: ['a', 'b', 'c'].map(s => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`),
        tileSize: 256,
        maxzoom: 17,
        attribution:
          '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM · <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
      },
    },
    // The topographic map has no dark version; dim it instead
    layers: [
      {
        id: 'topo',
        type: 'raster',
        source: 'topo',
        paint: dark ? { 'raster-brightness-max': 0.58, 'raster-saturation': -0.6, 'raster-contrast': -0.12 } : {},
      },
    ],
  };
}

function usePrefersDark(): boolean {
  const query = '(prefers-color-scheme: dark)';
  const [dark, setDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setDark(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  return dark;
}

// Zoomed in this far on the athlete's position: the streets and summits around them, not just one block
const LOCATE_ZOOM = 14;
const LOCATE_NOTICE_MS = 6000;

// MapLibre's title for its location button once the browser has refused the location
const LOCATION_NOT_AVAILABLE = 'Location not available';

// What went wrong when asked for the athlete's position (GeolocationPositionError codes)
function locateProblem(code: number): string {
  if (code === 1) return 'Aegis may not use your location. Allow it for this site in your browser’s settings, then try again.';
  return 'Your location could not be found. Turn on location (GPS) and try again.';
}

// Creates the map once. `styleVersion` goes up every time a base style has loaded; switching the base map
// drops all custom sources and layers, so callers (re)add theirs in effects that depend on it.
// `cooperative`: one finger scrolls the page past the map and two move it, for small maps inside scrolling content
// `locate`: a button that shows the athlete's position on the map and zooms there; it follows them until
// they move the map. `locateNotice` says why when the position can't be had.
export function useMapLibre(
  container: RefObject<HTMLDivElement | null>,
  basemap: Basemap,
  { scale = true, cooperative = false, locate = false } = {}
) {
  const dark = usePrefersDark();
  const [map, setMap] = useState<MapLibreMap | null>(null);
  const [styleVersion, setStyleVersion] = useState(0);
  const [locateNotice, setLocateNotice] = useState<string | null>(null);
  const applied = useRef({ basemap, dark });

  useEffect(() => {
    const instance = new MapLibreMap({
      container: container.current!,
      style: styleFor(applied.current.basemap, applied.current.dark),
      center: [11.4, 47.3],
      zoom: 6,
      attributionControl: { compact: true },
      cooperativeGestures: cooperative,
    });
    // Phones zoom with two fingers; the buttons are for mouse and trackpad
    if (window.matchMedia('(pointer: fine)').matches) instance.addControl(new NavigationControl({ showCompass: false }), 'top-right');
    // Full screen takes the whole frame along, so the base-map switch and the cards on the map stay
    instance.addControl(new FullscreenControl({ container: container.current!.parentElement! }), 'top-right');
    if (scale) instance.addControl(new ScaleControl({ unit: 'metric' }), 'bottom-left');
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    const showNotice = (text: string) => {
      clearTimeout(noticeTimer);
      setLocateNotice(text);
      noticeTimer = setTimeout(() => setLocateNotice(null), LOCATE_NOTICE_MS);
    };
    if (locate) {
      const geolocate = new GeolocateControl({
        positionOptions: { enableHighAccuracy: true, timeout: 15000 },
        trackUserLocation: true,
        fitBoundsOptions: { maxZoom: LOCATE_ZOOM },
      });
      geolocate.on('error', error => showNotice(locateProblem(error.code)));
      geolocate.on('geolocate', () => {
        clearTimeout(noticeTimer);
        setLocateNotice(null);
      });
      instance.addControl(geolocate, 'top-right');
      // MapLibre disables the button when the browser refuses the location (said no before, or just now). A tap
      // on it then says why instead of doing nothing; the disabled button lets the tap through (see index.css).
      const button = instance.getContainer().querySelector<HTMLButtonElement>('button.maplibregl-ctrl-geolocate');
      button?.parentElement?.addEventListener('click', () => {
        if (button.disabled && button.title === LOCATION_NOT_AVAILABLE) showNotice(locateProblem(1));
      });
    }
    instance.on('style.load', () => setStyleVersion(v => v + 1));
    setMap(instance);
    return () => {
      clearTimeout(noticeTimer);
      instance.remove();
      setMap(null);
    };
  }, [container, scale, cooperative, locate]);

  useEffect(() => {
    if (!map || (applied.current.basemap === basemap && applied.current.dark === dark)) return;
    applied.current = { basemap, dark };
    map.setStyle(styleFor(basemap, dark), { diff: false });
  }, [map, basemap, dark]);

  return { map, styleVersion, dark, locateNotice };
}

export function setGeoJson(map: MapLibreMap, id: string, data: FeatureCollection) {
  const source = map.getSource(id) as GeoJSONSource | undefined;
  if (source) source.setData(data);
  else map.addSource(id, { type: 'geojson', data });
}

// The base map's first label layer: routes drawn below it leave town and street names readable
export function firstLabelLayer(map: MapLibreMap): string | undefined {
  return map.getStyle().layers.find(layer => layer.type === 'symbol')?.id;
}

// The area with most of the routes, so a few trips abroad don't zoom the map out to half the world
export function mainArea(routes: [number, number][][]): LngLatBounds | null {
  const starts = routes.filter(r => r.length > 0).map(r => r[0]);
  if (starts.length === 0) return null;
  const cell = ([lng, lat]: [number, number]) => [Math.round(lat * 2), Math.round(lng * 2)];
  const counts = new Map<string, number>();
  for (const start of starts) {
    const key = cell(start).join('_');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const [bestY, bestX] = [...counts].sort((a, b) => b[1] - a[1])[0][0].split('_').map(Number);
  const bounds = new LngLatBounds();
  for (const route of routes) {
    if (route.length === 0) continue;
    const [y, x] = cell(route[0]);
    if (Math.abs(y - bestY) <= 1 && Math.abs(x - bestX) <= 1) for (const point of route) bounds.extend(point);
  }
  return bounds.isEmpty() ? null : bounds;
}

// Triangle markers for summits, drawn at the screen's resolution: filled for climbed summits, outlined for the
// rest. `size` is in CSS pixels; add them with { pixelRatio: ICON_RATIO }.
export const ICON_RATIO = Math.min(Math.max(Math.ceil(window.devicePixelRatio || 1), 2), 3);

export function triangleIcon(size: number, fill: string, stroke: string, shadow: boolean) {
  const px = size * ICON_RATIO;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = px;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(ICON_RATIO, ICON_RATIO);
  const pad = 2.5;
  ctx.beginPath();
  ctx.moveTo(size / 2, pad);
  ctx.lineTo(size - pad, size - pad - 1.5);
  ctx.lineTo(pad, size - pad - 1.5);
  ctx.closePath();
  if (shadow) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
    ctx.shadowBlur = 2.5;
    ctx.shadowOffsetY = 1;
  }
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = stroke;
  ctx.stroke();
  return ctx.getImageData(0, 0, px, px);
}

// Translucent panel for cards and controls floating on the map
export const MAP_PANEL = 'bg-surface/85 backdrop-blur-md border border-line shadow-lg';

// Frame with the map canvas, the base-map switch and room for overlays. On phones it runs edge to edge.
// The map's own controls are themed in index.css (.map-frame).
export const MapFrame: React.FC<{
  containerRef: RefObject<HTMLDivElement | null>;
  basemap: Basemap;
  onBasemapChange: (basemap: Basemap) => void;
  className?: string;
  // Inside a card or dialog: rounded on phones too, instead of edge to edge
  inset?: boolean;
  // A short message on the map, e.g. why the athlete's position couldn't be shown
  notice?: string | null;
  children?: React.ReactNode;
}> = ({ containerRef, basemap, onBasemapChange, className, inset, notice, children }) => (
  <div
    className={cx(
      'map-frame relative overflow-hidden border-line bg-surface-2',
      inset ? 'border rounded-xl' : '-mx-4 sm:mx-0 border-y sm:border sm:rounded-xl',
      className
    )}
  >
    {/* Sized with height, not inset: MapLibre's stylesheet makes its container position: relative */}
    <div ref={containerRef} className="h-full w-full" />
    <div className="absolute top-2.5 right-2.5 z-10 rounded-lg shadow-lg">
      <SegmentedControl options={BASEMAP_OPTIONS} value={basemap} onChange={onBasemapChange} ariaLabel="Base map" />
    </div>
    {children}
    {notice && (
      <div
        role="status"
        className={cx('absolute z-20 bottom-20 left-1/2 -translate-x-1/2 w-[min(22rem,calc(100%-1.25rem))] rounded-lg px-3.5 py-2.5 text-[13px] text-ink', MAP_PANEL)}
      >
        {notice}
      </div>
    )}
  </div>
);
