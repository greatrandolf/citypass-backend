/**
 * Pure polygon geometry for Street Sweepers districts and routes (degrees in, metres out).
 * Mirrors `citypass-portal/src/utils/geo.ts` (kept as a copy: no cross-folder imports). Polygons are
 * open rings of `{ lat, lng }` (the first vertex is not repeated; Firestore has no nested arrays).
 */

export type Point = { lat: number; lng: number };
export type Bounds = { south: number; west: number; north: number; east: number };

/** Every vertex of a district or route must be inside this box (feature plan D10). */
export const CEBU_BOUNDS: Bounds = { south: 10.2, north: 10.55, west: 123.7, east: 124.05 };

const EARTH_RADIUS_M = 6_371_000;
const toRad = (deg: number) => (deg * Math.PI) / 180;

export function inBounds(p: Point, b: Bounds = CEBU_BOUNDS): boolean {
  return p.lat >= b.south && p.lat <= b.north && p.lng >= b.west && p.lng <= b.east;
}

/**
 * Even-odd ray casting. A point exactly on an edge may count as either inside or outside (plan D9:
 * "strictly inside" is what is guaranteed).
 */
export function pointInPolygon(p: Point, polygon: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    const crosses = a.lat > p.lat !== b.lat > p.lat && p.lng < ((b.lng - a.lng) * (p.lat - a.lat)) / (b.lat - a.lat) + a.lng;
    if (crosses) inside = !inside;
  }
  return inside;
}

/** Local equirectangular projection (metres) around `origin`; accurate at city scale. */
export function projector(origin: Point): (p: Point) => [x: number, y: number] {
  const cosLat = Math.cos(toRad(origin.lat));
  return (p) => [toRad(p.lng - origin.lng) * cosLat * EARTH_RADIUS_M, toRad(p.lat - origin.lat) * EARTH_RADIUS_M];
}

/** Area in square metres (shoelace over the local projection). 0 for fewer than 3 points. */
export function polygonAreaM2(polygon: readonly Point[]): number {
  if (polygon.length < 3) return 0;
  const project = projector(polygon[0]);
  const pts = polygon.map(project);
  let twice = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    twice += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
  }
  return Math.abs(twice) / 2;
}

type XY = readonly [number, number];

function orientation(a: XY, b: XY, c: XY): number {
  const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const eps = 1e-18;
  return v > eps ? 1 : v < -eps ? -1 : 0;
}

function onSegment(a: XY, b: XY, p: XY): boolean {
  return (
    Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1])
  );
}

/** Whether segments ab and cd share any point (touching and collinear overlap included). */
export function segmentsIntersect(a: XY, b: XY, c: XY, d: XY): boolean {
  const o1 = orientation(a, b, c);
  const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a);
  const o4 = orientation(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(a, b, c)) return true;
  if (o2 === 0 && onSegment(a, b, d)) return true;
  if (o3 === 0 && onSegment(c, d, a)) return true;
  if (o4 === 0 && onSegment(c, d, b)) return true;
  return false;
}

/**
 * True when the closed ring has at least 3 distinct vertices and no edge touches or crosses a
 * non-adjacent edge; adjacent edges may only share their common vertex (no back-tracking spike).
 * O(n²), fine for n ≤ 200.
 */
export function isSimplePolygon(polygon: readonly Point[]): boolean {
  const n = polygon.length;
  if (n < 3) return false;
  const pts: XY[] = polygon.map((p) => [p.lng, p.lat]);
  const seen = new Set<string>();
  for (const [x, y] of pts) {
    const key = `${x},${y}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      const c = pts[j];
      const d = pts[(j + 1) % n];
      const adjacent = j === i + 1 || (i === 0 && j === n - 1);
      if (adjacent) {
        // Shared vertex: b === c (j = i + 1) or a === d (wrap-around). Reject a fold back along the edge.
        const [shared, p, q] = j === i + 1 ? [b, a, d] : [a, b, c];
        if (orientation(p, shared, q) === 0 && (onSegment(p, shared, q) || onSegment(shared, q, p))) return false;
        continue;
      }
      if (segmentsIntersect(a, b, c, d)) return false;
    }
  }
  return true;
}

/** Area-weighted centroid (falls back to the vertex mean for a degenerate ring). */
export function polygonCentroid(polygon: readonly Point[]): Point {
  const n = polygon.length;
  if (n === 0) throw new Error("polygonCentroid needs at least one point");
  // Relative to the first vertex, so the cross products keep their precision.
  const o = polygon[0];
  const rel = polygon.map((q) => ({ x: q.lng - o.lng, y: q.lat - o.lat }));
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const cross = rel[j].x * rel[i].y - rel[i].x * rel[j].y;
    a += cross;
    cx += (rel[j].x + rel[i].x) * cross;
    cy += (rel[j].y + rel[i].y) * cross;
  }
  if (Math.abs(a) < 1e-18) {
    return { lat: polygon.reduce((s, q) => s + q.lat, 0) / n, lng: polygon.reduce((s, q) => s + q.lng, 0) / n };
  }
  return { lat: o.lat + cy / (3 * a), lng: o.lng + cx / (3 * a) };
}

export type PolygonKind = "route" | "district";

export const POLYGON_LIMITS: Record<PolygonKind, { maxPoints: number; minAreaM2: number; maxAreaM2: number }> = {
  route: { maxPoints: 100, minAreaM2: 100, maxAreaM2: 5_000_000 },
  district: { maxPoints: 200, minAreaM2: 10_000, maxAreaM2: 50_000_000 },
};

/** Validation messages for drawn shapes. Identical to the portal's `validatePolygonDraft` (AC-12). */
export const POLYGON_MESSAGES = {
  tooFew: "Add at least 3 points.",
  tooManyRoute: "A route can have at most 100 points.",
  tooManyDistrict: "A district can have at most 200 points.",
  notFinite: "Every point needs a valid latitude and longitude.",
  outOfBounds: "Every point must be inside Cebu City.",
  selfIntersect: "The shape must not cross itself.",
  tooSmallRoute: "The route area must be at least 100 m².",
  tooLargeRoute: "The route area must be at most 5 km².",
  tooSmallDistrict: "The district area must be at least 0.01 km².",
  tooLargeDistrict: "The district area must be at most 50 km².",
} as const;

/** The first problem with a shape, or null when it is valid (feature plan D10). */
export function polygonError(points: readonly Point[], kind: PolygonKind): string | null {
  const m = POLYGON_MESSAGES;
  const limits = POLYGON_LIMITS[kind];
  if (points.length < 3) return m.tooFew;
  if (points.length > limits.maxPoints) return kind === "route" ? m.tooManyRoute : m.tooManyDistrict;
  if (!points.every((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng))) return m.notFinite;
  if (!points.every((p) => inBounds(p))) return m.outOfBounds;
  if (!isSimplePolygon(points)) return m.selfIntersect;
  const area = polygonAreaM2(points);
  if (area < limits.minAreaM2) return kind === "route" ? m.tooSmallRoute : m.tooSmallDistrict;
  if (area > limits.maxAreaM2) return kind === "route" ? m.tooLargeRoute : m.tooLargeDistrict;
  return null;
}
