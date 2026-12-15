/**
 * ci-location-live-view Addendum B2: the readable business address of a CI Location save, from the
 * saved coordinates (OpenStreetMap Nominatim `reverse`). Only the coordinates leave the server; the
 * app is identified with a generic User-Agent. The geocoder is injected into `setVerifiedLocation`
 * and chosen by `CITYPASS_REVERSE_GEOCODE` (see `geocoderMode`), so no test reaches the network.
 */
import * as logger from "firebase-functions/logger";
import type { LatLng } from "./types.js";
import { TEXT_LIMITS } from "./validation.js";

export const NOMINATIM_REVERSE_URL = "https://nominatim.openstreetmap.org/reverse";
/** Generic app identification (Nominatim usage policy). No personal data. */
export const GEOCODER_USER_AGENT = "CityPass/1.0 (+https://cebu.citypass.ph)";
export const GEOCODE_TIMEOUT_MS = 4000;
/** Same limit as the business address field. */
export const ADDRESS_MAX = TEXT_LIMITS.businessAddress;

/** Resolves a point to a short address, or null when there is nothing usable. May throw. */
export type ReverseGeocoder = (point: LatLng) => Promise<string | null>;

/** The parts of a Nominatim `addressdetails=1` address the short form uses. */
export type NominatimAddress = Partial<
  Record<
    | "house_number"
    | "road"
    | "neighbourhood"
    | "suburb"
    | "quarter"
    | "village"
    | "hamlet"
    | "city"
    | "town"
    | "municipality",
    string
  >
>;

const clean = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const first = (address: NominatimAddress, keys: (keyof NominatimAddress)[]): string => {
  for (const key of keys) {
    const value = clean(address[key]);
    if (value) return value;
  }
  return "";
};

/** Cuts `text` to `max` characters without a trailing separator or space. */
export function trimAddress(text: string, max = ADDRESS_MAX): string {
  if (text.length <= max) return text;
  return text.slice(0, max).replace(/[\s,]+$/, "");
}

/**
 * Short address from a Nominatim `jsonv2` reverse response, in the old portal picker's style:
 * "house no. road, neighbourhood/suburb/village, city". A city alone is not specific enough and
 * counts as nothing usable (null), as do an error response and an empty address.
 */
export function shortAddress(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const address = (response as { address?: unknown }).address;
  if (!address || typeof address !== "object") return null;
  const a = address as NominatimAddress;
  const street = [clean(a.house_number), clean(a.road)].filter(Boolean).join(" ");
  const area = first(a, ["neighbourhood", "suburb", "quarter", "village", "hamlet"]);
  if (!street && !area) return null;
  const city = first(a, ["city", "town", "municipality"]);
  const parts: string[] = [];
  for (const part of [street, area, city]) {
    if (part && !parts.some((p) => p.toLowerCase() === part.toLowerCase())) parts.push(part);
  }
  const text = trimAddress(parts.join(", "));
  return text || null;
}

/** The reverse lookup URL: only the coordinates and fixed options. */
export function nominatimReverseUrl(point: LatLng): string {
  const params = new URLSearchParams({
    format: "jsonv2",
    lat: String(point.lat),
    lon: String(point.lng),
    zoom: "18",
    addressdetails: "1",
    "accept-language": "en",
  });
  return `${NOMINATIM_REVERSE_URL}?${params.toString()}`;
}

/**
 * The real geocoder: one GET to Nominatim `reverse`, aborted after `timeoutMs`. Throws on a network
 * error, a timeout or a non-2xx answer; resolves null when the answer has no usable address.
 */
export function nominatimGeocoder(fetchImpl: typeof fetch = fetch, timeoutMs = GEOCODE_TIMEOUT_MS): ReverseGeocoder {
  return async (point) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(nominatimReverseUrl(point), {
        method: "GET",
        headers: { "User-Agent": GEOCODER_USER_AGENT, Accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return shortAddress(await response.json());
    } finally {
      clearTimeout(timer);
    }
  };
}

/** What the emulator's fake geocoder answers (synthetic). */
export const FAKE_GEOCODER_ADDRESS = "1 Test Road, Test Barangay, Cebu City";
/** The one point the fake geocoder finds nothing for (to test the "kept" path on the emulator). */
export const FAKE_GEOCODER_NO_ADDRESS_POINT: LatLng = { lat: 10.312345, lng: 123.898765 };

/** Deterministic, offline geocoder for the emulator tests. */
export function fakeGeocoder(): ReverseGeocoder {
  return async (point) =>
    point.lat === FAKE_GEOCODER_NO_ADDRESS_POINT.lat && point.lng === FAKE_GEOCODER_NO_ADDRESS_POINT.lng
      ? null
      : FAKE_GEOCODER_ADDRESS;
}

export type GeocoderMode = "nominatim" | "off" | "fake";

/**
 * `CITYPASS_REVERSE_GEOCODE`:
 * - deployed (no `FUNCTIONS_EMULATOR`): `nominatim` by default; `off` disables the lookup; `fake` is
 *   ignored (a deployed function never writes synthetic addresses).
 * - emulator (`FUNCTIONS_EMULATOR=true`): `off` by default (no network); `fake` for the emulator
 *   tests; `nominatim` only when set explicitly.
 */
export function geocoderMode(env: NodeJS.ProcessEnv = process.env): GeocoderMode {
  const raw = (env.CITYPASS_REVERSE_GEOCODE ?? "").trim().toLowerCase();
  const emulator = env.FUNCTIONS_EMULATOR === "true";
  if (raw === "off") return "off";
  if (emulator) return raw === "fake" || raw === "nominatim" ? raw : "off";
  return "nominatim";
}

/** The geocoder for this environment, or null when the lookup is off. */
export function reverseGeocoderFromEnv(env: NodeJS.ProcessEnv = process.env): ReverseGeocoder | null {
  switch (geocoderMode(env)) {
    case "nominatim":
      return nominatimGeocoder();
    case "fake":
      return fakeGeocoder();
    default:
      return null;
  }
}

/**
 * The address to store for a CI save, or null to keep the existing one (lookup off, failed, timed
 * out or nothing usable). Never throws. Failures are logged without the coordinates.
 */
export async function lookupBusinessAddress(
  geocoder: ReverseGeocoder | null,
  point: LatLng,
  context: { vendorId: string },
): Promise<string | null> {
  if (!geocoder) return null;
  try {
    const found = await geocoder(point);
    const text = typeof found === "string" ? trimAddress(found.replace(/\s+/g, " ").trim()) : "";
    if (!text) {
      logger.warn("setVerifiedLocation: address lookup found nothing; address kept", { vendorId: context.vendorId });
      return null;
    }
    return text;
  } catch (error) {
    // Only a category: an error message could echo the request URL (with the coordinates).
    let reason = "unknown";
    if (error instanceof Error) {
      if (error.name === "AbortError") reason = "timeout";
      else if (/^HTTP \d{3}$/.test(error.message)) reason = error.message;
      else reason = error.name;
    }
    logger.warn("setVerifiedLocation: address lookup failed; address kept", { vendorId: context.vendorId, reason });
    return null;
  }
}
