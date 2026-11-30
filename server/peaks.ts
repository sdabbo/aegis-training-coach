// Peak bagging. Named summits come from OpenStreetMap (Overpass API) in tiles of 0.25 degrees that are
// cached for all users, so each area is fetched only once. A summit counts as climbed when one of the
// athlete's routes passes within SUMMIT_RADIUS_M of it.
import { ClimbedPeak, DatabaseSchema, Peak, StravaActivity } from './types.js';
import { Bounds, LatLng, boundsOf, decodePolyline, distanceToRoute, metersToLatDegrees, metersToLngDegrees } from './geo.js';
import { loadPeakTile, savePeakTile } from './db.js';
import { normalizeName } from './text.js';

// Sports that reach summits on foot or on touring skis; rides, lifts and water sports don't count
export const SUMMIT_SPORTS = ['Hike', 'Walk', 'Run', 'TrailRun', 'BackcountrySki', 'Snowshoe', 'RockClimbing'];
// Strava's simplified routes keep turnaround points such as summits, but cut corners elsewhere
export const SUMMIT_RADIUS_M = 80;

const TILE_DEG = 0.25;
const TILES_PER_QUERY = 20;
export const MAX_AREA_TILES = 40;

// Public Overpass servers, tried in order; the main one is often busy
const OVERPASS_URLS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

// ---------- Tiles ----------

export const tileKey = (lat: number, lng: number) => `${Math.floor(lat / TILE_DEG)}_${Math.floor(lng / TILE_DEG)}`;

export function isTileKey(key: string): boolean {
  const match = /^(-?\d+)_(-?\d+)$/.exec(key);
  if (!match) return false;
  const [y, x] = [Number(match[1]), Number(match[2])];
  return y >= -90 / TILE_DEG && y < 90 / TILE_DEG && x >= -180 / TILE_DEG && x < 180 / TILE_DEG;
}

function tileBounds(key: string): Bounds {
  const [y, x] = key.split('_').map(Number);
  return { south: y * TILE_DEG, west: x * TILE_DEG, north: (y + 1) * TILE_DEG, east: (x + 1) * TILE_DEG };
}

function tilesInBounds(b: Bounds): string[] {
  const keys: string[] = [];
  for (let y = Math.floor(b.south / TILE_DEG); y <= Math.floor(b.north / TILE_DEG); y++) {
    for (let x = Math.floor(b.west / TILE_DEG); x <= Math.floor(b.east / TILE_DEG); x++) keys.push(`${y}_${x}`);
  }
  return keys;
}

// ---------- OpenStreetMap ----------

function parseElevation(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = parseFloat(raw.replace(',', '.'));
  return Number.isFinite(value) ? Math.round(value) : undefined;
}

// One Overpass query, tried on each server in turn
async function postOverpass(query: string, timeoutMs: number): Promise<any> {
  const body = new URLSearchParams({ data: query });
  let lastError: unknown;
  for (const url of OVERPASS_URLS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        body,
        headers: { 'User-Agent': 'AegisTrainingCoach/1.0 (personal training app)' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err: any) {
      console.warn(`Overpass request to ${url} failed:`, err?.message);
      lastError = err;
    }
  }
  throw lastError;
}

// Overpass asks clients not to run requests in parallel
let overpassQueue: Promise<unknown> = Promise.resolve();

// Any Overpass query, in line with the app's other ones (e.g. hiking routes, see tours.ts)
export function runOverpass(query: string, timeoutMs = 45_000): Promise<any> {
  const request = overpassQueue.catch(() => {}).then(() => postOverpass(query, timeoutMs));
  overpassQueue = request;
  return request;
}

async function queryOverpass(keys: string[]): Promise<Map<string, Peak[]>> {
  const boxes = keys
    .map(key => {
      const b = tileBounds(key);
      return `node["natural"~"^(peak|volcano)$"]["name"](${b.south},${b.west},${b.north},${b.east});`;
    })
    .join('');
  const json = await postOverpass(`[out:json][timeout:40];(${boxes});out body;`, 45_000);
  const byTile = new Map(keys.map(key => [key, [] as Peak[]]));
  for (const el of json.elements ?? []) {
    if (el.type !== 'node' || typeof el.tags?.name !== 'string') continue;
    byTile.get(tileKey(el.lat, el.lon))?.push({ id: el.id, name: el.tags.name, ele: parseElevation(el.tags.ele), lat: el.lat, lon: el.lon });
  }
  return byTile;
}

const memory = new Map<string, Peak[]>();
const pending = new Map<string, Promise<Peak[]>>();

// How long a request waits for OpenStreetMap; tiles still loading after that keep loading in the background
export const TILE_WAIT_MS = 20_000;

// Summits per tile: from memory, then the store, then OpenStreetMap. Tiles that could not be loaded are
// listed in `failed`, tiles still loading after `waitMs` in `loading`.
export async function loadPeakTiles(
  keys: string[],
  waitMs = TILE_WAIT_MS
): Promise<{ tiles: Map<string, Peak[]>; failed: string[]; loading: string[] }> {
  const tiles = new Map<string, Peak[]>();
  const missing: string[] = [];
  await Promise.all(
    [...new Set(keys)].map(async key => {
      let peaks = memory.get(key) ?? null;
      if (!peaks && !pending.has(key)) {
        peaks = await loadPeakTile(key).catch(() => null);
        if (peaks) memory.set(key, peaks);
      }
      if (peaks) tiles.set(key, peaks);
      else missing.push(key);
    })
  );

  const toFetch = missing.filter(key => !pending.has(key));
  for (let i = 0; i < toFetch.length; i += TILES_PER_QUERY) {
    const batch = toFetch.slice(i, i + TILES_PER_QUERY);
    const request = overpassQueue.catch(() => {}).then(() => queryOverpass(batch));
    overpassQueue = request;
    for (const key of batch) {
      const tile = request
        .then(async byTile => {
          const peaks = byTile.get(key) ?? [];
          memory.set(key, peaks);
          await savePeakTile(key, peaks).catch(err => console.warn(`Saving peak tile ${key} failed:`, err?.message));
          return peaks;
        })
        .finally(() => pending.delete(key));
      pending.set(key, tile);
    }
  }

  const failed: string[] = [];
  const loading: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'loading'>(resolve => (timer = setTimeout(() => resolve('loading'), waitMs)));
  const results = await Promise.all(
    missing.map(key => {
      const tile = pending.get(key) ?? Promise.resolve(memory.get(key) ?? []);
      return Promise.race([tile.then(peaks => peaks, () => 'failed' as const), timeout]);
    })
  );
  clearTimeout(timer);
  results.forEach((result, i) => {
    if (result === 'failed') failed.push(missing[i]);
    else if (result === 'loading') loading.push(missing[i]);
    else tiles.set(missing[i], result);
  });
  return { tiles, failed, loading };
}

// ---------- Climbed summits ----------

interface Route {
  activity: StravaActivity;
  points: LatLng[];
  // Route bounds widened by the summit radius
  area: Bounds;
}

function summitRoutes(db: DatabaseSchema): Route[] {
  return db.activities
    .filter(a => a.summary_polyline && SUMMIT_SPORTS.includes(a.sport_type || a.type))
    .map(activity => {
      const points = decodePolyline(activity.summary_polyline!);
      const b = boundsOf(points);
      const dLat = metersToLatDegrees(SUMMIT_RADIUS_M);
      const dLng = metersToLngDegrees(SUMMIT_RADIUS_M, b.north);
      return { activity, points, area: { south: b.south - dLat, north: b.north + dLat, west: b.west - dLng, east: b.east + dLng } };
    })
    .filter(route => route.points.length > 0);
}

type ClimbedResult = { peaks: ClimbedPeak[]; failedAreas: number; loadingAreas: number };
const climbedCache = new WeakMap<DatabaseSchema, { signature: string; result: ClimbedResult }>();
// Latest result per athlete, complete or not, for the coach's context
const latestClimbed = new WeakMap<DatabaseSchema, ClimbedResult>();

export const latestClimbedPeaks = (db: DatabaseSchema): ClimbedResult | null => latestClimbed.get(db) ?? null;

export async function findClimbedPeaks(db: DatabaseSchema, waitMs = TILE_WAIT_MS): Promise<ClimbedResult> {
  const routes = summitRoutes(db);
  const signature = routes.map(r => r.activity.id).join(',');
  const cached = climbedCache.get(db);
  if (cached?.signature === signature) return cached.result;

  const { tiles, failed, loading } = await loadPeakTiles(routes.flatMap(r => tilesInBounds(r.area)), waitMs);

  const climbed = new Map<number, ClimbedPeak>();
  for (const { activity, points, area } of routes) {
    for (const key of tilesInBounds(area)) {
      for (const peak of tiles.get(key) ?? []) {
        if (peak.lat < area.south || peak.lat > area.north || peak.lon < area.west || peak.lon > area.east) continue;
        if (distanceToRoute([peak.lat, peak.lon], points) > SUMMIT_RADIUS_M) continue;
        const entry = climbed.get(peak.id) ?? { ...peak, climbs: [] };
        entry.climbs.push({
          activityId: activity.id,
          date: activity.start_date_local.slice(0, 10),
          name: activity.name,
          sport: activity.sport_type || activity.type,
        });
        climbed.set(peak.id, entry);
      }
    }
  }

  const peaks = [...climbed.values()];
  for (const peak of peaks) peak.climbs.sort((a, b) => b.date.localeCompare(a.date));
  // Most recently climbed first
  peaks.sort((a, b) => b.climbs[0].date.localeCompare(a.climbs[0].date) || (b.ele ?? 0) - (a.ele ?? 0));

  const result = { peaks, failedAreas: failed.length, loadingAreas: loading.length };
  latestClimbed.set(db, result);
  // Areas that failed or are still loading are checked again next time
  if (failed.length === 0 && loading.length === 0) climbedCache.set(db, { signature, result });
  return result;
}

// ---------- Lookups for the coach ----------

export function peakNameMatches(peakName: string, query: string): boolean {
  const name = normalizeName(peakName);
  const q = normalizeName(query);
  return q.length > 0 && (name === q || name.includes(q) || q.includes(name));
}

// Summits by name among the areas loaded so far (around the athlete's routes and map areas viewed);
// exact matches first, then the highest
export function findKnownPeaks(query: string): Peak[] {
  const q = normalizeName(query);
  const found = new Map<number, Peak>();
  for (const peaks of memory.values()) for (const peak of peaks) if (peakNameMatches(peak.name, query)) found.set(peak.id, peak);
  return [...found.values()].sort(
    (a, b) => Number(normalizeName(b.name) === q) - Number(normalizeName(a.name) === q) || (b.ele ?? 0) - (a.ele ?? 0)
  );
}

export interface NearbyPeak extends Peak {
  distanceKm: number;
  climbs: ClimbedPeak['climbs'];
}

// Summits within radiusKm of a point, with the athlete's climbs of each
export async function peaksNear(
  db: DatabaseSchema,
  center: { lat: number; lon: number },
  radiusKm: number,
  waitMs = TILE_WAIT_MS
): Promise<{ peaks: NearbyPeak[]; incomplete: boolean }> {
  const climbed = await findClimbedPeaks(db, waitMs);
  const climbsById = new Map(climbed.peaks.map(p => [p.id, p.climbs]));
  const meters = radiusKm * 1000;
  const dLat = metersToLatDegrees(meters);
  const dLng = metersToLngDegrees(meters, center.lat);
  const { tiles, failed, loading } = await loadPeakTiles(
    tilesInBounds({ south: center.lat - dLat, north: center.lat + dLat, west: center.lon - dLng, east: center.lon + dLng }),
    waitMs
  );
  const peaks: NearbyPeak[] = [];
  for (const tile of tiles.values()) {
    for (const peak of tile) {
      const distance = distanceToRoute([peak.lat, peak.lon], [[center.lat, center.lon]]);
      if (distance <= meters) peaks.push({ ...peak, distanceKm: Math.round(distance / 100) / 10, climbs: climbsById.get(peak.id) ?? [] });
    }
  }
  peaks.sort((a, b) => (b.ele ?? 0) - (a.ele ?? 0));
  return { peaks, incomplete: failed.length + loading.length + climbed.failedAreas + climbed.loadingAreas > 0 };
}
