/** Street Sweepers v2 AC-6, AC-12, AC-18, AC-29: callable input parsing. Synthetic values only. */
import { describe, expect, it } from "vitest";
import { POLYGON_MESSAGES } from "../../src/sweepers/geo.js";
import {
  parseAssignmentInput,
  parseCheckInInput,
  parseCleanerInput,
  parseDistrictInput,
  parseEndAssignmentInput,
  parseRouteInput,
  parseSetCleanerActiveInput,
  parseUpdateCleanerInput,
  SWEEPER_MESSAGES,
} from "../../src/sweepers/input.js";

type Failure = { code: string; details?: { fieldErrors?: Record<string, string> } };
function fail(fn: () => unknown): Failure {
  try {
    fn();
  } catch (error) {
    return error as Failure;
  }
  throw new Error("expected a failure");
}
const fieldErrors = (fn: () => unknown) => {
  const f = fail(fn);
  expect(f.code).toBe("invalid-argument");
  return f.details?.fieldErrors ?? {};
};

const SQUARE = [
  { lat: 10.3, lng: 123.89 },
  { lat: 10.3, lng: 123.891 },
  { lat: 10.301, lng: 123.891 },
  { lat: 10.301, lng: 123.89 },
];
const BIG_SQUARE = SQUARE.map((q) => ({ lat: 10.3 + (q.lat - 10.3) * 10, lng: 123.89 + (q.lng - 123.89) * 10 }));

describe("parseCleanerInput (AC-6)", () => {
  it("collapses whitespace and builds the key", () => {
    expect(parseCleanerInput({ fullName: "  SAMPLE,   ALPHA " })).toEqual({ fullName: "SAMPLE, ALPHA", fullNameKey: "sample, alpha" });
    expect(parseCleanerInput({ fullName: "DELA CRUZ, MA. ÑORA" }).fullName).toBe("DELA CRUZ, MA. ÑORA");
  });

  it("rejects blank, short, long, digits and unknown keys", () => {
    expect(fieldErrors(() => parseCleanerInput({ fullName: "  " })).fullName).toBe("Enter the cleaner's full name");
    expect(fieldErrors(() => parseCleanerInput({})).fullName).toBe(SWEEPER_MESSAGES.nameRequired);
    expect(fieldErrors(() => parseCleanerInput({ fullName: "A" })).fullName).toBe(SWEEPER_MESSAGES.nameLength);
    expect(fieldErrors(() => parseCleanerInput({ fullName: "A".repeat(81) })).fullName).toBe(SWEEPER_MESSAGES.nameLength);
    expect(fieldErrors(() => parseCleanerInput({ fullName: "SAMPLE 2" })).fullName).toBe(SWEEPER_MESSAGES.nameChars);
    expect(fail(() => parseCleanerInput({ fullName: "SAMPLE, ALPHA", phone: "1" })).code).toBe("invalid-argument");
    expect(fail(() => parseCleanerInput("SAMPLE")).code).toBe("invalid-argument");
  });

  it("update and set-active need a cleaner ID", () => {
    expect(parseUpdateCleanerInput({ cleanerId: "CEB-SWP-2026-0001", fullName: "SAMPLE, BRAVO" }).cleanerId).toBe("CEB-SWP-2026-0001");
    expect(fail(() => parseUpdateCleanerInput({ cleanerId: "x/y", fullName: "SAMPLE, BRAVO" })).code).toBe("invalid-argument");
    expect(parseSetCleanerActiveInput({ cleanerId: "CEB-SWP-2026-0001", active: false })).toEqual({ cleanerId: "CEB-SWP-2026-0001", active: false });
    expect(fail(() => parseSetCleanerActiveInput({ cleanerId: "CEB-SWP-2026-0001", active: "no" })).code).toBe("invalid-argument");
    expect(parseEndAssignmentInput({ assignmentId: "abc123" })).toEqual({ assignmentId: "abc123" });
    expect(fail(() => parseEndAssignmentInput({ assignmentId: "a/b" })).code).toBe("invalid-argument");
  });
});

describe("parseDistrictInput / parseRouteInput (AC-12)", () => {
  it("accepts valid shapes", () => {
    expect(parseDistrictInput({ name: " Test  District ", outline: BIG_SQUARE })).toMatchObject({ districtId: null, name: "Test District", nameKey: "test district" });
    const route = parseRouteInput({ districtId: "district-2", number: 17, label: "Test Route", street: "", polygon: SQUARE });
    expect(route).toMatchObject({ routeId: null, number: 17, label: "Test Route", street: "" });
    expect(route.polygon).toEqual(SQUARE);
  });

  it("rejects bad polygons with the shared messages", () => {
    const base = { districtId: "district-2", number: 1, label: "Test Route", street: "" };
    const polygonError = (polygon: unknown) => fieldErrors(() => parseRouteInput({ ...base, polygon })).polygon;
    expect(polygonError(SQUARE.slice(0, 2))).toBe(POLYGON_MESSAGES.tooFew);
    expect(polygonError(Array.from({ length: 101 }, (_, i) => ({ lat: 10.3 + i * 1e-5, lng: 123.89 })))).toBe(POLYGON_MESSAGES.tooManyRoute);
    expect(polygonError([...SQUARE.slice(0, 3), { lat: "10.3", lng: 123.89 }])).toBe(POLYGON_MESSAGES.notFinite);
    expect(polygonError(SQUARE.map((q) => ({ ...q, lat: q.lat + 1 })))).toBe(POLYGON_MESSAGES.outOfBounds);
    expect(polygonError([SQUARE[0], SQUARE[2], SQUARE[1], SQUARE[3]])).toBe("The shape must not cross itself.");
    expect(polygonError(SQUARE.map((q) => ({ lat: 10.3 + (q.lat - 10.3) / 20, lng: 123.89 + (q.lng - 123.89) / 20 })))).toBe(POLYGON_MESSAGES.tooSmallRoute);
    expect(polygonError(BIG_SQUARE.map((q) => ({ lat: 10.3 + (q.lat - 10.3) * 3, lng: 123.89 + (q.lng - 123.89) * 3 })))).toBe(POLYGON_MESSAGES.tooLargeRoute);
    expect(polygonError([[10.3, 123.89]])).toBe("Draw the shape as a list of points.");
    expect(fieldErrors(() => parseDistrictInput({ name: "X", outline: SQUARE.slice(0, 1) }))).toEqual({
      name: SWEEPER_MESSAGES.districtNameLength,
      outline: POLYGON_MESSAGES.tooFew,
    });
  });

  it("rejects bad route fields and unknown keys", () => {
    const base = { districtId: "district-2", number: 1, label: "Test Route", street: "", polygon: SQUARE };
    expect(fieldErrors(() => parseRouteInput({ ...base, number: 0 })).number).toBe(SWEEPER_MESSAGES.routeNumber);
    expect(fieldErrors(() => parseRouteInput({ ...base, number: 1.5 })).number).toBe(SWEEPER_MESSAGES.routeNumber);
    expect(fieldErrors(() => parseRouteInput({ ...base, number: Number.NaN })).number).toBe(SWEEPER_MESSAGES.routeNumber);
    expect(fieldErrors(() => parseRouteInput({ ...base, label: "x" })).label).toBe(SWEEPER_MESSAGES.labelLength);
    expect(fieldErrors(() => parseRouteInput({ ...base, street: "s".repeat(121) })).street).toBe(SWEEPER_MESSAGES.streetLength);
    expect(fail(() => parseRouteInput({ ...base, color: "#fff" })).code).toBe("invalid-argument");
    expect(fail(() => parseRouteInput({ ...base, districtId: "../x" })).code).toBe("invalid-argument");
  });
});

describe("parseAssignmentInput (AC-18)", () => {
  const TODAY = "2026-12-07";
  const base = {
    cleanerId: "CEB-SWP-2026-0001",
    routeId: "d2-r01",
    daysOfWeek: [5, 1, 2, 3, 4],
    startMinute: 240,
    endMinute: 480,
    startDate: TODAY,
    endDate: null,
  };
  const errs = (patch: Record<string, unknown>) => fieldErrors(() => parseAssignmentInput({ ...base, ...patch }, TODAY));

  it("accepts Mon–Fri 240–480 from today (sorted days) and every day 0–1440", () => {
    expect(parseAssignmentInput(base, TODAY)).toMatchObject({ daysOfWeek: [1, 2, 3, 4, 5], endDate: null });
    expect(parseAssignmentInput({ ...base, daysOfWeek: [1, 2, 3, 4, 5, 6, 7], startMinute: 0, endMinute: 1440, endDate: "2026-12-31" }, TODAY).endMinute).toBe(1440);
  });

  it("rejects bad days, times and dates", () => {
    expect(errs({ daysOfWeek: [] }).daysOfWeek).toBe(SWEEPER_MESSAGES.daysRequired);
    expect(errs({ daysOfWeek: [0] }).daysOfWeek).toBe(SWEEPER_MESSAGES.daysInvalid);
    expect(errs({ daysOfWeek: [8] }).daysOfWeek).toBe(SWEEPER_MESSAGES.daysInvalid);
    expect(errs({ daysOfWeek: [1, 1] }).daysOfWeek).toBe(SWEEPER_MESSAGES.daysInvalid);
    expect(errs({ startMinute: 480, endMinute: 480 }).endMinute).toBe(SWEEPER_MESSAGES.endAfterStart);
    expect(errs({ startMinute: 600, endMinute: 480 }).endMinute).toBe(SWEEPER_MESSAGES.endAfterStart);
    expect(errs({ startMinute: -1 }).startMinute).toBe(SWEEPER_MESSAGES.startMinute);
    expect(errs({ startMinute: 1440, endMinute: 1440 }).startMinute).toBe(SWEEPER_MESSAGES.startMinute);
    expect(errs({ endMinute: 1441 }).endMinute).toBe(SWEEPER_MESSAGES.endMinute);
    expect(errs({ startMinute: 0, endMinute: 0 }).endMinute).toBe(SWEEPER_MESSAGES.endMinute);
    expect(errs({ startDate: "2026-02-30" }).startDate).toBe(SWEEPER_MESSAGES.dateFormat);
    expect(errs({ startDate: "07/12/2026" }).startDate).toBe(SWEEPER_MESSAGES.dateFormat);
    expect(errs({ startDate: "2026-12-06" }).startDate).toBe(SWEEPER_MESSAGES.startPast);
    expect(errs({ endDate: "2026-12-06" }).endDate).toBe(SWEEPER_MESSAGES.endBeforeStart);
    expect(errs({ endDate: "2026-13-01" }).endDate).toBe(SWEEPER_MESSAGES.dateFormat);
    expect(fail(() => parseAssignmentInput({ ...base, extra: 1 }, TODAY)).code).toBe("invalid-argument");
  });
});

describe("parseCheckInInput (AC-29)", () => {
  const ok = {
    clientRequestId: "0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10",
    routeId: "d2-r01",
    location: { lat: 10.3, lng: 123.89, accuracyM: 10 },
    photo: { contentType: "image/jpeg", data: "/9j/" },
  };
  const code = (patch: Record<string, unknown>) => fail(() => parseCheckInInput({ ...ok, ...patch })).code;

  it("accepts the mobile contract (capturedAt optional)", () => {
    expect(parseCheckInInput(ok)).toMatchObject({ clientRequestId: ok.clientRequestId, capturedAt: null });
    expect(parseCheckInInput({ ...ok, capturedAt: "2026-12-07T04:12:00+08:00" }).capturedAt).toBe("2026-12-07T04:12:00+08:00");
  });

  it("rejects bad IDs, coordinates, accuracy, photo, capturedAt and unknown keys", () => {
    expect(code({ clientRequestId: undefined })).toBe("invalid-argument");
    expect(code({ clientRequestId: "not-a-uuid" })).toBe("invalid-argument");
    expect(code({ clientRequestId: "0b6f0c1e-7d0a-1a51-9c39-2f5d3c1b9e10" })).toBe("invalid-argument");
    expect(code({ location: { lat: Number.NaN, lng: 123.89, accuracyM: 10 } })).toBe("invalid-argument");
    expect(code({ location: { lat: 91, lng: 123.89, accuracyM: 10 } })).toBe("invalid-argument");
    expect(code({ location: { lat: 10.3, lng: 181, accuracyM: 10 } })).toBe("invalid-argument");
    expect(code({ location: { lat: 10.3, lng: Number.POSITIVE_INFINITY, accuracyM: 10 } })).toBe("invalid-argument");
    expect(code({ location: { lat: 10.3, lng: 123.89, accuracyM: 0 } })).toBe("invalid-argument");
    expect(code({ location: { lat: 10.3, lng: 123.89, accuracyM: -5 } })).toBe("invalid-argument");
    expect(code({ location: { lat: 10.3, lng: 123.89, accuracyM: 10, alt: 1 } })).toBe("invalid-argument");
    expect(code({ photo: { contentType: "image/png", data: "/9j/" } })).toBe("invalid-argument");
    expect(code({ capturedAt: "yesterday" })).toBe("invalid-argument");
    expect(code({ capturedAt: 1700000000 })).toBe("invalid-argument");
    expect(code({ deviceTime: "x" })).toBe("invalid-argument");
  });
});

describe("parseCheckInInput rating (sweeper-mobile-check-in AC-1)", () => {
  const ok = {
    clientRequestId: "0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10",
    routeId: "d2-r01",
    location: { lat: 10.3, lng: 123.89, accuracyM: 10 },
    photo: { contentType: "image/jpeg", data: "/9j/" },
  };

  it("accepts whole numbers from 1 to 5", () => {
    expect(parseCheckInInput({ ...ok, rating: 4 }).rating).toBe(4);
    expect(parseCheckInInput({ ...ok, rating: 1 }).rating).toBe(1);
    expect(parseCheckInInput({ ...ok, rating: 5 }).rating).toBe(5);
  });

  it("stores null when rating is absent or null", () => {
    expect(parseCheckInInput(ok).rating).toBeNull();
    expect(parseCheckInInput({ ...ok, rating: null }).rating).toBeNull();
  });

  it.each([0, 6, 2.5, "3", true, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s with invalid-argument", (rating) => {
    const f = fail(() => parseCheckInInput({ ...ok, rating })) as Failure & { message?: string };
    expect(f.code).toBe("invalid-argument");
    expect(f.message).toBe("rating must be a whole number from 1 to 5.");
  });
});
