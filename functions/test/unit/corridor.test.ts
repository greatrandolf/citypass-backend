/** Street Sweepers v2 AC-32: seed corridors over all 16 District 2 paths, and the seed content. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isSimplePolygon, pointInPolygon, polygonError, type Point } from "../../src/sweepers/geo.js";
import { corridorPolygon, interiorPoint, pointNorthOf, simplifyPath } from "../../scripts/lib/corridor.js";
import { buildSweeperSeed, loadSeedData, SEED_DATA_FILE } from "../../scripts/lib/sweeper-seed.js";
import { manilaToday } from "../../src/sweepers/schedule.js";

const data = loadSeedData();
const toPoint = ([lat, lng]: [number, number]): Point => ({ lat, lng });

/** The point halfway along a path by (planar) length. */
function midpoint(path: Point[]): Point {
  const len = (a: Point, b: Point) => Math.hypot(a.lat - b.lat, (a.lng - b.lng) * Math.cos((a.lat * Math.PI) / 180));
  const segs = path.slice(1).map((p, i) => len(path[i], p));
  let half = segs.reduce((s, x) => s + x, 0) / 2;
  for (let i = 0; i < segs.length; i++) {
    if (half <= segs[i]) {
      const t = segs[i] === 0 ? 0 : half / segs[i];
      return { lat: path[i].lat + (path[i + 1].lat - path[i].lat) * t, lng: path[i].lng + (path[i + 1].lng - path[i].lng) * t };
    }
    half -= segs[i];
  }
  return path[path.length - 1];
}

describe("corridorPolygon over the 16 seed paths", () => {
  it("has 16 routes numbered 1–16", () => {
    expect(data.routes.map((r) => r.number)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
  });

  it.each(data.routes.map((r) => [r.number, r] as const))("route %i: simple, ≤ 100 vertices, covers its path", (_n, route) => {
    const path = route.path.map(toPoint);
    const polygon = corridorPolygon(path);
    expect(polygon.length).toBeLessThanOrEqual(100);
    expect(isSimplePolygon(polygon)).toBe(true);
    expect(polygonError(polygon, "route")).toBeNull();
    const covered = path.filter((p) => pointInPolygon(p, polygon)).length / path.length;
    expect(covered).toBeGreaterThanOrEqual(0.95);
    expect(pointInPolygon(midpoint(path), polygon)).toBe(true);
    expect(pointInPolygon(interiorPoint(polygon), polygon)).toBe(true);
    expect(pointInPolygon(pointNorthOf(polygon, 500), polygon)).toBe(false);
  });

  it("simplifyPath keeps the end points", () => {
    const path = data.routes[5].path.map(toPoint);
    const simple = simplifyPath(path, 25);
    expect(simple[0]).toEqual(path[0]);
    expect(simple[simple.length - 1]).toEqual(path[path.length - 1]);
    expect(simple.length).toBeLessThanOrEqual(path.length);
  });
});

describe("seed content", () => {
  const now = new Date("2026-12-07T01:00:00Z");
  const docs = buildSweeperSeed(data, now);
  const year = Number(manilaToday(now).slice(0, 4));

  it("uses fictional cleaner names only, 0016 inactive", () => {
    const cleaners = docs.filter((d) => d.collection === "sweeperCleaners");
    expect(cleaners).toHaveLength(16);
    for (const c of cleaners) expect(c.data.fullName).toMatch(/^SAMPLE, [A-Z]+$/);
    expect(cleaners.find((c) => c.id === `CEB-SWP-${year}-0016`)?.data.status).toBe("inactive");
    expect(cleaners.filter((c) => c.data.status === "active")).toHaveLength(15);
  });

  it("writes only the documented doc IDs", () => {
    const ids = docs.map((d) => `${d.collection}/${d.id}`).sort();
    const expected = [
      "sweeperDistricts/district-2",
      `counters/sweeper-${year}`,
      ...Array.from({ length: 16 }, (_, i) => `sweeperRoutes/d2-r${String(i + 1).padStart(2, "0")}`),
      ...Array.from({ length: 16 }, (_, i) => `sweeperCleaners/CEB-SWP-${year}-${String(i + 1).padStart(4, "0")}`),
      ...Array.from({ length: 14 }, (_, i) => `sweeperAssignments/seed-d2-r${String(i + 1).padStart(2, "0")}`),
    ].sort();
    expect(ids).toEqual(expected);
    expect(docs.find((d) => d.collection === "counters")?.data).toEqual({ last: 16 });
  });

  it("assignment schedules: route 1 all day, 2–12 Mon–Fri 4–8, 13–14 weekends 13–16, 15–16 none; all start today", () => {
    const byRoute = new Map(docs.filter((d) => d.collection === "sweeperAssignments").map((d) => [d.data.routeId, d.data]));
    expect(byRoute.get("d2-r01")).toMatchObject({ daysOfWeek: [1, 2, 3, 4, 5, 6, 7], startMinute: 0, endMinute: 1440 });
    expect(byRoute.get("d2-r07")).toMatchObject({ daysOfWeek: [1, 2, 3, 4, 5], startMinute: 240, endMinute: 480 });
    expect(byRoute.get("d2-r14")).toMatchObject({ daysOfWeek: [6, 7], startMinute: 780, endMinute: 960 });
    expect(byRoute.has("d2-r15")).toBe(false);
    expect(byRoute.has("d2-r16")).toBe(false);
    for (const a of byRoute.values()) expect(a.startDate).toBe("2026-12-07");
  });

  it("the route data file has no name fields other than landmark names", () => {
    const raw = JSON.parse(readFileSync(SEED_DATA_FILE, "utf8")) as Record<string, unknown>;
    const names: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
      else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
          if (k.toLowerCase().includes("name")) names.push(path);
          walk(v, `${path}.${k}`);
        }
      }
    };
    walk(raw, "$");
    expect(names.every((p) => /^\$\.landmarks\[\d+\]$/.test(p))).toBe(true);
    expect(names).toHaveLength(5);
  });
});
