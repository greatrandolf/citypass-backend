/**
 * Seed geometry for Street Sweepers v2: turns an OSM-derived route line into a "corridor" polygon
 * (a buffer of `halfWidthM` either side of the line) that staff can later redraw in the portal.
 * Pure; unit tested over all 16 District 2 paths.
 */
import { isSimplePolygon, pointInPolygon, polygonCentroid, projector, type Point } from "../../src/sweepers/geo.js";

type XY = [number, number];
const EARTH_RADIUS_M = 6_371_000;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

/** Tolerances tried in order until the corridor is simple and small enough (feature plan). */
export const SIMPLIFY_TOLERANCES_M = [8, 15, 25] as const;
export const MAX_CORRIDOR_VERTICES = 100;

function perpendicularDistance(p: XY, a: XY, b: XY): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function simplifyXY(points: readonly XY[], tolerance: number): XY[] {
  if (points.length <= 2) return [...points];
  let maxDist = -1;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDistance(points[i], points[0], points[points.length - 1]);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }
  if (maxDist <= tolerance) return [points[0], points[points.length - 1]];
  const left = simplifyXY(points.slice(0, index + 1), tolerance);
  const right = simplifyXY(points.slice(index), tolerance);
  return [...left.slice(0, -1), ...right];
}

/** Local metre projection and its inverse around the path's first point. */
function frame(origin: Point) {
  const project = projector(origin);
  const cosLat = Math.cos((origin.lat * Math.PI) / 180);
  const unproject = ([x, y]: XY): Point => ({
    lat: origin.lat + toDeg(y / EARTH_RADIUS_M),
    lng: origin.lng + toDeg(x / (EARTH_RADIUS_M * cosLat)),
  });
  return { project, unproject };
}

/** Douglas–Peucker simplification of a path (first and last points kept). */
export function simplifyPath(path: readonly Point[], toleranceM: number): Point[] {
  if (path.length <= 2) return [...path];
  const { project, unproject } = frame(path[0]);
  const xy = path.map((p) => project(p) as XY);
  return simplifyXY(xy, toleranceM).map((q, i, all) => (i === 0 ? path[0] : i === all.length - 1 ? path[path.length - 1] : unproject(q)));
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** One offset ring (no simplification): left side forward, right side back, square end caps. */
function offsetRing(path: readonly Point[], halfWidthM: number): Point[] {
  const { project, unproject } = frame(path[0]);
  const pts = path.map((p) => project(p) as XY).filter((p, i, all) => i === 0 || p[0] !== all[i - 1][0] || p[1] !== all[i - 1][1]);
  if (pts.length < 2) throw new Error("corridorPolygon needs a path with two distinct points");
  const dir = (a: XY, b: XY): XY => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  };
  const normal = ([dx, dy]: XY): XY => [-dy, dx];
  const left: XY[] = [];
  const right: XY[] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    if (i === 0 || i === n - 1) {
      const d = i === 0 ? dir(pts[0], pts[1]) : dir(pts[n - 2], pts[n - 1]);
      const nm = normal(d);
      const cap = i === 0 ? -halfWidthM : halfWidthM;
      left.push([p[0] + nm[0] * halfWidthM + d[0] * cap, p[1] + nm[1] * halfWidthM + d[1] * cap]);
      right.push([p[0] - nm[0] * halfWidthM + d[0] * cap, p[1] - nm[1] * halfWidthM + d[1] * cap]);
      continue;
    }
    const n1 = normal(dir(pts[i - 1], p));
    const n2 = normal(dir(p, pts[i + 1]));
    let mx = n1[0] + n2[0];
    let my = n1[1] + n2[1];
    const mLen = Math.hypot(mx, my);
    if (mLen < 1e-9) {
      // A full reversal: fall back to the incoming normal.
      mx = n1[0];
      my = n1[1];
    } else {
      mx /= mLen;
      my /= mLen;
    }
    const cos = mx * n1[0] + my * n1[1];
    // Mitred join, the miter clamped to 2 × half-width.
    const miter = Math.min(halfWidthM / Math.max(cos, 1e-9), 2 * halfWidthM);
    left.push([p[0] + mx * miter, p[1] + my * miter]);
    right.push([p[0] - mx * miter, p[1] - my * miter]);
  }
  return [...left, ...right.reverse()].map(unproject).map((q) => ({ lat: round6(q.lat), lng: round6(q.lng) }));
}

/**
 * A simple polygon of at most 100 vertices around `path` (`halfWidthM` each side, mitred joins,
 * square end caps). The path is simplified with 8, then 15, then 25 m until both hold; throws if
 * none works.
 */
export function corridorPolygon(path: readonly Point[], halfWidthM = 20): Point[] {
  for (const tolerance of SIMPLIFY_TOLERANCES_M) {
    const ring = offsetRing(simplifyPath(path, tolerance), halfWidthM);
    if (ring.length <= MAX_CORRIDOR_VERTICES && isSimplePolygon(ring)) return ring;
  }
  throw new Error("No simple corridor polygon of at most 100 vertices for this path");
}

/**
 * A point strictly inside `polygon`: the centroid when it is inside, otherwise the first inside
 * cell centre of a deterministic 20 × 20 grid over the bounding box.
 */
export function interiorPoint(polygon: readonly Point[]): Point {
  const c = polygonCentroid(polygon);
  if (pointInPolygon(c, polygon)) return c;
  const lats = polygon.map((p) => p.lat);
  const lngs = polygon.map((p) => p.lng);
  const south = Math.min(...lats);
  const north = Math.max(...lats);
  const west = Math.min(...lngs);
  const east = Math.max(...lngs);
  for (let i = 0; i < 20; i++) {
    for (let j = 0; j < 20; j++) {
      const p = { lat: south + ((i + 0.5) * (north - south)) / 20, lng: west + ((j + 0.5) * (east - west)) / 20 };
      if (pointInPolygon(p, polygon)) return p;
    }
  }
  throw new Error("No interior point found");
}

/** A point `metres` north of the polygon's bounding box (outside it), at the box's middle longitude. */
export function pointNorthOf(polygon: readonly Point[], metres: number): Point {
  const north = Math.max(...polygon.map((p) => p.lat));
  const lngs = polygon.map((p) => p.lng);
  return { lat: north + toDeg(metres / EARTH_RADIUS_M), lng: (Math.min(...lngs) + Math.max(...lngs)) / 2 };
}
