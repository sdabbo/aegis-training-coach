// Routes and distances. Strava sends routes as encoded polylines (Google's format, 5 decimals).
export type LatLng = [lat: number, lng: number];

export function decodePolyline(encoded: string): LatLng[] {
  const points: LatLng[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    const next = () => {
      let result = 0;
      let shift = 0;
      let byte: number;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20 && index < encoded.length);
      return result & 1 ? ~(result >> 1) : result >> 1;
    };
    lat += next();
    lng += next();
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

export interface Bounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

export function boundsOf(points: LatLng[]): Bounds {
  const bounds = { south: 90, west: 180, north: -90, east: -180 };
  for (const [lat, lng] of points) {
    bounds.south = Math.min(bounds.south, lat);
    bounds.north = Math.max(bounds.north, lat);
    bounds.west = Math.min(bounds.west, lng);
    bounds.east = Math.max(bounds.east, lng);
  }
  return bounds;
}

const METERS_PER_DEGREE = 111_320;

// Shortest distance in meters from a point to a route. Flat-earth math around the point is exact
// enough for the few hundred meters that matter here.
export function distanceToRoute(point: LatLng, route: LatLng[]): number {
  const cosLat = Math.cos((point[0] * Math.PI) / 180);
  const toXY = ([lat, lng]: LatLng) => [(lng - point[1]) * cosLat * METERS_PER_DEGREE, (lat - point[0]) * METERS_PER_DEGREE];
  let best = Infinity;
  let [ax, ay] = toXY(route[0]);
  if (route.length === 1) return Math.hypot(ax, ay);
  for (let i = 1; i < route.length; i++) {
    const [bx, by] = toXY(route[i]);
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    // Closest point of segment a-b to the origin (the point itself)
    const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    ax = bx;
    ay = by;
  }
  return best;
}

export const metersToLatDegrees = (meters: number) => meters / METERS_PER_DEGREE;
export const metersToLngDegrees = (meters: number, lat: number) => meters / (METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180));
