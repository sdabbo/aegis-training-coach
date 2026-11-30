// The named tour an activity most likely followed, from OpenStreetMap's hiking routes (route relations such as
// "Mittenwalder Höhenweg"). A route counts when the activity stays on it nearly all the way and covers most of
// it, so a long-distance trail that a day hike only touches doesn't name the hike.
import { LatLng, boundsOf, distanceToRoute, metersToLatDegrees, metersToLngDegrees } from './geo.js';
import { runOverpass } from './peaks.js';

// Strava's simplified routes cut corners; OSM's ways follow the path
const ON_ROUTE_M = 70;
// Share of the activity on the tour, and of the tour the activity covered
const MIN_ON_TOUR = 0.8;
const MIN_TOUR_DONE = 0.7;

export interface TourCandidate {
  name: string;
  ways: LatLng[][];
}

const METERS_PER_DEGREE = 111_320;

function lengthM(points: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const [lat1, lng1] = points[i - 1];
    const [lat2, lng2] = points[i];
    const cos = Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
    total += Math.hypot((lat2 - lat1) * METERS_PER_DEGREE, (lng2 - lng1) * METERS_PER_DEGREE * cos);
  }
  return total;
}

// Points every ~step metres along a line, so long straight segments count by their length
function sample(points: LatLng[], step = 50): LatLng[] {
  const out: LatLng[] = points.length ? [points[0]] : [];
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]];
    const n = Math.max(1, Math.round(lengthM([a, b]) / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

const share = (points: LatLng[], near: (p: LatLng) => boolean) => (points.length ? points.filter(near).length / points.length : 0);

// The candidate the route follows best, if one fits well enough
export function bestTour(route: LatLng[], candidates: TourCandidate[]): string | null {
  const routePoints = sample(route);
  const routeLength = lengthM(route);
  let best: { name: string; score: number } | null = null;
  const area = boundsOf(route);
  const padLat = metersToLatDegrees(1000);
  const padLng = metersToLngDegrees(1000, area.north);
  // A tour mostly done has its middle within the activity's area: a quick way past the many routes nearby
  const centreInArea = (b: ReturnType<typeof boundsOf>) => {
    const lat = (b.south + b.north) / 2;
    const lng = (b.west + b.east) / 2;
    return lat >= area.south - padLat && lat <= area.north + padLat && lng >= area.west - padLng && lng <= area.east + padLng;
  };
  for (const tour of candidates) {
    const tourPoints = tour.ways.flat();
    if (tourPoints.length === 0 || !centreInArea(boundsOf(tourPoints))) continue;
    const tourLength = tour.ways.reduce((sum, way) => sum + lengthM(way), 0);
    // Much longer than the activity: a long-distance trail, not the day's tour
    if (tourLength === 0 || tourLength > routeLength * 2.5) continue;
    const onTour = share(routePoints, p => tour.ways.some(way => way.length > 0 && distanceToRoute(p, way) <= ON_ROUTE_M));
    if (onTour < MIN_ON_TOUR) continue;
    const done = share(tour.ways.flatMap(way => sample(way, 100)), p => distanceToRoute(p, route) <= ON_ROUTE_M);
    if (done < MIN_TOUR_DONE) continue;
    const score = onTour + done;
    if (!best || score > best.score) best = { name: tour.name, score };
  }
  return best?.name ?? null;
}

// Named hiking routes around the activity, from OpenStreetMap
async function toursAround(route: LatLng[]): Promise<TourCandidate[]> {
  const b = boundsOf(route);
  const dLat = metersToLatDegrees(200);
  const dLng = metersToLngDegrees(200, b.north);
  const box = `${b.south - dLat},${b.west - dLng},${b.north + dLat},${b.east + dLng}`;
  const json = await runOverpass(`[out:json][timeout:25];rel["route"~"^(hiking|foot|walking)$"]["name"](${box});out tags geom;`, 30_000);
  return (json.elements ?? [])
    .filter((el: any) => el.type === 'relation' && typeof el.tags?.name === 'string')
    .map((el: any) => ({
      name: el.tags.name as string,
      ways: (el.members ?? [])
        .filter((m: any) => m.type === 'way' && Array.isArray(m.geometry))
        .map((m: any) => m.geometry.map((g: any) => [g.lat, g.lon] as LatLng)),
    }));
}

export async function findTour(route: LatLng[]): Promise<string | null> {
  if (route.length < 2) return null;
  return bestTour(route, await toursAround(route));
}
