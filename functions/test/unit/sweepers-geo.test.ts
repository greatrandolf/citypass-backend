/** Street Sweepers v2 AC-12 (server side) and the polygon helpers. Synthetic shapes only. */
import { describe, expect, it } from "vitest";
import {
  CEBU_BOUNDS,
  inBounds,
  isSimplePolygon,
  pointInPolygon,
  polygonAreaM2,
  polygonCentroid,
  polygonError,
  POLYGON_MESSAGES,
  type Point,
} from "../../src/sweepers/geo.js";

const p = (lat: number, lng: number): Point => ({ lat, lng });
/** About 110 m × 110 m near downtown Cebu. */
const SQUARE = [p(10.3, 123.89), p(10.3, 123.891), p(10.301, 123.891), p(10.301, 123.89)];
const BOW_TIE = [p(10.3, 123.89), p(10.301, 123.891), p(10.3, 123.891), p(10.301, 123.89)];
/** An L: the notch at the top right is outside. */
const L_SHAPE = [p(10.3, 123.89), p(10.3, 123.892), p(10.301, 123.892), p(10.301, 123.891), p(10.302, 123.891), p(10.302, 123.89)];

describe("isSimplePolygon (AC-12)", () => {
  it("is false for a bow-tie and true for a square and a concave L", () => {
    expect(isSimplePolygon(BOW_TIE)).toBe(false);
    expect(isSimplePolygon(SQUARE)).toBe(true);
    expect(isSimplePolygon(L_SHAPE)).toBe(true);
  });

  it("rejects repeated vertices, a fold back along an edge and fewer than 3 points", () => {
    expect(isSimplePolygon([...SQUARE, SQUARE[1]])).toBe(false);
    expect(isSimplePolygon([p(10.3, 123.89), p(10.3, 123.892), p(10.3, 123.891)])).toBe(false);
    expect(isSimplePolygon(SQUARE.slice(0, 2))).toBe(false);
  });
});

describe("pointInPolygon", () => {
  it("handles a concave polygon: the notch is outside", () => {
    expect(pointInPolygon(p(10.3005, 123.8915), L_SHAPE)).toBe(true);
    expect(pointInPolygon(p(10.3015, 123.8905), L_SHAPE)).toBe(true);
    expect(pointInPolygon(p(10.3015, 123.8915), L_SHAPE)).toBe(false);
    expect(pointInPolygon(p(10.31, 123.89), SQUARE)).toBe(false);
  });
});

describe("area, centroid, bounds", () => {
  it("measures a ~110 m square at about 12,000 m²", () => {
    const area = polygonAreaM2(SQUARE);
    expect(area).toBeGreaterThan(11_000);
    expect(area).toBeLessThan(13_500);
    expect(polygonAreaM2(SQUARE.slice(0, 2))).toBe(0);
  });

  it("centroid of a square is its centre", () => {
    const c = polygonCentroid(SQUARE);
    expect(c.lat).toBeCloseTo(10.3005, 6);
    expect(c.lng).toBeCloseTo(123.8905, 6);
  });

  it("CEBU_BOUNDS", () => {
    expect(CEBU_BOUNDS).toEqual({ south: 10.2, north: 10.55, west: 123.7, east: 124.05 });
    expect(inBounds(p(10.3, 123.9))).toBe(true);
    expect(inBounds(p(10.6, 123.9))).toBe(false);
  });
});

describe("polygonError (AC-12)", () => {
  const ring = (n: number, radiusDeg: number) =>
    Array.from({ length: n }, (_, i) => p(10.3 + radiusDeg * Math.sin((2 * Math.PI * i) / n), 123.89 + radiusDeg * Math.cos((2 * Math.PI * i) / n)));

  it("accepts a valid square route and district-sized ring", () => {
    expect(polygonError(SQUARE, "route")).toBeNull();
    expect(polygonError(ring(40, 0.01), "district")).toBeNull();
  });

  it("rejects each rule with the shared message", () => {
    expect(polygonError(SQUARE.slice(0, 2), "route")).toBe(POLYGON_MESSAGES.tooFew);
    expect(polygonError(ring(101, 0.005), "route")).toBe(POLYGON_MESSAGES.tooManyRoute);
    expect(polygonError(ring(201, 0.01), "district")).toBe(POLYGON_MESSAGES.tooManyDistrict);
    expect(polygonError([...SQUARE.slice(0, 3), p(Number.NaN, 123.89)], "route")).toBe(POLYGON_MESSAGES.notFinite);
    expect(polygonError([...SQUARE.slice(0, 3), p(Number.POSITIVE_INFINITY, 123.89)], "route")).toBe(POLYGON_MESSAGES.notFinite);
    expect(polygonError([p(10.6, 123.89), p(10.6, 123.891), p(10.601, 123.891)], "route")).toBe(POLYGON_MESSAGES.outOfBounds);
    expect(polygonError(BOW_TIE, "route")).toBe("The shape must not cross itself.");
    expect(polygonError([p(10.3, 123.89), p(10.3, 123.89005), p(10.30005, 123.89005)], "route")).toBe(POLYGON_MESSAGES.tooSmallRoute);
    expect(polygonError(ring(60, 0.02), "route")).toBe(POLYGON_MESSAGES.tooLargeRoute);
    expect(polygonError(SQUARE.map((q) => p(10.3 + (q.lat - 10.3) / 2, 123.89 + (q.lng - 123.89) / 2)), "district")).toBe(
      POLYGON_MESSAGES.tooSmallDistrict,
    );
    expect(polygonError(ring(100, 0.08), "district")).toBe(POLYGON_MESSAGES.tooLargeDistrict);
  });
});
