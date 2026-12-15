/** inspector-reports-log: parsers, Manila range math, investigation transitions, DTO mappers, photo re-encoding. Synthetic data only. */
import { Timestamp } from "firebase-admin/firestore";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import type { InvestigationNoteDoc, ScanDoc, VendorDoc } from "../../src/lib/types.js";
import {
  parseReportExtras,
  parseReportLocation,
  parseReportPhotoRequest,
  parseReportRange,
  parseScanReportRequest,
  parseUpdateScanReportRequest,
  planInvestigationChange,
  REPORT_INPUT_MESSAGES,
} from "../../src/scans/report-input.js";
import { isLocationVerified } from "../../src/lib/location-status.js";
import { isReport, toDetailDto, toReportVendor, toSummaryDto, type ReportScan } from "../../src/scans/report-store.js";
import { isReportPhotoPathFor, reportPhotoFor, toReportPhoto } from "../../src/scans/get-scan-report-photo.js";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

function messageOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

const ts = (iso: string) => Timestamp.fromDate(new Date(iso));

describe("parseReportExtras (AC1)", () => {
  it("trims the note and keeps a valid location", () => {
    expect(
      parseReportExtras({ reportNote: "  Seen at stall 4  ", reportLocation: { lat: 10.29361, lng: 123.90245, accuracyM: 12 } }, "reported"),
    ).toStrictEqual({ reportNote: "Seen at stall 4", reportLocation: { lat: 10.29361, lng: 123.90245, accuracyM: 12 } });
  });

  it("drops a blank note and returns nothing without the fields", () => {
    expect(parseReportExtras({ reportNote: "   " }, "reported")).toStrictEqual({});
    expect(parseReportExtras({}, "reported")).toStrictEqual({});
  });

  it("accepts exactly 500 characters, rejects 501", () => {
    expect(parseReportExtras({ reportNote: "a".repeat(500) }, "reported").reportNote).toHaveLength(500);
    expect(codeOf(() => parseReportExtras({ reportNote: "a".repeat(501) }, "reported"))).toBe("invalid-argument");
    // Length counts after trimming.
    expect(parseReportExtras({ reportNote: ` ${"a".repeat(500)} ` }, "reported").reportNote).toHaveLength(500);
  });

  it("rejects a note or a location with another action", () => {
    for (const action of ["inspected", "renewal-flagged"] as const) {
      expect(messageOf(() => parseReportExtras({ reportNote: "x" }, action))).toBe(REPORT_INPUT_MESSAGES.noteAction);
      expect(messageOf(() => parseReportExtras({ reportLocation: { lat: 1, lng: 1, accuracyM: null } }, action))).toBe(
        REPORT_INPUT_MESSAGES.locationAction,
      );
    }
  });

  it("rejects a non-string note", () => {
    expect(codeOf(() => parseReportExtras({ reportNote: 5 }, "reported"))).toBe("invalid-argument");
  });
});

describe("parseReportLocation", () => {
  it("accepts the limits, null accuracy, and rounds to 5 decimals", () => {
    expect(parseReportLocation({ lat: 90, lng: -180, accuracyM: 0 })).toEqual({ lat: 90, lng: -180, accuracyM: 0 });
    expect(parseReportLocation({ lat: -90, lng: 180, accuracyM: 5000 })).toEqual({ lat: -90, lng: 180, accuracyM: 5000 });
    expect(parseReportLocation({ lat: 10.123456789, lng: 123.987654321, accuracyM: null })).toEqual({
      lat: 10.12346,
      lng: 123.98765,
      accuracyM: null,
    });
    expect(parseReportLocation({ lat: 1, lng: 2 })).toEqual({ lat: 1, lng: 2, accuracyM: null });
  });

  it.each([
    ["lat 91", { lat: 91, lng: 0, accuracyM: 1 }],
    ["lat -91", { lat: -91, lng: 0, accuracyM: 1 }],
    ["lng 181", { lat: 0, lng: 181, accuracyM: 1 }],
    ["accuracyM -1", { lat: 0, lng: 0, accuracyM: -1 }],
    ["accuracyM 5001", { lat: 0, lng: 0, accuracyM: 5001 }],
    ["NaN", { lat: Number.NaN, lng: 0, accuracyM: 1 }],
    ["string lat", { lat: "10", lng: 0, accuracyM: 1 }],
    ["extra key", { lat: 0, lng: 0, accuracyM: 1, alt: 3 }],
    ["array", [0, 0]],
    ["null", null],
  ])("invalid-argument for %s", (_, value) => {
    expect(codeOf(() => parseReportLocation(value))).toBe("invalid-argument");
  });
});

describe("parseReportRange (AC4, Manila boundaries)", () => {
  it("maps Manila dates to [from 00:00 +08:00, day after to 00:00 +08:00)", () => {
    const range = parseReportRange({ from: "2026-12-07", to: "2026-12-08" });
    expect(range.start.toISOString()).toBe("2026-12-06T16:00:00.000Z");
    expect(range.end.toISOString()).toBe("2026-12-08T16:00:00.000Z");
  });

  it("a scan at 23:59 Manila is in its day; 00:01 the next day is not", () => {
    const { start, end } = parseReportRange({ from: "2026-12-07", to: "2026-12-07" });
    const at2359 = new Date("2026-12-07T23:59:00+08:00").getTime();
    const at0001 = new Date("2026-12-08T00:01:00+08:00").getTime();
    expect(at2359 >= start.getTime() && at2359 < end.getTime()).toBe(true);
    expect(at0001 >= start.getTime() && at0001 < end.getTime()).toBe(false);
  });

  it("allows 31 days (both ends included), not 32", () => {
    expect(codeOf(() => parseReportRange({ from: "2026-11-08", to: "2026-12-08" }))).toBeUndefined();
    expect(messageOf(() => parseReportRange({ from: "2026-11-07", to: "2026-12-08" }))).toBe(REPORT_INPUT_MESSAGES.rangeLength);
  });

  it.each([
    ["from after to", { from: "2026-12-09", to: "2026-12-08" }],
    ["impossible date", { from: "2026-02-30", to: "2026-03-01" }],
    ["bad format", { from: "12/08/2026", to: "2026-12-08" }],
    ["padded", { from: " 2026-12-08", to: "2026-12-08" }],
    ["missing to", { from: "2026-12-08" }],
    ["null", null],
  ])("invalid-argument for %s", (_, data) => {
    expect(codeOf(() => parseReportRange(data))).toBe("invalid-argument");
  });
});

describe("scanId and photo requests", () => {
  it("parses valid requests", () => {
    expect(parseScanReportRequest({ scanId: "abc_DEF-1" })).toEqual({ scanId: "abc_DEF-1" });
    expect(parseReportPhotoRequest({ scanId: "s1", variant: "thumb" })).toEqual({ scanId: "s1", variant: "thumb" });
    expect(parseReportPhotoRequest({ scanId: "s1", variant: "full" })).toEqual({ scanId: "s1", variant: "full" });
  });

  it("rejects bad scan IDs and variants", () => {
    for (const data of [null, {}, { scanId: "a/b" }, { scanId: "" }, { scanId: 3 }]) {
      expect(codeOf(() => parseScanReportRequest(data))).toBe("invalid-argument");
    }
    expect(codeOf(() => parseReportPhotoRequest({ scanId: "s1", variant: "original" }))).toBe("invalid-argument");
    expect(codeOf(() => parseReportPhotoRequest({ scanId: "s1" }))).toBe("invalid-argument");
  });
});

describe("parseUpdateScanReportRequest and planInvestigationChange (AC8)", () => {
  it("parses status and trimmed note", () => {
    expect(parseUpdateScanReportRequest({ scanId: "s1", status: "resolved", note: "  Done  " })).toEqual({
      scanId: "s1",
      status: "resolved",
      note: "Done",
    });
    expect(parseUpdateScanReportRequest({ scanId: "s1", note: "x" })).toEqual({ scanId: "s1", note: "x" });
  });

  it("rejects an unknown status, a long note, a non-string note, and an empty request", () => {
    expect(codeOf(() => parseUpdateScanReportRequest({ scanId: "s1", status: "closed" }))).toBe("invalid-argument");
    expect(codeOf(() => parseUpdateScanReportRequest({ scanId: "s1", note: "a".repeat(1001) }))).toBe("invalid-argument");
    expect(codeOf(() => parseUpdateScanReportRequest({ scanId: "s1", note: 1 }))).toBe("invalid-argument");
    expect(codeOf(() => parseUpdateScanReportRequest({ scanId: "s1" }))).toBe("invalid-argument");
    expect(codeOf(() => parseUpdateScanReportRequest({ scanId: "s1", note: "   " }))).toBe("invalid-argument");
    expect(parseUpdateScanReportRequest({ scanId: "s1", note: "a".repeat(1000) }).note).toHaveLength(1000);
  });

  it.each([
    ["new", "investigating", undefined],
    ["new", "resolved", "Closed"],
    ["investigating", "resolved", "Closed"],
    ["resolved", "investigating", undefined],
  ] as const)("allows %s → %s", (from, to, note) => {
    expect(planInvestigationChange(from, { status: to, note })).toEqual({ from, to, text: note ?? "" });
  });

  it("resolving needs a note", () => {
    expect(messageOf(() => planInvestigationChange("new", { status: "resolved" }))).toBe(REPORT_INPUT_MESSAGES.updateResolveNote);
    expect(codeOf(() => planInvestigationChange("investigating", { status: "resolved" }))).toBe("invalid-argument");
  });

  it("rejects moves back to new and investigating → investigating without a note", () => {
    expect(codeOf(() => planInvestigationChange("investigating", { status: "new" }))).toBe("invalid-argument");
    expect(codeOf(() => planInvestigationChange("resolved", { status: "new", note: "x" }))).toBe("invalid-argument");
    expect(codeOf(() => planInvestigationChange("investigating", { status: "investigating" }))).toBe("invalid-argument");
  });

  it("a same-status call (or none) with a note is a note-only entry", () => {
    expect(planInvestigationChange("investigating", { status: "investigating", note: "Called" })).toEqual({ from: null, to: null, text: "Called" });
    expect(planInvestigationChange("resolved", { note: "Follow-up" })).toEqual({ from: null, to: null, text: "Follow-up" });
  });
});

const vendorDoc: VendorDoc = {
  id: "CEB-VND-2026-0418",
  fullName: "VENDOR, TEST A",
  fullNameKey: "vendor, test a",
  associationCode: "TVA",
  associationName: "TEST VENDORS ASSOCIATION",
  businessType: "DRY GOODS",
  businessAddress: "TEST STREET",
  contactNumber: "09170005001",
  sex: "F",
  birthDate: "1980-01-31",
  civilStatus: null,
  birthPlace: null,
  residentialAddress: "TEST ROAD",
  registeredBarangay: null,
  emergencyContactName: "TEST CONTACT",
  emergencyContactAddress: "TEST ADDRESS",
  emergencyContactNumber: "09170005002",
  expiryDate: "2027-11-24",
  photoPath: "vendor-photos/CEB-VND-2026-0418/a.jpg",
  issuedAt: ts("2026-01-01T00:00:00Z"),
  issuedBy: "u1",
  source: "manual",
  status: "active",
  qrToken: "CP1.secret.token",
};

describe("DTO mappers (AC3, AC5, AC6)", () => {
  const names = new Map([
    ["insp1", "Ana Test"],
    ["off1", "Ben Officer"],
  ]);
  const vendors = new Map([[vendorDoc.id, toReportVendor(vendorDoc)]]);
  const legacy: ReportScan = {
    tokenId: vendorDoc.id,
    status: "mismatch",
    scannedBy: "insp1",
    at: ts("2026-12-08T01:00:00Z"),
    action: "reported",
    actionBy: "insp1",
    actionAt: ts("2026-12-08T01:01:00Z"),
  };
  const full: ReportScan = {
    tokenId: null,
    printedId: "CEB-VND-2026-0999",
    status: "tampered",
    method: "qr",
    fieldChecks: [{ field: "fullName", status: "mismatch" }],
    scannedBy: "insp1",
    at: ts("2026-12-08T02:00:00Z"),
    action: "reported",
    actionBy: "insp1",
    actionAt: ts("2026-12-08T02:05:00Z"),
    reportPhotoPath: "scan-reports/s2/abc.jpg",
    reportNote: "x".repeat(300),
    reportLocation: { lat: 10.29361, lng: 123.90245, accuracyM: 12 },
    investigation: { status: "investigating", updatedAt: ts("2026-12-08T03:00:00Z"), updatedBy: "off1" },
  };

  it("isReport only for reported scans", () => {
    expect(isReport(legacy)).toBe(true);
    expect(isReport({ ...legacy, action: "inspected" } as unknown as ScanDoc)).toBe(false);
    expect(isReport(null)).toBe(false);
  });

  it("summary of a legacy report: new, no photo/location/note, vendor name and reporter joined", () => {
    expect(toSummaryDto("s1", legacy, names, vendors)).toEqual({
      scanId: "s1",
      scannedAt: "2026-12-08T01:00:00.000Z",
      reportedAt: "2026-12-08T01:01:00.000Z",
      status: "mismatch",
      checkedId: vendorDoc.id,
      printedId: null,
      vendorName: "VENDOR, TEST A",
      reporter: { uid: "insp1", name: "Ana Test" },
      notePreview: null,
      hasPhoto: false,
      hasLocation: false,
      investigationStatus: "new",
    });
  });

  it("summary falls back to printedId and has no vendor for a tampered QR; note preview is 140 characters", () => {
    const dto = toSummaryDto("s2", full, new Map(), vendors);
    expect(dto).toMatchObject({ checkedId: "CEB-VND-2026-0999", vendorName: null, hasPhoto: true, hasLocation: true, investigationStatus: "investigating" });
    expect(dto.notePreview).toHaveLength(140);
    expect(dto.reporter).toEqual({ uid: "insp1", name: "" });
  });

  it("detail: legacy defaults, notes newest first, names joined", () => {
    const notes: InvestigationNoteDoc[] = [
      { by: "off1", at: ts("2026-12-08T03:00:00Z"), text: "", from: "new", to: "investigating" },
      { by: "off1", at: ts("2026-12-08T04:00:00Z"), text: "Called the association", from: null, to: null },
    ];
    const legacyDetail = toDetailDto("s1", legacy, [], names, vendors);
    expect(legacyDetail).toMatchObject({
      method: "qr",
      note: null,
      location: null,
      fieldChecks: null,
      hasPhoto: false,
      investigation: { status: "new", updatedAt: null, updatedByName: null },
      notes: [],
      vendor: { id: vendorDoc.id, fullName: "VENDOR, TEST A", associationName: "TEST VENDORS ASSOCIATION", businessType: "DRY GOODS", expiryDate: "2027-11-24", status: "active" },
    });
    const detail = toDetailDto("s2", full, notes, names, vendors);
    expect(detail.notes.map((n) => n.text)).toEqual(["Called the association", ""]);
    expect(detail.notes[1]).toEqual({ at: "2026-12-08T03:00:00.000Z", byName: "Ben Officer", text: "", from: "new", to: "investigating" });
    expect(detail.investigation).toEqual({ status: "investigating", updatedAt: "2026-12-08T03:00:00.000Z", updatedByName: "Ben Officer" });
    expect(detail.location).toEqual({ lat: 10.29361, lng: 123.90245, accuracyM: 12 });
    expect(detail.fieldChecks).toEqual([{ field: "fullName", status: "mismatch" }]);
    expect(detail.note).toHaveLength(300);
  });

  it("never contains private vendor fields, the photo path or the QR token", () => {
    const json = JSON.stringify([toDetailDto("s2", { ...full, tokenId: vendorDoc.id }, [], names, vendors), toSummaryDto("s1", legacy, names, vendors)]);
    for (const key of [
      "birthDate",
      "businessAddress",
      "residentialAddress",
      "contactNumber",
      "emergencyContact",
      "qrToken",
      "reportPhotoPath",
      "photoPath",
      "scan-reports/",
      "CP1.secret",
    ]) {
      expect(json).not.toContain(key);
    }
  });
});

describe("toReportVendor locationVerified (ci-pending-status AC5)", () => {
  const verification = {
    method: "on-site" as const,
    byUid: "insp1",
    byName: "Test Inspector",
    at: ts("2026-12-14T02:00:00Z"),
    accuracyM: 12,
    photoPath: "ci-location-photos/CEB-VND-2026-0418/req1.jpg",
  };

  it("equals isLocationVerified(doc)", () => {
    const cases: VendorDoc[] = [
      vendorDoc,
      { ...vendorDoc, businessLocation: "10.293400,123.901200" },
      { ...vendorDoc, businessLocation: null, locationVerification: verification },
      { ...vendorDoc, businessLocation: "10.293400,123.901200", locationVerification: verification },
      { ...vendorDoc, status: "revoked", businessLocation: "10.293400,123.901200", locationVerification: verification },
    ];
    for (const doc of cases) {
      expect(toReportVendor(doc).locationVerified).toBe(isLocationVerified(doc));
    }
    expect(toReportVendor(cases[3]).locationVerified).toBe(true);
    expect(toReportVendor(cases[0]).locationVerified).toBe(false);
  });

  it("adds only the boolean (no pin, verifier or photo path)", () => {
    const json = JSON.stringify(
      toReportVendor({ ...vendorDoc, businessLocation: "10.293400,123.901200", locationVerification: verification }),
    );
    for (const needle of ["businessLocation", "locationVerification", "Test Inspector", "ci-location-photos", "10.2934"]) {
      expect(json).not.toContain(needle);
    }
  });
});

describe("report photo re-encoding (AC7)", () => {
  async function synthetic(width: number, height: number): Promise<Buffer> {
    return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 120, b: 200 } } })
      .jpeg()
      .withExif({ IFD0: { Copyright: "synthetic test", ImageDescription: "GPS test" } })
      .toBuffer();
  }
  const decode = (uri: string) => Buffer.from(uri.replace(/^data:image\/jpeg;base64,/, ""), "base64");

  it("thumb ≤ 240 px, full ≤ 1600 px, no EXIF/XMP, JPEG data URI", async () => {
    const original = await synthetic(3000, 2000);
    expect((await sharp(original).metadata()).exif).toBeDefined();
    for (const [variant, px] of [
      ["thumb", 240],
      ["full", 1600],
    ] as const) {
      const uri = await toReportPhoto(original, variant);
      expect(uri.startsWith("data:image/jpeg;base64,")).toBe(true);
      const meta = await sharp(decode(uri)).metadata();
      expect(meta.format).toBe("jpeg");
      expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBe(px);
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
    }
  });

  it("never enlarges a small photo", async () => {
    const meta = await sharp(decode(await toReportPhoto(await synthetic(100, 50), "full"))).metadata();
    expect([meta.width, meta.height]).toEqual([100, 50]);
  });

  it("isReportPhotoPathFor accepts only this scan's objects", () => {
    expect(isReportPhotoPathFor("s1", "scan-reports/s1/0b6f0c1e-7d0a-4a51-9c39-2f5d3c1b9e10.jpg")).toBe(true);
    expect(isReportPhotoPathFor("s1", "scan-reports/s2/a.jpg")).toBe(false);
    expect(isReportPhotoPathFor("s1", "scan-reports/s1/../x.jpg")).toBe(false);
    expect(isReportPhotoPathFor("s1", "vendor-photos/s1/a.jpg")).toBe(false);
  });

  it("reportPhotoFor: null without a photo, not-found for unreported, one audit entry with only scanId and uid for full views", async () => {
    const original = await synthetic(400, 300);
    const base = { tokenId: null, status: "tampered" as const, scannedBy: "insp1", at: ts("2026-12-08T00:00:00Z") };
    const logView = vi.fn();
    const download = vi.fn(async () => original);
    const sources = (scan: ScanDoc | null) => ({ loadScan: async () => scan, download, logView });

    expect(await reportPhotoFor({ scanId: "s1", variant: "full" }, "off1", sources({ ...base, action: "reported" }))).toEqual({ photo: null });
    await expect(reportPhotoFor({ scanId: "s1", variant: "full" }, "off1", sources(base))).rejects.toMatchObject({ code: "not-found" });
    await expect(reportPhotoFor({ scanId: "s1", variant: "full" }, "off1", sources(null))).rejects.toMatchObject({ code: "not-found" });

    const reported = { ...base, action: "reported" as const, reportPhotoPath: "scan-reports/s1/abc.jpg" };
    const thumb = await reportPhotoFor({ scanId: "s1", variant: "thumb" }, "off1", sources(reported));
    expect(thumb.photo?.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(logView).not.toHaveBeenCalled();
    await reportPhotoFor({ scanId: "s1", variant: "full" }, "off1", sources(reported));
    expect(logView).toHaveBeenCalledTimes(1);
    expect(logView).toHaveBeenCalledWith({ scanId: "s1", uid: "off1" });
    expect(download).toHaveBeenCalledWith("scan-reports/s1/abc.jpg");
  });

  it("reportPhotoFor: unavailable when the object cannot be read or decoded", async () => {
    const reported: ScanDoc = {
      tokenId: null,
      status: "tampered",
      scannedBy: "insp1",
      at: ts("2026-12-08T00:00:00Z"),
      action: "reported",
      reportPhotoPath: "scan-reports/s1/abc.jpg",
    };
    const logView = vi.fn();
    await expect(
      reportPhotoFor({ scanId: "s1", variant: "full" }, "off1", { loadScan: async () => reported, download: async () => Buffer.from("nope"), logView }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      reportPhotoFor({ scanId: "s1", variant: "thumb" }, "off1", {
        loadScan: async () => ({ ...reported, reportPhotoPath: "scan-reports/other/abc.jpg" }),
        download: async () => Buffer.alloc(0),
        logView,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(logView).not.toHaveBeenCalled();
  });
});
