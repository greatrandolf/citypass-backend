/** Scanner app callables: the manual lookup decision and the scan follow-up rules. Synthetic data only. */
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import type { PassStatus, ScanAction, VendorDoc } from "../../src/lib/types.js";
import {
  actionFitsStatus,
  assertCanRecord,
  decodeReportPhoto,
  isScanAction,
  parseRecordScanActionRequest,
  REPORT_PHOTO_INVALID_REASON,
  SCAN_ACTION_MESSAGES,
} from "../../src/scans/record-scan-action.js";
import { REPORT_PHOTO_MAX_BYTES, reportPhotoPath } from "../../src/lib/config.js";
import { decideLookup, parseLookupRequest } from "../../src/vendors/lookup-pass.js";

const now = new Date("2026-11-25T03:00:00Z");
const ID = "CEB-VND-2026-0418";

function vendor(patch: Partial<VendorDoc> = {}): VendorDoc {
  return {
    id: ID,
    fullName: "VENDOR, TEST A",
    fullNameKey: "vendor, test a",
    associationCode: "TVA",
    associationName: "TEST VENDORS ASSOCIATION",
    businessType: "DRY GOODS",
    businessAddress: "TEST STREET",
    contactNumber: null,
    sex: null,
    birthDate: null,
    civilStatus: null,
    birthPlace: null,
    residentialAddress: null,
    registeredBarangay: null,
    expiryDate: "2027-11-24",
    photoPath: null,
    issuedAt: Timestamp.fromDate(now),
    issuedBy: "u1",
    source: "manual",
    status: "active",
    qrToken: null,
    ...patch,
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("decideLookup", () => {
  const decide = (doc: VendorDoc | null, at = now) => decideLookup(ID, async () => doc, at);

  it("valid for an active vendor before expiry", async () => {
    const v = vendor();
    expect(await decide(v)).toEqual({ status: "valid", tokenId: ID, vendor: v });
  });

  it("not-registered when there is no vendor doc", async () => {
    expect(await decide(null)).toEqual({ status: "not-registered", tokenId: ID, vendor: null });
  });

  it("revoked wins over expired", async () => {
    expect((await decide(vendor({ status: "revoked", expiryDate: "2020-01-01" }))).status).toBe("revoked");
  });

  it("valid on the expiry day itself in Manila, expired the day after", async () => {
    const v = vendor({ expiryDate: "2026-11-25" });
    expect((await decide(v)).status).toBe("valid");
    // 2026-11-25T16:00Z is already 2026-11-26 in Manila.
    expect((await decide(v, new Date("2026-11-25T16:00:00Z"))).status).toBe("expired");
  });

  it("ignores the vendor's QR token (a manual check never reports mismatch)", async () => {
    expect((await decide(vendor({ qrToken: "CP1.old.token" }))).status).toBe("valid");
  });

  it("a doc with an unreadable expiry counts as expired, never valid", async () => {
    expect((await decide(vendor({ expiryDate: "" }))).status).toBe("expired");
  });
});

describe("parseLookupRequest", () => {
  it("accepts a well-formed ID (trimmed)", () => {
    expect(parseLookupRequest({ vendorId: ` ${ID} ` })).toBe(ID);
  });

  it.each([null, "x", {}, { vendorId: 42 }, { vendorId: "ceb-vnd-2026-0418" }, { vendorId: "CEB-VND-2026-0000" }, { vendorId: "CEB-VND-26-0418" }])(
    "rejects %j with invalid-argument",
    (data) => {
      expect(codeOf(() => parseLookupRequest(data))).toBe("invalid-argument");
    },
  );
});

describe("scan actions", () => {
  const all: PassStatus[] = ["valid", "expired", "not-registered", "tampered", "mismatch", "revoked", "id-mismatch"];
  const fits: Record<ScanAction, PassStatus[]> = {
    inspected: ["valid"],
    "renewal-flagged": ["expired"],
    reported: ["not-registered", "tampered", "mismatch", "revoked", "id-mismatch"],
  };

  it.each(Object.entries(fits) as [ScanAction, PassStatus[]][])("%s fits exactly %j", (action, statuses) => {
    for (const status of all) expect(actionFitsStatus(action, status)).toBe(statuses.includes(status));
  });

  it("isScanAction", () => {
    expect(isScanAction("inspected")).toBe(true);
    expect(isScanAction("deleted")).toBe(false);
    expect(isScanAction(undefined)).toBe(false);
  });

  it("parseRecordScanActionRequest validates scanId and action", () => {
    expect(parseRecordScanActionRequest({ scanId: "abcDEF123_-", action: "reported" })).toEqual({
      scanId: "abcDEF123_-",
      action: "reported",
    });
    for (const bad of [null, {}, { scanId: "a/b", action: "reported" }, { scanId: "", action: "reported" }, { scanId: "a", action: "x" }, { scanId: 1, action: "inspected" }]) {
      expect(codeOf(() => parseRecordScanActionRequest(bad))).toBe("invalid-argument");
    }
  });

  describe("assertCanRecord", () => {
    const scan = { status: "valid" as PassStatus, scannedBy: "u1" };

    it("passes for the scanner's own, unrecorded, fitting scan", () => {
      expect(codeOf(() => assertCanRecord(scan, "u1", "inspected"))).toBeUndefined();
    });

    it("not-found for a missing scan", () => {
      expect(codeOf(() => assertCanRecord(null, "u1", "inspected"))).toBe("not-found");
    });

    it("permission-denied for someone else's scan", () => {
      expect(codeOf(() => assertCanRecord(scan, "u2", "inspected"))).toBe("permission-denied");
    });

    it("failed-precondition once recorded", () => {
      let message = "";
      try {
        assertCanRecord({ ...scan, action: "inspected" }, "u1", "inspected");
      } catch (error) {
        message = (error as Error).message;
        expect((error as { code?: string }).code).toBe("failed-precondition");
      }
      expect(message).toBe(SCAN_ACTION_MESSAGES.alreadyRecorded);
    });

    it("failed-precondition when the action does not fit the status", () => {
      expect(codeOf(() => assertCanRecord(scan, "u1", "reported"))).toBe("failed-precondition");
      expect(codeOf(() => assertCanRecord({ ...scan, status: "expired" }, "u1", "inspected"))).toBe("failed-precondition");
    });
    it("off-site report (off-site-vending-report): its scanner may add the photo once", () => {
      const offSite = { distanceM: 506, limitM: 300, designated: { lat: 10.29, lng: 123.9 } };
      const logged = { ...scan, action: "reported" as const, offSite };
      expect(assertCanRecord(logged, "u1", "reported")).toBe("off-site-photo");
      expect(assertCanRecord(scan, "u1", "inspected")).toBe("new");
      expect(codeOf(() => assertCanRecord(logged, "u2", "reported"))).toBe("permission-denied");
      expect(codeOf(() => assertCanRecord(logged, "u1", "inspected"))).toBe("failed-precondition");
      expect(codeOf(() => assertCanRecord({ ...logged, reportPhotoPath: "scan-reports/s/p.jpg" }, "u1", "reported"))).toBe("failed-precondition");
      // A plain report without an off-site finding stays once only.
      expect(codeOf(() => assertCanRecord({ ...scan, status: "revoked", action: "reported" }, "u1", "reported"))).toBe("failed-precondition");
    });
  });
});

/** scan-report-photo (Amendment A1): the photo sent in the report call. Synthetic bytes only. */
describe("recordScanAction reportPhoto (scan-report-photo AC5, AC13)", () => {
  const jpeg = (size: number) => {
    const bytes = Buffer.alloc(size, 0x11);
    bytes[0] = 0xff;
    bytes[1] = 0xd8;
    bytes[2] = 0xff;
    return bytes;
  };
  const photo = (data: string) => ({ contentType: "image/jpeg", data });
  const detailsOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      const e = error as { code?: string; details?: { reason?: string } };
      return { code: e.code, reason: e.details?.reason };
    }
    return { code: undefined, reason: undefined };
  };

  it("the reported statuses are exactly the app's reportable list (citypass/src/utils/scan-status.ts isReportable)", () => {
    const all: PassStatus[] = ["valid", "expired", "not-registered", "tampered", "mismatch", "revoked", "id-mismatch"];
    expect(all.filter((s) => actionFitsStatus("reported", s))).toEqual(["not-registered", "tampered", "mismatch", "revoked", "id-mismatch"]);
  });

  it("reportPhotoPath is scan-reports/{scanId}/{requestId}.jpg (one object per request, fix cycle 1 D4)", () => {
    expect(reportPhotoPath("abc123", "0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10")).toBe("scan-reports/abc123/0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10.jpg");
  });

  it("absent reportPhoto parses as before", () => {
    expect(parseRecordScanActionRequest({ scanId: "s1", action: "reported" })).toStrictEqual({ scanId: "s1", action: "reported" });
  });

  it("parses a reported action with a JPEG photo", () => {
    const data = jpeg(10).toString("base64");
    expect(parseRecordScanActionRequest({ scanId: "s1", action: "reported", reportPhoto: photo(data) })).toStrictEqual({
      scanId: "s1",
      action: "reported",
      reportPhoto: { contentType: "image/jpeg", data },
    });
  });

  it.each([
    ["a boolean", true],
    ["null", null],
    ["a string", "abc"],
    ["a PNG content type", { contentType: "image/png", data: "AAAA" }],
    ["no data", { contentType: "image/jpeg" }],
    ["non-string data", { contentType: "image/jpeg", data: 12 }],
    ["an extra key", { contentType: "image/jpeg", data: "AAAA", path: "x" }],
  ])("invalid-argument for reportPhoto as %s", (_, reportPhoto) => {
    expect(codeOf(() => parseRecordScanActionRequest({ scanId: "s1", action: "reported", reportPhoto }))).toBe("invalid-argument");
  });

  it("invalid-argument for reportPhoto with a non-reported action", () => {
    for (const action of ["inspected", "renewal-flagged"]) {
      const fn = () => parseRecordScanActionRequest({ scanId: "s1", action, reportPhoto: photo(jpeg(10).toString("base64")) });
      expect(codeOf(fn)).toBe("invalid-argument");
      try {
        fn();
      } catch (error) {
        expect((error as Error).message).toBe(SCAN_ACTION_MESSAGES.photoAction);
      }
    }
  });

  it("decodeReportPhoto accepts a JPEG up to the cap", () => {
    expect(decodeReportPhoto(jpeg(10).toString("base64")).length).toBe(10);
    expect(decodeReportPhoto(jpeg(REPORT_PHOTO_MAX_BYTES).toString("base64")).length).toBe(REPORT_PHOTO_MAX_BYTES);
  });

  it.each([
    ["empty", ""],
    ["not base64", "%%%%"],
    ["unpadded", "AAA"],
    ["not a JPEG (PNG magic)", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]).toString("base64")],
    ["over 2 MB", jpeg(REPORT_PHOTO_MAX_BYTES + 1).toString("base64")],
  ])("decodeReportPhoto rejects %s with failed-precondition / report-photo-invalid", (_, data) => {
    expect(detailsOf(() => decodeReportPhoto(data))).toEqual({ code: "failed-precondition", reason: REPORT_PHOTO_INVALID_REASON });
  });
});

/** inspector-reports-log AC1: the optional note and location of a report (D8, D9, D11). */
describe("recordScanAction reportNote / reportLocation (inspector-reports-log AC1)", () => {
  const location = { lat: 10.29361, lng: 123.90245, accuracyM: 12 };

  it("trims the note and keeps the location with reported", () => {
    expect(parseRecordScanActionRequest({ scanId: "s1", action: "reported", reportNote: "  Seen at stall 4  ", reportLocation: location })).toStrictEqual({
      scanId: "s1",
      action: "reported",
      reportNote: "Seen at stall 4",
      reportLocation: location,
    });
  });

  it("works together with a photo", () => {
    const data = Buffer.from([0xff, 0xd8, 0xff, 0x00]).toString("base64");
    expect(
      parseRecordScanActionRequest({ scanId: "s1", action: "reported", reportPhoto: { contentType: "image/jpeg", data }, reportNote: "x" }),
    ).toStrictEqual({ scanId: "s1", action: "reported", reportPhoto: { contentType: "image/jpeg", data }, reportNote: "x" });
  });

  it("a blank note is not stored; the old request shape is unchanged", () => {
    expect(parseRecordScanActionRequest({ scanId: "s1", action: "reported", reportNote: "   " })).toStrictEqual({ scanId: "s1", action: "reported" });
    expect(parseRecordScanActionRequest({ scanId: "s1", action: "inspected" })).toStrictEqual({ scanId: "s1", action: "inspected" });
  });

  it.each([
    ["a note over 500 characters", { action: "reported", reportNote: "a".repeat(501) }],
    ["a note with inspected", { action: "inspected", reportNote: "x" }],
    ["a location with inspected", { action: "inspected", reportLocation: location }],
    ["lat 91", { action: "reported", reportLocation: { ...location, lat: 91 } }],
    ["accuracyM -1", { action: "reported", reportLocation: { ...location, accuracyM: -1 } }],
  ])("invalid-argument for %s", (_, patch) => {
    expect(codeOf(() => parseRecordScanActionRequest({ scanId: "s1", ...patch }))).toBe("invalid-argument");
  });
});
