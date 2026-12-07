/**
 * Street Sweepers v2 AC-19 (conflicts), AC-22 (Manila time) and AC-27 (decideCheckIn). Fixed
 * instants only; results never depend on the process time zone (TZ is forced to New York below).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Point } from "../../src/sweepers/geo.js";
import {
  addDays,
  assignmentsConflict,
  currentOccurrence,
  decideCheckIn,
  epochDay,
  manilaParts,
  manilaToday,
  MANILA_OFFSET_MINUTES,
  occurrenceOn,
  weekdayOf,
  type ScheduleAssignment,
} from "../../src/sweepers/schedule.js";

const originalTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/New_York";
});
afterAll(() => {
  process.env.TZ = originalTz;
});

const at = (iso: string) => new Date(iso);
const a = (patch: Partial<ScheduleAssignment> = {}): ScheduleAssignment => ({
  id: "a1",
  status: "active",
  daysOfWeek: [1, 2, 3, 4, 5],
  startMinute: 240,
  endMinute: 480,
  startDate: "2026-12-07",
  endDate: null,
  ...patch,
});

describe("Manila calendar", () => {
  it("uses a fixed +08:00 offset and ISO weekdays", () => {
    expect(MANILA_OFFSET_MINUTES).toBe(480);
    expect(manilaParts(at("2026-12-06T15:59:00Z"))).toEqual({ date: "2026-12-06", weekday: 7, minute: 1439 });
    expect(manilaParts(at("2026-12-06T16:00:00Z"))).toEqual({ date: "2026-12-07", weekday: 1, minute: 0 });
    expect(manilaToday(at("2026-12-31T16:30:00Z"))).toBe("2027-01-01");
    expect(weekdayOf("2026-12-07")).toBe(1);
    expect(weekdayOf("2026-12-13")).toBe(7);
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(epochDay("2026-02-30")).toBeNull();
    expect(epochDay("2026-2-3")).toBeNull();
  });
});

describe("currentOccurrence (AC-22)", () => {
  it("Mon 04:00 Manila is the 2026-12-07 occurrence, 20:00Z to 00:00Z", () => {
    const occ = currentOccurrence(a(), at("2026-12-06T20:00:00Z"));
    expect(occ?.date).toBe("2026-12-07");
    expect(occ?.start.toISOString()).toBe("2026-12-06T20:00:00.000Z");
    expect(occ?.end.toISOString()).toBe("2026-12-07T00:00:00.000Z");
  });

  it("is end-exclusive at 08:00 Manila", () => {
    expect(currentOccurrence(a(), at("2026-12-07T00:00:00Z"))).toBeNull();
  });

  it("03:45 Manila is null for status but valid with the 15-minute early window", () => {
    expect(currentOccurrence(a(), at("2026-12-06T19:45:00Z"))).toBeNull();
    expect(currentOccurrence(a(), at("2026-12-06T19:45:00Z"), 15)?.date).toBe("2026-12-07");
    expect(currentOccurrence(a(), at("2026-12-06T19:44:59Z"), 15)).toBeNull();
  });

  it("is null on Saturday 04:00 and Sunday 23:59 Manila", () => {
    expect(currentOccurrence(a(), at("2026-12-11T20:00:00Z"))).toBeNull();
    expect(currentOccurrence(a(), at("2026-12-06T15:59:00Z"))).toBeNull();
  });

  it("an all-day 0–1440 assignment is current at Mon 23:59:59 Manila", () => {
    const allDay = a({ daysOfWeek: [1, 2, 3, 4, 5, 6, 7], startMinute: 0, endMinute: 1440 });
    expect(currentOccurrence(allDay, at("2026-12-07T15:59:59Z"))?.date).toBe("2026-12-07");
    // The early window of the next day does not steal the in-progress occurrence.
    expect(currentOccurrence(allDay, at("2026-12-07T15:50:00Z"), 15)?.date).toBe("2026-12-07");
  });

  it("respects the date range and the status", () => {
    expect(occurrenceOn(a({ endDate: "2026-12-08" }), "2026-12-09")).toBeNull();
    expect(occurrenceOn(a(), "2026-12-04")).toBeNull();
    expect(occurrenceOn(a({ status: "ended" }), "2026-12-07")).toBeNull();
  });
});

describe("assignmentsConflict (AC-19)", () => {
  it("Mon–Fri 4–8 vs Wed 7–9 conflict", () => {
    expect(assignmentsConflict(a(), a({ id: "b", daysOfWeek: [3], startMinute: 420, endMinute: 540 }))).toBe(true);
  });

  it("other weekdays, touching times, disjoint dates and ended assignments do not", () => {
    expect(assignmentsConflict(a(), a({ id: "b", daysOfWeek: [6] }))).toBe(false);
    expect(assignmentsConflict(a(), a({ id: "b", startMinute: 480, endMinute: 720 }))).toBe(false);
    expect(assignmentsConflict(a({ endDate: "2026-12-10" }), a({ id: "b", startDate: "2026-12-11" }))).toBe(false);
    expect(assignmentsConflict(a({ status: "ended" }), a({ id: "b" }))).toBe(false);
    expect(assignmentsConflict(a({ endDate: "2026-12-11" }), a({ id: "b", startDate: "2026-12-11" }))).toBe(true);
  });
});

describe("decideCheckIn (AC-27)", () => {
  const p = (lat: number, lng: number): Point => ({ lat, lng });
  const L_SHAPE = [p(10.3, 123.89), p(10.3, 123.892), p(10.301, 123.892), p(10.301, 123.891), p(10.302, 123.891), p(10.302, 123.89)];
  const inside = p(10.3005, 123.8915);
  const notch = p(10.3015, 123.8915);
  const monday4 = at("2026-12-06T20:30:00Z");

  it("checks the polygon first (concave notch is outside), then the shift", () => {
    expect(decideCheckIn(L_SHAPE, [a()], notch, monday4, 15)).toEqual({ ok: false, reason: "outside-route" });
    expect(decideCheckIn(L_SHAPE, [], notch, monday4, 15)).toEqual({ ok: false, reason: "outside-route" });
    expect(decideCheckIn(L_SHAPE, [], inside, monday4, 15)).toEqual({ ok: false, reason: "no-active-shift" });
    expect(decideCheckIn(L_SHAPE, [a({ daysOfWeek: [6] })], inside, monday4, 15)).toEqual({ ok: false, reason: "no-active-shift" });
    const ok = decideCheckIn(L_SHAPE, [a()], inside, monday4, 15);
    expect(ok.ok && ok.occurrence.date).toBe("2026-12-07");
  });

  it("prefers an in-progress occurrence over another assignment's early window", () => {
    const morning = a({ id: "m", startMinute: 240, endMinute: 480 });
    const next = a({ id: "n", startMinute: 480, endMinute: 600 });
    const d = decideCheckIn(L_SHAPE, [next, morning], inside, at("2026-12-06T23:50:00Z"), 15);
    expect(d.ok && d.assignment.id).toBe("m");
    const later = decideCheckIn(L_SHAPE, [next, morning], inside, at("2026-12-07T00:00:00Z"), 15);
    expect(later.ok && later.assignment.id).toBe("n");
  });
});
