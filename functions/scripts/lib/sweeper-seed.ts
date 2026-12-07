/**
 * The Street Sweepers emulator seed as plain data (pure, unit tested): District 2, its 16 route
 * corridors, 16 fictional cleaners and their sample assignments. `seed-sweepers-emulator.ts` writes
 * it. Only fictional names (`SAMPLE, <NATO word>`) and public OSM geometry; no personal data.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Point } from "../../src/sweepers/geo";
import { manilaToday } from "../../src/sweepers/schedule";
import { corridorPolygon } from "./corridor";

export const SEED_DATA_FILE = resolve(__dirname, "../data/district-2-routes.json");

export type SeedRouteData = { number: number; label: string; street: string; path: [number, number][] };
export type SeedData = {
  outline: [number, number][];
  landmarks: { name: string; lat: number; lng: number }[];
  routes: SeedRouteData[];
};

export function loadSeedData(file = SEED_DATA_FILE): SeedData {
  return JSON.parse(readFileSync(file, "utf8")) as SeedData;
}

export const NATO = [
  "ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL",
  "INDIA", "JULIETT", "KILO", "LIMA", "MIKE", "NOVEMBER", "OSCAR", "PAPA",
] as const;

export const SEED_DISTRICT_ID = "district-2";
export const SEED_UID = "seed-script";
export const routeId = (n: number) => `d2-r${String(n).padStart(2, "0")}`;
export const cleanerId = (year: number, n: number) => `CEB-SWP-${year}-${String(n).padStart(4, "0")}`;
export const assignmentId = (n: number) => `seed-d2-r${String(n).padStart(2, "0")}`;

const toPoint = ([lat, lng]: [number, number]): Point => ({ lat, lng });

/** A seed doc: `collection/id` and its data, with timestamps as `Date` (the writer converts them). */
export type SeedDoc = { collection: string; id: string; data: Record<string, unknown> };

/** Schedule of a seed route (feature plan "Scripts"), or null when it stays unassigned. */
export function seedSchedule(route: number): { daysOfWeek: number[]; startMinute: number; endMinute: number } | null {
  if (route === 1) return { daysOfWeek: [1, 2, 3, 4, 5, 6, 7], startMinute: 0, endMinute: 1440 };
  if (route >= 2 && route <= 12) return { daysOfWeek: [1, 2, 3, 4, 5], startMinute: 240, endMinute: 480 };
  if (route === 13 || route === 14) return { daysOfWeek: [6, 7], startMinute: 780, endMinute: 960 };
  return null;
}

/** Every doc the seed writes. Assignments get fixed IDs so `--force` overwrites only seed docs. */
export function buildSweeperSeed(data: SeedData, now: Date): SeedDoc[] {
  const today = manilaToday(now);
  const year = Number(today.slice(0, 4));
  const audit = { createdAt: now, createdBy: SEED_UID, updatedAt: now, updatedBy: SEED_UID };
  const docs: SeedDoc[] = [];
  docs.push({
    collection: "sweeperDistricts",
    id: SEED_DISTRICT_ID,
    data: {
      id: SEED_DISTRICT_ID,
      name: "District 2",
      nameKey: "district 2",
      outline: data.outline.map(toPoint),
      landmarks: data.landmarks.map((l) => ({ name: l.name, lat: l.lat, lng: l.lng })),
      ...audit,
    },
  });
  for (const r of data.routes) {
    docs.push({
      collection: "sweeperRoutes",
      id: routeId(r.number),
      data: {
        id: routeId(r.number),
        districtId: SEED_DISTRICT_ID,
        number: r.number,
        label: r.label,
        street: r.street,
        polygon: corridorPolygon(r.path.map(toPoint)),
        lastCheckIn: null,
        ...audit,
      },
    });
  }
  NATO.forEach((word, i) => {
    const n = i + 1;
    const inactive = n === 16;
    docs.push({
      collection: "sweeperCleaners",
      id: cleanerId(year, n),
      data: {
        id: cleanerId(year, n),
        fullName: `SAMPLE, ${word}`,
        fullNameKey: `sample, ${word.toLowerCase()}`,
        status: inactive ? "inactive" : "active",
        ...audit,
        deactivatedAt: inactive ? now : null,
        deactivatedBy: inactive ? SEED_UID : null,
      },
    });
  });
  docs.push({ collection: "counters", id: `sweeper-${year}`, data: { last: NATO.length } });
  for (const r of data.routes) {
    const schedule = seedSchedule(r.number);
    if (!schedule) continue;
    docs.push({
      collection: "sweeperAssignments",
      id: assignmentId(r.number),
      data: {
        id: assignmentId(r.number),
        cleanerId: cleanerId(year, r.number),
        routeId: routeId(r.number),
        districtId: SEED_DISTRICT_ID,
        ...schedule,
        timezone: "Asia/Manila",
        startDate: today,
        endDate: null,
        status: "active",
        endedReason: null,
        createdAt: now,
        createdBy: SEED_UID,
        endedAt: null,
        endedBy: null,
      },
    });
  }
  return docs;
}
