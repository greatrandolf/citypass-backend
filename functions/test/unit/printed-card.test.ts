/** printed-id-match Amendment A: comparing OCR-read card details with the QR owner. Synthetic data only. */
import { generateKeyPairSync } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import {
  compareCard,
  hasMismatch,
  levenshtein,
  normalizeCardText,
  normalizeOcrVendorId,
  recordInitials,
  similarity,
  textMatches,
  textStatuses,
  type CardRecord,
  type PrintedCard,
} from "../../src/lib/printed-card.js";
import { buildKeyRing, loadSigningKey, signQrToken } from "../../src/lib/qr-token.js";
import type { VendorDoc } from "../../src/lib/types.js";
import {
  decidePass,
  parseVerifyPassRequest,
  PRINTED_CONFLICT_MESSAGE,
  PRINTED_EXPIRY_MESSAGE,
  PRINTED_SHAPE_MESSAGE,
  PRINTED_TEXT_MESSAGE,
} from "../../src/vendors/verify-pass.js";

const now = new Date("2026-11-25T03:00:00Z");
const QR_ID = "CEB-VND-2026-0418";
const OTHER_ID = "CEB-VND-2026-0135";

/**
 * CPU time in ms of the fastest of up to 5 runs (stops once under `limit`). CPU time leaves out waiting
 * for a core, so a busy machine does not fail the test; slow code still does.
 */
function fastestCpuMs(limit: number, run: () => void): number {
  let fastest = Infinity;
  for (let i = 0; i < 5 && fastest >= limit; i++) {
    const before = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(before);
    fastest = Math.min(fastest, (user + system) / 1000);
  }
  return fastest;
}

const { privateKey } = generateKeyPairSync("ed25519");
const key = loadSigningKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
const ring = buildKeyRing(key);

function vendor(patch: Partial<VendorDoc> = {}, exp = "2027-11-24"): VendorDoc {
  return {
    id: QR_ID,
    fullName: "TESTVENDOR, ALPHA B.",
    fullNameKey: "testvendor, alpha b.",
    associationCode: "TVA",
    associationName: "TEST VENDORS ASSOCIATION",
    businessType: "Dry goods",
    businessAddress: "TEST STREET",
    contactNumber: "09170000000",
    sex: "F",
    birthDate: "1980-01-31",
    civilStatus: null,
    birthPlace: null,
    residentialAddress: null,
    registeredBarangay: null,
    expiryDate: exp,
    photoPath: null,
    issuedAt: Timestamp.fromDate(now),
    issuedBy: "u1",
    source: "manual",
    status: "active",
    qrToken: signQrToken(key, { id: QR_ID, exp }, now),
    ...patch,
  };
}

/** The card as printed for `vendor()`, read cleanly. */
const CLEAN_CARD: PrintedCard = {
  vendorId: QR_ID,
  fullName: "TESTVENDOR, ALPHA B.",
  associationName: "TEST VENDORS ASSOCIATION",
  businessType: "DRY GOODS",
  expiryDate: "2027-11-24",
};

const decide = (doc: VendorDoc | null, printed: PrintedCard | string | null, token = vendor().qrToken!) =>
  decidePass(token, ring, async () => doc, now, printed);

function codeAndMessage(fn: () => unknown): { code?: string; message?: string } {
  try {
    fn();
    return {};
  } catch (error) {
    return { code: (error as { code?: string }).code, message: (error as Error).message };
  }
}

describe("normalizeOcrVendorId (mirrored in citypass/src/utils/card-ocr.ts)", () => {
  it.each([
    ["CEB-VND-2026-0418", QR_ID],
    ["  ceb-vnd-2026-0418 ", QR_ID],
    ["CEB - VND - 2026 - 0418", QR_ID],
    ["CEB-VND-2O26-O418", QR_ID],
    ["CEB-VND-2026-04l8", QR_ID],
    ["CEB-VND-2026-04I8", QR_ID],
    ["CEB-VND-2026-04|8", QR_ID],
    ["CEB-VND-2026-O13S", OTHER_ID],
    ["CEB-VND-2O26-0B18", "CEB-VND-2026-0818"],
  ])("%j → %j", (raw, expected) => {
    expect(normalizeOcrVendorId(raw)).toBe(expected);
  });

  it("swaps digits only in the year/sequence groups, never in CEB / VND", () => {
    expect(normalizeOcrVendorId("CEB-VND-2026-0418")).toBe(QR_ID);
    expect(normalizeOcrVendorId("C3B-VND-2026-0418")).toBe("C3B-VND-2026-0418");
    expect(normalizeOcrVendorId("CEB-VND-2026-04X8")).toBe("CEB-VND-2026-04X8");
    expect(normalizeOcrVendorId("not an id")).toBe("NOT AN ID");
  });
});

describe("text matching", () => {
  it("normalizes case and punctuation", () => {
    expect(normalizeCardText("  Testvendor,  Alpha B. ")).toBe("TESTVENDOR ALPHA B");
    expect(normalizeCardText("Dry-goods / sari-sari")).toBe("DRY GOODS SARI SARI");
  });

  it("levenshtein and similarity", () => {
    expect(levenshtein("KITTEN", "SITTING")).toBe(3);
    expect(levenshtein("", "ABC")).toBe(3);
    expect(similarity("", "")).toBe(1);
    expect(similarity("ABCD", "ABCE")).toBe(0.75);
  });

  it("small OCR typos match (≥ 0.85)", () => {
    expect(textMatches("TESTVENDOR, ALPHA B.", "TESTVENDOR, ALPHA B.")).toBe(true);
    expect(textMatches("TESTVEND0R, ALPHA B", "TESTVENDOR, ALPHA B.")).toBe(true);
    expect(textMatches("TEST VENDORS ASSOClATION", "TEST VENDORS ASSOCIATION")).toBe(true);
    expect(textMatches("DRY GOODS", "Dry goods")).toBe(true);
  });

  it("comma names match in any word order", () => {
    expect(textMatches("ALPHA B TESTVENDOR", "TESTVENDOR, ALPHA B.")).toBe(true);
  });

  it("different vendors' details do not match", () => {
    expect(textMatches("SAMPLEVENDOR, BRAVO C.", "TESTVENDOR, ALPHA B.")).toBe(false);
    expect(textMatches("SAMPLE SELLERS GUILD", "TEST VENDORS ASSOCIATION")).toBe(false);
    expect(textMatches("VEGETABLES", "Dry goods")).toBe(false);
    expect(textMatches("X", "")).toBe(false);
  });
});

describe("compareCard", () => {
  it("clean card: every field matches", () => {
    const checks = compareCard(CLEAN_CARD, vendor());
    expect(checks).toEqual([
      { field: "vendorId", status: "match" },
      { field: "fullName", status: "match" },
      { field: "associationName", status: "match" },
      { field: "businessType", status: "match" },
      { field: "expiryDate", status: "match" },
    ]);
    expect(hasMismatch(checks)).toBe(false);
  });

  it("fields not sent are unread", () => {
    const checks = compareCard({ vendorId: QR_ID, fullName: "TESTVENDOR ALPHA B" }, vendor());
    expect(checks.map((c) => c.status)).toEqual(["match", "match", "unread", "unread", "unread"]);
  });

  it("a different vendor's name, association, business type or expiry is a mismatch", () => {
    const checks = compareCard(
      { vendorId: QR_ID, fullName: "SAMPLEVENDOR, BRAVO C.", associationName: "SAMPLE SELLERS GUILD", businessType: "FISH", expiryDate: "2027-01-01" },
      vendor(),
    );
    expect(checks.map((c) => c.status)).toEqual(["match", "mismatch", "mismatch", "mismatch", "mismatch"]);
    expect(hasMismatch(checks)).toBe(true);
  });
});

describe("decidePass with card details", () => {
  it("all details match → the existing chain, with fieldChecks", async () => {
    const d = await decide(vendor(), CLEAN_CARD);
    expect(d.status).toBe("valid");
    expect(d.ownerStatus).toBeUndefined();
    expect(d.fieldChecks?.every((c) => c.status === "match")).toBe(true);
    const expired = vendor({}, "2026-11-24");
    expect((await decide(expired, { ...CLEAN_CARD, expiryDate: "2026-11-24" }, expired.qrToken!)).status).toBe("expired");
    const revoked = vendor({ status: "revoked" });
    const r = await decide(revoked, CLEAN_CARD, revoked.qrToken!);
    expect(r.status).toBe("revoked");
    expect(r.fieldChecks).toHaveLength(5);
  });

  it("a detail mismatch on the right vendor ID → id-mismatch with ownerStatus and fieldChecks", async () => {
    const d = await decide(vendor(), { ...CLEAN_CARD, fullName: "SAMPLEVENDOR, BRAVO C." });
    expect(d).toMatchObject({ status: "id-mismatch", tokenId: QR_ID, ownerStatus: "valid" });
    expect(d.fieldChecks?.find((c) => c.field === "fullName")?.status).toBe("mismatch");
    expect(d.fieldChecks?.find((c) => c.field === "vendorId")?.status).toBe("match");
  });

  it("a detail mismatch wins over revoked / stale (card does not belong to the QR)", async () => {
    const revoked = vendor({ status: "revoked" });
    const d = await decide(revoked, { ...CLEAN_CARD, businessType: "FISH" }, revoked.qrToken!);
    expect(d).toMatchObject({ status: "id-mismatch", ownerStatus: "revoked" });
  });

  it("a different printed vendor ID → id-mismatch (registered) or not-registered (no doc, no fieldChecks)", async () => {
    const d = await decide(vendor(), { ...CLEAN_CARD, vendorId: OTHER_ID });
    expect(d.status).toBe("id-mismatch");
    expect(d.fieldChecks?.[0]).toEqual({ field: "vendorId", status: "mismatch" });
    const missing = await decide(null, { ...CLEAN_CARD, vendorId: OTHER_ID });
    expect(missing).toEqual({ status: "not-registered", tokenId: QR_ID, vendor: null });
  });

  it("tampered ignores the card; unregistered QR with the same ID has no fieldChecks", async () => {
    expect(await decide(vendor(), CLEAN_CARD, "garbage")).toEqual({ status: "tampered", tokenId: null, vendor: null });
    expect(await decide(null, CLEAN_CARD)).toEqual({ status: "not-registered", tokenId: QR_ID, vendor: null });
  });

  it("small OCR typos still give valid", async () => {
    const d = await decide(vendor(), { ...CLEAN_CARD, fullName: "TESTVEND0R ALPHA B", associationName: "TEST VEND0RS ASS0CIATION" });
    expect(d.status).toBe("valid");
  });

  it("a typed printed ID (string) or nothing gives no fieldChecks (as before)", async () => {
    expect((await decide(vendor(), QR_ID)).fieldChecks).toBeUndefined();
    expect((await decide(vendor(), null)).fieldChecks).toBeUndefined();
    expect((await decide(vendor(), QR_ID)).status).toBe("valid");
  });
});

describe("parseVerifyPassRequest with printed", () => {
  it("parses and normalizes the card; blank or null fields are unread", () => {
    expect(
      parseVerifyPassRequest({
        token: "t",
        printed: { vendorId: " ceb-vnd-2O26-0418 ", fullName: " TESTVENDOR, ALPHA B. ", associationName: "  ", businessType: null, expiryDate: "2027-11-24" },
      }),
    ).toEqual({
      token: "t",
      printedId: QR_ID,
      printed: { vendorId: QR_ID, fullName: "TESTVENDOR, ALPHA B.", expiryDate: "2027-11-24" },
    });
  });

  it("printedId alone stays the typed flow (no printed); equal printedId + printed is accepted", () => {
    expect(parseVerifyPassRequest({ token: "t", printedId: QR_ID })).toEqual({ token: "t", printedId: QR_ID, printed: null });
    expect(parseVerifyPassRequest({ token: "t", printedId: QR_ID, printed: { vendorId: QR_ID } }).printed).toEqual({ vendorId: QR_ID });
  });

  it.each([
    [{ printed: "CEB-VND-2026-0418" }, PRINTED_SHAPE_MESSAGE],
    [{ printed: {} }, PRINTED_SHAPE_MESSAGE],
    [{ printed: { vendorId: "CEB-VND-2026-0000" } }, PRINTED_SHAPE_MESSAGE],
    [{ printed: { vendorId: QR_ID, fullName: "A".repeat(201) } }, PRINTED_TEXT_MESSAGE],
    [{ printed: { vendorId: QR_ID, associationName: 7 } }, PRINTED_TEXT_MESSAGE],
    [{ printed: { vendorId: QR_ID, businessType: ["x"] } }, PRINTED_TEXT_MESSAGE],
    [{ printed: { vendorId: QR_ID, expiryDate: "Nov 24, 2027" } }, PRINTED_EXPIRY_MESSAGE],
    [{ printed: { vendorId: QR_ID, expiryDate: "2027-02-30" } }, PRINTED_EXPIRY_MESSAGE],
    [{ printed: { vendorId: QR_ID, expiryDate: "A".repeat(201) } }, PRINTED_TEXT_MESSAGE],
    [{ printedId: OTHER_ID, printed: { vendorId: QR_ID } }, PRINTED_CONFLICT_MESSAGE],
  ])("rejects %j with invalid-argument", (extra, message) => {
    expect(codeAndMessage(() => parseVerifyPassRequest({ token: "t", ...extra }))).toEqual({ code: "invalid-argument", message });
  });

  it("200 characters is still accepted", () => {
    expect(parseVerifyPassRequest({ token: "t", printed: { vendorId: QR_ID, fullName: "A".repeat(200) } }).printed?.fullName).toHaveLength(200);
  });
});

describe("accented letters (regression: OCR reads Ñ as N)", () => {
  it("folds accents before comparing", () => {
    expect(normalizeCardText("Sampleña Testér Association")).toBe("SAMPLENA TESTER ASSOCIATION");
    expect(textMatches("SAMPLENA UNITED TEST VENDORS ASSOCIATION", "Sampleña United Test Vendors Association")).toBe(true);
  });
});

describe("compareCard: words moved across the name / association / business type boundary (regression: wrapped name)", () => {
  /** Synthetic record shaped like the reported card: a name printed on two lines, a wrapping association. */
  const WRAPPED: CardRecord = {
    id: "CEB-VND-2026-0069",
    fullName: "MARIA VICTORIA F. GALLARDO",
    associationName: "OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION",
    businessType: "BANANA CUE",
    expiryDate: "2027-11-24",
  };
  const read = (patch: Partial<PrintedCard>): PrintedCard => ({
    vendorId: WRAPPED.id,
    fullName: "MARIA VICTORIA F.",
    associationName: "GALLARDO OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION",
    businessType: "BANANA CUE",
    expiryDate: "2027-11-24",
    ...patch,
  });
  const statuses = (card: PrintedCard, record: CardRecord = WRAPPED) => compareCard(card, record).map((c) => c.status);
  const ALL_MATCH = ["match", "match", "match", "match", "match"];

  it("the name's second line read with the association → every field matches", () => {
    expect(compareCard(read({}), WRAPPED)).toEqual([
      { field: "vendorId", status: "match" },
      { field: "fullName", status: "match" },
      { field: "associationName", status: "match" },
      { field: "businessType", status: "match" },
      { field: "expiryDate", status: "match" },
    ]);
  });

  it("the association's last word read with the business type → matches", () => {
    expect(
      statuses(read({ fullName: "MARIA VICTORIA F. GALLARDO", associationName: "OSMENA SANCIANGKO UNITED VENDORS", businessType: "ASSOCIATION BANANA CUE" })),
    ).toEqual(ALL_MATCH);
  });

  it("both boundaries off at once, with small OCR typos → matches", () => {
    expect(
      statuses(read({ fullName: "MARIA VICT0RIA F.", associationName: "GALLARDO OSMENA SANCIANGK0 UNITED VENDORS", businessType: "ASSOClATION BANANA CUE" })),
    ).toEqual(ALL_MATCH);
  });

  it("a surname-first record still matches a wrapped given-first card", () => {
    expect(statuses(read({}), { ...WRAPPED, fullName: "GALLARDO, MARIA VICTORIA F." })).toEqual(ALL_MATCH);
  });

  it("an unread business type stays unread; the name and association are re-split", () => {
    expect(statuses(read({ businessType: undefined }))).toEqual(["match", "match", "match", "unread", "match"]);
  });

  it("a different surname moved into the association is still a name mismatch", () => {
    const checks = compareCard(read({ associationName: "SANTOS OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION" }), WRAPPED);
    expect(checks.map((c) => c.status)).toEqual(["match", "mismatch", "match", "match", "match"]);
    expect(hasMismatch(checks)).toBe(true);
  });

  it("a missing surname is a name mismatch", () => {
    expect(statuses(read({ associationName: "OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION" }))).toEqual([
      "match",
      "mismatch",
      "match",
      "match",
      "match",
    ]);
  });

  it("a different association with the wrapped name is still an association mismatch", () => {
    const checks = compareCard(read({ associationName: "GALLARDO SAMPLE SELLERS GUILD" }), WRAPPED);
    expect(checks.map((c) => c.status)).toEqual(["match", "match", "mismatch", "match", "match"]);
    expect(hasMismatch(checks)).toBe(true);
  });

  it("a different business type with a moved association word is still a business type mismatch", () => {
    const checks = compareCard(
      read({ fullName: "MARIA VICTORIA F. GALLARDO", associationName: "OSMENA SANCIANGKO UNITED VENDORS", businessType: "ASSOCIATION FISH" }),
      WRAPPED,
    );
    expect(checks.map((c) => c.status)).toEqual(["match", "match", "match", "mismatch", "match"]);
  });

  it("another vendor's whole card does not match however it is split", () => {
    expect(statuses(read({ fullName: "SAMPLEVENDOR, BRAVO C.", associationName: "SAMPLE SELLERS GUILD", businessType: "FISH" }))).toEqual([
      "match",
      "mismatch",
      "mismatch",
      "mismatch",
      "match",
    ]);
  });

  // Security (review cycle 1): a re-split may only move words that belong to the record field they
  // move into. Each case below was rejected by the per-field check and must stay rejected.
  it("an extra word printed before the business type is not hidden in the association", () => {
    const checks = compareCard(read({ fullName: WRAPPED.fullName, associationName: WRAPPED.associationName, businessType: "FISH BANANA CUE" }), WRAPPED);
    expect(checks.map((c) => c.status)).toEqual(["match", "match", "match", "mismatch", "match"]);
  });

  it("a junk word before the business type is still a business type mismatch", () => {
    expect(statuses(read({ businessType: "XY BANANA CUE" }))).toEqual(["match", "match", "match", "mismatch", "match"]);
  });

  it("a junk word before a short association is not hidden in the name", () => {
    const record = { ...WRAPPED, associationName: "SAMPLE GUILD" };
    const card = read({ fullName: WRAPPED.fullName, associationName: "QZ SAMPLE GUILD" });
    expect(statuses(card, record)).toEqual(["match", "match", "mismatch", "match", "match"]);
    // Also with the wrapped name moved at the same time.
    expect(statuses(read({ associationName: "GALLARDO QZ SAMPLE GUILD" }), record)).toEqual(["match", "match", "mismatch", "match", "match"]);
  });

  it.each(["FISH", "FRUITS"])("a business type %j printed for a record without one is a mismatch", (businessType) => {
    const record = { ...WRAPPED, businessType: undefined };
    expect(statuses(read({ fullName: WRAPPED.fullName, associationName: WRAPPED.associationName, businessType }), record)).toEqual([
      "match",
      "match",
      "match",
      "mismatch",
      "match",
    ]);
  });

  it("an association printed for a record without one is a mismatch", () => {
    const record = { ...WRAPPED, associationName: undefined };
    expect(statuses(read({ fullName: WRAPPED.fullName, associationName: "UVA", businessType: "BANANA CUE" }), record)).toEqual([
      "match",
      "match",
      "mismatch",
      "match",
      "match",
    ]);
  });

  it("a record word moved across a boundary twice (duplicated) is not absorbed", () => {
    expect(statuses(read({ fullName: "MARIA VICTORIA F.", associationName: "F. GALLARDO OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION" }))).toEqual([
      "match",
      "mismatch",
      "mismatch",
      "match",
      "match",
    ]);
  });

  it("a long record is compared within bounded time", () => {
    const words = (n: number, len: number) => Array.from({ length: n }, () => "A".repeat(len)).join(" ");
    const record = { ...WRAPPED, fullName: "B".repeat(200), associationName: "C".repeat(200), businessType: "D".repeat(200) };
    const compare = () =>
      compareCard(read({ fullName: words(13, 14), associationName: words(13, 14), businessType: words(14, 13) }), record);
    expect(fastestCpuMs(100, compare)).toBeLessThan(100);
    expect(hasMismatch(compare())).toBe(true);
  });

  it("an over-long read is not re-split (bounded work) and keeps the per-field result", () => {
    const long = Array.from({ length: 60 }, () => "AB").join(" ");
    expect(statuses(read({ associationName: long }))).toEqual(["match", "mismatch", "mismatch", "match", "match"]);
  });
});

describe("decidePass with a wrapped name (regression)", () => {
  it("the name's second line read with the association is valid, not id-mismatch; another surname is id-mismatch", async () => {
    const doc = vendor({ fullName: "TESTVENDOR ALPHA B. SAMPLECRUZ" });
    const card = { ...CLEAN_CARD, fullName: "TESTVENDOR ALPHA B.", associationName: "SAMPLECRUZ TEST VENDORS ASSOCIATION" };
    const d = await decide(doc, card, doc.qrToken!);
    expect(d.status).toBe("valid");
    expect(d.fieldChecks?.every((c) => c.status === "match")).toBe(true);
    const extra = await decide(doc, { ...card, businessType: "FISH DRY GOODS" }, doc.qrToken!);
    expect(extra.status).toBe("id-mismatch");
    expect(extra.fieldChecks?.find((c) => c.field === "businessType")?.status).toBe("mismatch");
    const other = await decide(doc, { ...card, associationName: "OTHERSURNAME TEST VENDORS ASSOCIATION" }, doc.qrToken!);
    expect(other.status).toBe("id-mismatch");
    expect(other.fieldChecks?.find((c) => c.field === "fullName")?.status).toBe("mismatch");
  });
});

/**
 * scan-report-photo Part 1 (server mirror): APKs already in the field may send the photo-box
 * initials ("JJ") as the name and shift the other fields. JOEL JELMANI is the user's reported card
 * text, used only as a fixture.
 */
describe("compareCard: the record's photo-box initials are ignored (scan-report-photo AC4)", () => {
  const JOEL: CardRecord = {
    id: OTHER_ID,
    fullName: "JOEL JELMANI",
    associationName: "PLAZA SUGBO VENDORS ASSOCIATION",
    businessType: "PEARL",
    expiryDate: "2027-11-27",
  };
  const textStatusesOf = (card: PrintedCard, record: CardRecord = JOEL) =>
    compareCard(card, record)
      .filter((c) => c.field === "fullName" || c.field === "associationName" || c.field === "businessType")
      .map((c) => c.status);

  it("recordInitials follows the portal rule; a one-word name has none", () => {
    expect(recordInitials("JOEL JELMANI")).toBe("JJ");
    expect(recordInitials("Juan Dela Cruz")).toBe("JC");
    expect(recordInitials("MADONNA")).toBe("");
  });

  it("the old-APK shifted payload (name = \"JJ\") matches every text field", () => {
    const card: PrintedCard = {
      vendorId: OTHER_ID,
      fullName: "JJ",
      associationName: "JOEL JELMANI PLAZA SUGBO VENDORS ASSOCIATION",
      businessType: "PEARL",
      expiryDate: "2027-11-27",
    };
    expect(compareCard(card, JOEL).map((c) => c.status)).toEqual(["match", "match", "match", "match", "match"]);
  });

  it("\"JJ JOEL JELMANI\" as the name matches", () => {
    expect(
      textStatusesOf({
        vendorId: OTHER_ID,
        fullName: "JJ JOEL JELMANI",
        associationName: "PLAZA SUGBO VENDORS ASSOCIATION",
        businessType: "PEARL",
      }),
    ).toEqual(["match", "match", "match"]);
  });

  it("another vendor's name still mismatches, even with that card's own initials printed", () => {
    const card: PrintedCard = {
      vendorId: OTHER_ID,
      fullName: "AB",
      associationName: "ALPHA BRAVO PLAZA SUGBO VENDORS ASSOCIATION",
      businessType: "PEARL",
    };
    expect(textStatusesOf(card)[0]).toBe("mismatch");
    expect(hasMismatch(compareCard(card, JOEL))).toBe(true);
    expect(textStatusesOf({ ...card, fullName: "ALPHA BRAVO", associationName: "PLAZA SUGBO VENDORS ASSOCIATION" })[0]).toBe(
      "mismatch",
    );
  });

  it("a one-word record name strips nothing", () => {
    const record: CardRecord = { ...JOEL, fullName: "MADONNA" };
    expect(textStatusesOf({ vendorId: OTHER_ID, fullName: "MM", associationName: "MADONNA PLAZA SUGBO VENDORS ASSOCIATION" }, record)[0]).toBe(
      "mismatch",
    );
    expect(textStatusesOf({ vendorId: OTHER_ID, fullName: "MADONNA", associationName: "PLAZA SUGBO VENDORS ASSOCIATION" }, record)).toEqual([
      "match",
      "match",
      "unread",
    ]);
  });

  // Fix cycle 1, D1 (server side): the re-split moves words across fields, so a record word equal
  // to the initials is kept wherever it was printed, not only in its own record field.
  it("a name suffix equal to the initials (\"ISIDRO SANTOS II\") read in the association's line is kept", () => {
    const record: CardRecord = { ...JOEL, fullName: "ISIDRO SANTOS II", businessType: "VEGETABLES" };
    expect(recordInitials(record.fullName)).toBe("II");
    expect(
      textStatusesOf(
        { vendorId: OTHER_ID, fullName: "ISIDRO SANTOS", associationName: "II PLAZA SUGBO VENDORS ASSOCIATION", businessType: "VEGETABLES" },
        record,
      ),
    ).toEqual(["match", "match", "match"]);
  });

  it("a \"JR\" suffix with business type \"RICE\" matches (the app keeps it; the server strips only \"JJ\")", () => {
    const record: CardRecord = { ...JOEL, fullName: "JUAN DELA CRUZ JR", businessType: "RICE" };
    const base = { vendorId: OTHER_ID, associationName: "PLAZA SUGBO VENDORS ASSOCIATION", businessType: "RICE" };
    expect(textStatusesOf({ ...base, fullName: "JUAN DELA CRUZ JR" }, record)).toEqual(["match", "match", "match"]);
    expect(textStatusesOf({ ...base, fullName: "JJ JUAN DELA CRUZ JR" }, record)).toEqual(["match", "match", "match"]);
    expect(
      textStatusesOf({ ...base, fullName: "JUAN DELA CRUZ", associationName: "JR PLAZA SUGBO VENDORS ASSOCIATION" }, record),
    ).toEqual(["match", "match", "match"]);
    expect(textStatusesOf({ ...base, fullName: "JUAN DELA CRUZ" }, record)[0]).toBe("mismatch");
  });

  // Fix cycle 2, D7: the app now keeps a generational suffix line after the name. These are the exact
  // payloads it sends; the server decides from the record whether "JR" was the photo box or the suffix.
  describe("a kept \"JR\" after the name (app payloads)", () => {
    const ASSOC = "PLAZA SUGBO VENDORS ASSOCIATION";
    const payloads: [string, PrintedCard][] = [
      ["in the name block", { vendorId: OTHER_ID, fullName: "JUAN REYES JR", associationName: ASSOC, businessType: "RICE" }],
      ["at the association's start", { vendorId: OTHER_ID, fullName: "JUAN REYES", associationName: `JR ${ASSOC}`, businessType: "RICE" }],
      ["as the business type", { vendorId: OTHER_ID, fullName: "JUAN REYES", associationName: `${ASSOC} RICE`, businessType: "JR" }],
    ];

    it.each(payloads)("photo box of \"JUAN REYES\" (record lacks JR), %s: stripped, every field matches", (_, card) => {
      const record: CardRecord = { ...JOEL, fullName: "JUAN REYES", businessType: "RICE" };
      expect(textStatusesOf(card, record)).toEqual(["match", "match", "match"]);
    });

    it.each(payloads.slice(0, 2))("real suffix of \"JUAN REYES JR\", %s: kept, every field matches", (_, card) => {
      const record: CardRecord = { ...JOEL, fullName: "JUAN REYES JR", businessType: "RICE" };
      expect(textStatusesOf(card, record)).toEqual(["match", "match", "match"]);
    });

    it("\"SANTIAGO RAMOS SR\" with its suffix read matches; the suffix missing still mismatches", () => {
      const record: CardRecord = { ...JOEL, fullName: "SANTIAGO RAMOS SR", businessType: "RICE" };
      const base = { vendorId: OTHER_ID, associationName: ASSOC, businessType: "RICE" };
      expect(textStatusesOf({ ...base, fullName: "SANTIAGO RAMOS SR" }, record)).toEqual(["match", "match", "match"]);
      expect(textStatusesOf({ ...base, fullName: "SANTIAGO RAMOS" }, record)[0]).toBe("mismatch");
    });
  });

  it("a word that is itself a word of the record field is kept", () => {
    const record: CardRecord = { ...JOEL, businessType: "JJ SNACKS" };
    expect(
      textStatusesOf({ vendorId: OTHER_ID, fullName: "JOEL JELMANI", associationName: "PLAZA SUGBO VENDORS ASSOCIATION", businessType: "JJ SNACKS" }, record),
    ).toEqual(["match", "match", "match"]);
  });
});

/** verifier-any-field-match: words of the record match whatever slot OCR read them into. Synthetic data only. */
describe("compareCard: the owner's words match in any text slot (verifier-any-field-match)", () => {
  const NAME = "MARIA VICTORIA F. GALLARDO";
  const ASSOC = "OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION";
  const BUSINESS = "BANANA CUE";
  const RECORD: CardRecord = {
    id: "CEB-VND-2026-0069",
    fullName: NAME,
    associationName: ASSOC,
    businessType: BUSINESS,
    expiryDate: "2027-11-24",
  };
  type Slots = [name: string | undefined, association: string | undefined, business: string | undefined];
  const named = (fullName: string): CardRecord => ({ ...RECORD, fullName });
  const card = ([fullName, associationName, businessType]: Slots): PrintedCard => ({
    vendorId: RECORD.id,
    fullName,
    associationName,
    businessType,
    expiryDate: RECORD.expiryDate,
  });
  const text = (slots: Slots, record: CardRecord = RECORD) =>
    compareCard(card(slots), record)
      .slice(1, 4)
      .map((c) => c.status);

  const M = "match";
  const X = "mismatch";
  const U = "unread";

  type Case = [label: string, slots: Slots, expected: string[] | null, record?: CardRecord];

  const accepted: Case[] = [
    // Words in another slot (a-d)
    ["a: name in the association slot", [BUSINESS, `${NAME} ${ASSOC}`, undefined], [M, M, U]],
    ["a: name and association swapped (accepted trade-off)", [ASSOC, NAME, BUSINESS], [M, M, M]],
    ["b: surname read after the association", ["MARIA VICTORIA F.", `${ASSOC} GALLARDO`, BUSINESS], [M, M, M]],
    ["c: name wrapped over three slots", ["MARIA", `VICTORIA F. ${ASSOC}`, `GALLARDO ${BUSINESS}`], [M, M, M]],
    ["d: business type in the name slot", [`${BUSINESS} ${NAME}`, ASSOC, undefined], [M, M, U]],
    // Typos (e-g)
    ["e: typos in long words, in the wrong slot", [BUSINESS, "MARIA VICT0RIA F. GALLARDO OSMENA SANCIANGK0 UNITED VENDORS ASSOClATION", undefined], [M, M, U]],
    ["f: one typo in a 4-letter word", ["JUAN DELA CRUS", ASSOC, BUSINESS], [M, M, M], named("JUAN DELA CRUZ")],
    ["f: one typo in a 4-letter word, in the wrong slot", [BUSINESS, `JUAN DELA CRUS ${ASSOC}`, undefined], [M, M, U], named("JUAN DELA CRUZ")],
    // Joined and split words (h-k)
    ["h: two words read as one", ["JUAN DELACRUZ", ASSOC, BUSINESS], [M, M, M], named("JUAN DELA CRUZ")],
    ["h: two words read as one, with a typo", ["JUAN DELACRUS", ASSOC, BUSINESS], [M, M, M], named("JUAN DELA CRUZ")],
    ["h: two words read as one, in the wrong slot", [BUSINESS, `JUAN DELACRUZ ${ASSOC}`, undefined], [M, M, U], named("JUAN DELA CRUZ")],
    ["i: one word read as two", ["JUAN DELA CRUZ", ASSOC, BUSINESS], [M, M, M], named("JUAN DELACRUZ")],
    ["i: one word read as two, with a typo", ["JUAN DELA CRUS", ASSOC, BUSINESS], [M, M, M], named("JUAN DELACRUZ")],
    ["j: an initial joined to the surname", ["MARIA VICTORIA FGALLARDO", ASSOC, BUSINESS], [M, M, M]],
    ["k: three words read as one", ["JUAN DELACRUZ", ASSOC, BUSINESS], [M, M, M], named("JUAN DE LA CRUZ")],
    ["k: three words read as one, with a typo, in the wrong slot", [BUSINESS, `JUAN DELACRUS ${ASSOC}`, undefined], [M, M, U], named("JUAN DE LA CRUZ")],
    ["k: one word read as three", ["JUAN DE LA CRUZ", ASSOC, BUSINESS], [M, M, M], named("JUAN DELACRUZ")],
    // Unread fields and records without an association (q, r)
    ["q: business type unread", [NAME, ASSOC, undefined], [M, M, U]],
    ["q: only the association read, with business words", [undefined, `${ASSOC} ${BUSINESS}`, undefined], [U, M, U]],
    ["q: nothing read", [undefined, undefined, undefined], [U, U, U]],
    ["r: surname in the slot of an association the record lacks", ["MARIA VICTORIA F.", "GALLARDO", BUSINESS], [M, M, M], { ...RECORD, associationName: undefined }],
  ];

  it.each(accepted)("%s → accepted", (_, slots, expected, record) => {
    expect(text(slots, record)).toEqual(expected);
    expect(hasMismatch(compareCard(card(slots), record ?? RECORD))).toBe(false);
  });

  // D5: the word check fails, but the per-field tolerance accepts the reading, as before this feature.
  const tolerated: Case[] = [
    ["f: two edits in a 4-letter word", ["JAUN DELA CRUZ", ASSOC, BUSINESS], [M, M, M], named("JUAN DELA CRUZ")],
    ["g: one typo in a 3-letter word", [NAME, ASSOC, "BANANA CUF"], [M, M, M]],
    ["j: missing initial", ["MARIA VICTORIA GALLARDO", ASSOC, BUSINESS], [M, M, M]],
    ["j: junk letter for the initial", ["MARIA VICTORIA X GALLARDO", ASSOC, BUSINESS], [M, M, M]],
    ["j: missing particle before a long surname", ["JUAN GUZMANVILLAREAL", ASSOC, BUSINESS], [M, M, M], named("JUAN DE GUZMANVILLAREAL")],
    ["m: a different middle initial", ["MARIA VICTORIA G. GALLARDO", ASSOC, BUSINESS], [M, M, M]],
    ["p: extra junk letter", [NAME, `${ASSOC} X`, BUSINESS], [M, M, M]],
    ["p: extra junk word", [NAME, `${ASSOC} QZQZ`, BUSINESS], [M, M, M]],
    ["q: only the association read, with a foreign word", [undefined, `${ASSOC} QZQZ`, undefined], [U, M, U]],
  ];

  it.each(tolerated)("%s → still accepted by the per-field comparison", (_, slots, expected, record) => {
    expect(text(slots, record)).toEqual(expected);
  });

  // `null` = only that a read field mismatches is fixed, not which one.
  const rejected: Case[] = [
    ["d: business type read twice", [`${BUSINESS} ${NAME}`, ASSOC, BUSINESS], null],
    ["k: words joined across two fields", ["MARIA VICTORIA F.", "GALLARDOOSMENA SANCIANGKO UNITED VENDORS ASSOCIATION", BUSINESS], null],
    ["k: four words read as one", ["JUANDELACRUZ", ASSOC, BUSINESS], [X, M, M], named("JUAN DE LA CRUZ")],
    ["l: a different word of the same length", ["JUAN REYNA", ASSOC, BUSINESS], [X, M, M], named("JUAN REYES")],
    ["n: another vendor's name", ["SAMPLEVENDOR, BRAVO C.", ASSOC, BUSINESS], [X, M, M]],
    ["n: another vendor's name in the association slot", [BUSINESS, `SAMPLEVENDOR BRAVO C. ${ASSOC}`, undefined], null],
    ["o: missing association word", [NAME, "OSMENA SANCIANGKO VENDORS ASSOCIATION", BUSINESS], [M, X, M]],
    ["q: surname missing, business type unread", ["MARIA VICTORIA F.", ASSOC, undefined], [X, M, U]],
    // The name is in the wrong slot, so only the word check could accept these: they pin its limits.
    ["f: wrong slot, two edits in a 4-letter word", [BUSINESS, `JAUN DELA CRUZ ${ASSOC}`, undefined], null, named("JUAN DELA CRUZ")],
    ["g: wrong slot, one typo in a 3-letter word", ["BANANA CUF", `${NAME} ${ASSOC}`, undefined], null],
    ["j: wrong slot, missing initial", [BUSINESS, `MARIA VICTORIA GALLARDO ${ASSOC}`, undefined], null],
    ["j: wrong slot, junk letter before the surname", [BUSINESS, `MARIA VICTORIA F. X GALLARDO ${ASSOC}`, undefined], null],
    ["j: wrong slot, missing particle before a long surname", [BUSINESS, `JUAN GUZMANVILLAREAL ${ASSOC}`, undefined], null, named("JUAN DE GUZMANVILLAREAL")],
    ["j: wrong slot, an initial joined to the surname, with a typo (D2 guard)", [BUSINESS, `MARIA VICTORIA FGALLARD0 ${ASSOC}`, undefined], null],
    ["k: wrong slot, four words read as one", [BUSINESS, `JUANDELACRUZ ${ASSOC}`, undefined], null, named("JUAN DE LA CRUZ")],
    ["m: wrong slot, a different middle initial", [BUSINESS, `MARIA VICTORIA G. GALLARDO ${ASSOC}`, undefined], null],
    ["p: wrong slot, extra junk word", [BUSINESS, `${NAME} ${ASSOC} QZQZ`, undefined], null],
  ];

  it.each(rejected)("%s → rejected", (_, slots, expected, record) => {
    const statuses = text(slots, record);
    if (expected) expect(statuses).toEqual(expected);
    expect(statuses).toContain("mismatch");
  });

  it("u: a text field that the per-field comparison matches is never a mismatch (a card that passed still passes)", () => {
    const readings: [Slots, CardRecord][] = [...accepted, ...tolerated, ...rejected].map(([, slots, , record]) => [slots, record ?? RECORD]);
    // Every clean card with one word dropped, doubled or moved to another slot, or one character misread.
    for (const record of [RECORD, named("JUAN DE LA CRUZ"), named("GALLARDO, MARIA VICTORIA F."), { ...RECORD, associationName: undefined }]) {
      const clean = [record.fullName, record.associationName ?? "", record.businessType ?? ""];
      clean.forEach((value, slot) => {
        const withValue = (next: string, other?: [slot: number, value: string]) => {
          const slots = [...clean];
          slots[slot] = next;
          if (other) slots[other[0]] = other[1];
          readings.push([slots as Slots, record]);
        };
        const list = value.split(" ");
        list.forEach((word, i) => {
          const without = list.filter((_, j) => j !== i).join(" ");
          withValue(without);
          withValue(`${word} ${value}`);
          for (const to of [0, 1, 2]) if (to !== slot) withValue(without, [to, `${clean[to]} ${word}`]);
        });
        for (let i = 0; i < value.length; i++) withValue(`${value.slice(0, i)}Q${value.slice(i + 1)}`);
      });
    }
    let matched = 0;
    for (const [slots, record] of readings) {
      const before = textStatuses(card(slots), record);
      for (const { field, status } of compareCard(card(slots), record)) {
        if (field === "vendorId" || field === "expiryDate" || before[field] !== "match") continue;
        matched++;
        expect(status, `${field} of ${JSON.stringify(slots)}`).toBe("match");
      }
    }
    expect(matched).toBeGreaterThan(500);
  });

  it("s: the record's photo-box initials are ignored in any slot; another vendor's are not", () => {
    const record: CardRecord = { ...RECORD, fullName: "JUANITO JACINTO", businessType: "PEARL" };
    expect(text(["PEARL", `JUANITO JACINTO ${ASSOC}`, "JJ"], record)).toEqual([M, M, M]);
    expect(text(["PEARL", `BRAVO CHARLIE ${ASSOC}`, "BC"], record)).toContain("mismatch");
  });

  it("t: the vendor ID and the expiry date stay strict when the text matches", () => {
    const moved = card(["MARIA VICTORIA F.", `${ASSOC} GALLARDO`, BUSINESS]);
    const statuses = (patch: Partial<PrintedCard>) => compareCard({ ...moved, ...patch }, RECORD).map((c) => c.status);
    expect(statuses({ vendorId: OTHER_ID })).toEqual([X, M, M, M, M]);
    expect(statuses({ expiryDate: "2027-11-25" })).toEqual([M, M, M, M, X]);
  });

  it("v: a read over the word limit keeps the per-field result", () => {
    const swapped = (count: number) => {
      const association = Array.from({ length: count }, (_, i) => `W${i}`).join(" ");
      return text([association, NAME, BUSINESS], { ...RECORD, associationName: association });
    };
    expect(swapped(30)).toEqual([M, M, M]);
    expect(swapped(41)).toEqual([X, X, M]);
  });

  it("v: 40 short words are compared within bounded time", () => {
    const many = (count: number, letter: string) =>
      Array.from({ length: count }, (_, i) => `${letter}${String(i).padStart(3, "0")}`).join(" ");
    const record = { ...RECORD, fullName: many(5, "A"), associationName: many(12, "B"), businessType: many(5, "C") };
    const compare = () => compareCard(card([many(13, "X"), many(13, "Y"), many(14, "Z")]), record);
    expect(fastestCpuMs(100, compare)).toBeLessThan(100);
    expect(hasMismatch(compare())).toBe(true);
  });
});

/** User-reported scan: the name was read as "br BONJOVI P.IWAYON" and the genuine card showed as fake. */
describe("compareCard: a stray lower-case fragment before the text is ignored (regression)", () => {
  const ASSOCIATION = "PLAZA SUGBO VENDORS ASSOCIATION";
  const BONJOVI: CardRecord = {
    id: OTHER_ID,
    fullName: "BONJOVI P. IWAYON",
    associationName: ASSOCIATION,
    businessType: "MANGGA",
    expiryDate: "2027-12-02",
  };
  const statuses = (fullName: string, record: CardRecord = BONJOVI, patch: Partial<PrintedCard> = {}) =>
    compareCard(
      { vendorId: OTHER_ID, fullName, associationName: ASSOCIATION, businessType: "MANGGA", expiryDate: "2027-12-02", ...patch },
      record,
    ).map((c) => c.status);
  const ALL = ["match", "match", "match", "match", "match"];

  it("the reported scan matches", () => {
    expect(statuses("br BONJOVI P.IWAYON")).toEqual(ALL);
  });

  it("also when the name was read in the association slot", () => {
    expect(statuses("MANGGA", BONJOVI, { associationName: `br BONJOVI P.IWAYON ${ASSOCIATION}`, businessType: undefined })).not.toContain(
      "mismatch",
    );
  });

  it("another name still mismatches with the fragment", () => {
    expect(statuses("br RAMON P. SANTOS")[1]).toBe("mismatch");
    expect(statuses("br BONJOVI P. SANTOS")[1]).toBe("mismatch");
  });

  it("an upper-case first word, a longer word and a trailing suffix are not ignored", () => {
    const ana: CardRecord = { ...BONJOVI, fullName: "ANA CRUZ" };
    expect(statuses("br ANA CRUZ", ana)).toEqual(ALL);
    expect(statuses("MA ANA CRUZ", ana)[1]).toBe("mismatch");
    expect(statuses("bro ANA CRUZ", ana)[1]).toBe("mismatch");
    expect(statuses("ANA CRUZ jr", ana)[1]).toBe("mismatch");
  });

  it("a real first word read in lower case still matches", () => {
    expect(statuses("ma TERESA SANTOS", { ...BONJOVI, fullName: "MA. TERESA SANTOS" })).toEqual(ALL);
    expect(statuses("na TERESA SANTOS", { ...BONJOVI, fullName: "MA. TERESA SANTOS" })).toEqual(ALL);
  });
});

describe("decidePass with the name read in the association slot (verifier-any-field-match)", () => {
  it("is valid; an extra junk word is id-mismatch", async () => {
    const card = { ...CLEAN_CARD, fullName: "DRY GOODS", associationName: "TESTVENDOR ALPHA B. TEST VENDORS ASSOCIATION", businessType: undefined };
    expect((await decide(vendor(), card)).status).toBe("valid");
    const junk = await decide(vendor(), { ...card, associationName: `${card.associationName} QZQZ` });
    expect(junk).toMatchObject({ status: "id-mismatch", ownerStatus: "valid" });
  });
});
