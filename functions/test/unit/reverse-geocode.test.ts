/**
 * ci-location-live-view Addendum B4, B7 and the geocoder flag: short address from sample Nominatim
 * responses, the real geocoder against a mocked `fetch` (never the network), and which geocoder each
 * environment gets. Synthetic data only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("firebase-functions/logger", () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));

import * as logger from "firebase-functions/logger";
import {
  ADDRESS_MAX,
  FAKE_GEOCODER_ADDRESS,
  FAKE_GEOCODER_NO_ADDRESS_POINT,
  fakeGeocoder,
  GEOCODE_TIMEOUT_MS,
  GEOCODER_USER_AGENT,
  geocoderMode,
  lookupBusinessAddress,
  nominatimGeocoder,
  reverseGeocoderFromEnv,
  shortAddress,
  trimAddress,
} from "../../src/lib/reverse-geocode.js";

const POINT = { lat: 10.2934, lng: 123.9012 };

/** Sample `jsonv2` reverse answers (synthetic). */
const FULL = {
  display_name: "12, Test Road, Test Barangay, Cebu City, Central Visayas, 6000, Philippines",
  address: {
    house_number: "12",
    road: "Test Road",
    neighbourhood: "Test Sitio",
    suburb: "Test Barangay",
    city: "Cebu City",
    state: "Central Visayas",
    postcode: "6000",
    country: "Philippines",
  },
};
const PARTIAL = { address: { road: "Sample Street", town: "Sample Town", country: "Philippines" } };
const AREA_ONLY = { address: { village: "Sample Village", municipality: "Sample Municipality" } };
const CITY_ONLY = { address: { city: "Cebu City", country: "Philippines" } };
const EMPTY = { address: {} };
const ERROR = { error: "Unable to geocode" };

describe("shortAddress (B4)", () => {
  it("full: house no. road, neighbourhood, city", () => {
    expect(shortAddress(FULL)).toBe("12 Test Road, Test Sitio, Cebu City");
  });

  it("partial: whatever is there, in order", () => {
    expect(shortAddress(PARTIAL)).toBe("Sample Street, Sample Town");
    expect(shortAddress(AREA_ONLY)).toBe("Sample Village, Sample Municipality");
    expect(shortAddress({ address: { suburb: "Test Barangay", city: "Cebu City" } })).toBe("Test Barangay, Cebu City");
  });

  it("empty, city-only, error and malformed answers give null", () => {
    for (const response of [EMPTY, CITY_ONLY, ERROR, null, undefined, "x", { address: "x" }]) {
      expect(shortAddress(response)).toBeNull();
    }
  });

  it("collapses spaces and drops repeated parts", () => {
    expect(shortAddress({ address: { road: "  Test   Road ", suburb: "Cebu City", city: "cebu city" } })).toBe("Test Road, Cebu City");
  });

  it("trims to the 200-character limit without a trailing separator", () => {
    expect(ADDRESS_MAX).toBe(200);
    const long = shortAddress({ address: { road: "R".repeat(150), suburb: "S".repeat(100), city: "Cebu City" } }) as string;
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.startsWith("R".repeat(150) + ", ")).toBe(true);
    expect(trimAddress(`${"a".repeat(199)}, b`)).toBe("a".repeat(199));
    expect(trimAddress("short")).toBe("short");
  });
});

describe("nominatimGeocoder (B7)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

  it("sends the documented URL, parameters and User-Agent, and nothing else", async () => {
    const fetchMock = vi.fn(async () => ok(FULL));
    const geocode = nominatimGeocoder(fetchMock as unknown as typeof fetch);
    await expect(geocode(POINT)).resolves.toBe("12 Test Road, Test Sitio, Cebu City");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe("https://nominatim.openstreetmap.org/reverse");
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      format: "jsonv2",
      lat: "10.2934",
      lon: "123.9012",
      zoom: "18",
      addressdetails: "1",
      "accept-language": "en",
    });
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ "User-Agent": GEOCODER_USER_AGENT, Accept: "application/json" });
    expect(GEOCODER_USER_AGENT).toBe("CityPass/1.0 (+https://cebu.citypass.ph)");
    expect(init.body).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts after 4 s, not before", async () => {
    expect(GEOCODE_TIMEOUT_MS).toBe(4000);
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init.signal ?? undefined;
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        }),
    );
    const result = nominatimGeocoder(fetchMock as unknown as typeof fetch)(POINT);
    const settled = vi.fn();
    result.then(settled, settled);
    await vi.advanceTimersByTimeAsync(3999);
    expect(signal?.aborted).toBe(false);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  it("a non-2xx answer throws; an answer without an address is null; the timer is cleared", async () => {
    const bad = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }) as unknown as Response);
    await expect(nominatimGeocoder(bad as unknown as typeof fetch)(POINT)).rejects.toThrow("HTTP 503");
    const empty = vi.fn(async () => ok(EMPTY));
    await expect(nominatimGeocoder(empty as unknown as typeof fetch)(POINT)).resolves.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("lookupBusinessAddress (B6)", () => {
  afterEach(() => vi.mocked(logger.warn).mockClear());

  it("off (null geocoder) → null, nothing called", async () => {
    await expect(lookupBusinessAddress(null, POINT, { vendorId: "CEB-VND-2026-0007" })).resolves.toBeNull();
  });

  it("a found address is cleaned and trimmed", async () => {
    await expect(lookupBusinessAddress(async () => `  ${"x".repeat(250)} `, POINT, { vendorId: "v" })).resolves.toBe("x".repeat(200));
  });

  it("failure, timeout and nothing usable → null with a warning that has no coordinates", async () => {
    const cases = [
      async () => {
        throw new Error(`request to https://nominatim.openstreetmap.org/reverse?lat=${POINT.lat} failed`);
      },
      async () => {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      },
      async () => null,
      async () => "   ",
    ];
    for (const geocoder of cases) {
      await expect(lookupBusinessAddress(geocoder, POINT, { vendorId: "CEB-VND-2026-0007" })).resolves.toBeNull();
    }
    expect(logger.warn).toHaveBeenCalledTimes(4);
    const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
    expect(logged).not.toContain("10.2934");
    expect(logged).not.toContain("123.9012");
    expect(logged).toContain('"reason":"timeout"');
  });
});

describe("geocoder flag (B8)", () => {
  it("deployed: nominatim by default, off when set, fake ignored", () => {
    expect(geocoderMode({})).toBe("nominatim");
    expect(geocoderMode({ CITYPASS_REVERSE_GEOCODE: "off" })).toBe("off");
    expect(geocoderMode({ CITYPASS_REVERSE_GEOCODE: "fake" })).toBe("nominatim");
  });

  it("emulator: off by default; fake or nominatim only when set", () => {
    const emu = { FUNCTIONS_EMULATOR: "true" };
    expect(geocoderMode(emu)).toBe("off");
    expect(geocoderMode({ ...emu, CITYPASS_REVERSE_GEOCODE: "bogus" })).toBe("off");
    expect(geocoderMode({ ...emu, CITYPASS_REVERSE_GEOCODE: "fake" })).toBe("fake");
    expect(geocoderMode({ ...emu, CITYPASS_REVERSE_GEOCODE: " Nominatim " })).toBe("nominatim");
    expect(reverseGeocoderFromEnv(emu)).toBeNull();
    expect(reverseGeocoderFromEnv({ ...emu, CITYPASS_REVERSE_GEOCODE: "fake" })).toBeTypeOf("function");
  });

  it("the test process has the lookup off", () => {
    expect(process.env.CITYPASS_REVERSE_GEOCODE).toBe("off");
    expect(reverseGeocoderFromEnv()).toBeNull();
  });

  it("the fake answers offline, with one no-address point", async () => {
    const fake = fakeGeocoder();
    await expect(fake(POINT)).resolves.toBe(FAKE_GEOCODER_ADDRESS);
    await expect(fake(FAKE_GEOCODER_NO_ADDRESS_POINT)).resolves.toBeNull();
  });
});
