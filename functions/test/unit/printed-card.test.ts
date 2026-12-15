/** printed-id-match Amendment A: comparing OCR-read card details with the QR owner. Synthetic data only. */
import { generateKeyPairSync } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import {
  BUSINESS_TYPE_PLACEHOLDER,
  compareCard,
  expiryMostlyMatches,
  fieldMostlyMatches,
  hasMismatch,
  levenshtein,
  normalizeCardText,
  normalizeOcrVendorId,
  recordInitials,
  similarity,
  textMatches,
  textStatuses,
  type CardField,
  type CardRecord,
  type PrintedCard,
  nameMostlyMatches,
  NAME_PARTIAL_MATCH_RATIO,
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
      scanLocation: null,
    });
  });

  it("printedId alone stays the typed flow (no printed); equal printedId + printed is accepted", () => {
    expect(parseVerifyPassRequest({ token: "t", printedId: QR_ID })).toEqual({ token: "t", printedId: QR_ID, printed: null, scanLocation: null });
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

  it("a different surname moved into the association: 2 of 3 name words, accepted by the 50% rule", () => {
    const checks = compareCard(read({ associationName: "SANTOS OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION" }), WRAPPED);
    expect(checks.map((c) => c.status)).toEqual(ALL_MATCH);
    // The same card with another field wrong is still rejected, name included.
    expect(compareCard(read({ associationName: "SANTOS OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION", businessType: "FISH" }), WRAPPED)[1].status).toBe(
      "mismatch",
    );
  });

  it("a missing surname is 2 of 3 name words: accepted by the 50% rule", () => {
    expect(statuses(read({ associationName: "OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION" }))).toEqual(ALL_MATCH);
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
  // card-field-partial-match: an extra or junk word next to the record's own words is ignored (all of
  // the record's words are read, well over 50%), so these now match.
  it("an extra word printed before the business type is ignored (card-field-partial-match)", () => {
    const checks = compareCard(read({ fullName: WRAPPED.fullName, associationName: WRAPPED.associationName, businessType: "FISH BANANA CUE" }), WRAPPED);
    expect(checks.map((c) => c.status)).toEqual(ALL_MATCH);
  });

  it("a junk word before the business type is ignored (card-field-partial-match)", () => {
    expect(statuses(read({ businessType: "XY BANANA CUE" }))).toEqual(ALL_MATCH);
  });

  it("a junk word before a short association is ignored (card-field-partial-match)", () => {
    const record = { ...WRAPPED, associationName: "SAMPLE GUILD" };
    const card = read({ fullName: WRAPPED.fullName, associationName: "QZ SAMPLE GUILD" });
    expect(statuses(card, record)).toEqual(ALL_MATCH);
    // Also with the wrapped name moved at the same time: the name passes at 50% (2 of 3 words).
    expect(statuses(read({ associationName: "GALLARDO QZ SAMPLE GUILD" }), record)).toEqual(ALL_MATCH);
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

  it("a record word moved across a boundary twice (duplicated) matches at 50% / 50% (card-field-partial-match)", () => {
    // The association holds all its own words (the extra "F. GALLARDO" is ignored); the name then has
    // 2 of its 3 long words (MARIA, VICTORIA), which passes the 50% rule.
    expect(statuses(read({ fullName: "MARIA VICTORIA F.", associationName: "F. GALLARDO OSMENA SANCIANGKO UNITED VENDORS ASSOCIATION" }))).toEqual(
      ALL_MATCH,
    );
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
  it("the name's second line read with the association is valid, not id-mismatch; another person's name is id-mismatch", async () => {
    const doc = vendor({ fullName: "TESTVENDOR ALPHA B. SAMPLECRUZ" });
    const card = { ...CLEAN_CARD, fullName: "TESTVENDOR ALPHA B.", associationName: "SAMPLECRUZ TEST VENDORS ASSOCIATION" };
    const d = await decide(doc, card, doc.qrToken!);
    expect(d.status).toBe("valid");
    expect(d.fieldChecks?.every((c) => c.status === "match")).toBe(true);
    // card-field-partial-match: an extra business word is ignored (both record words read).
    const extra = await decide(doc, { ...card, businessType: "FISH DRY GOODS" }, doc.qrToken!);
    expect(extra.status).toBe("valid");
    // A different surname read on the second line: the association still passes (3 of 3 of its words),
    // and the name read has 2 of its 3 long words, which the 50% rule accepts.
    const other = await decide(doc, { ...card, associationName: "OTHERSURNAME TEST VENDORS ASSOCIATION" }, doc.qrToken!);
    expect(other.status).toBe("valid");
    // A different person's name is still id-mismatch.
    const stranger = await decide(doc, { ...card, fullName: "RANDOLF OMALSA DINIAY", associationName: "TEST VENDORS ASSOCIATION" }, doc.qrToken!);
    expect(stranger.status).toBe("id-mismatch");
    expect(stranger.fieldChecks?.find((c) => c.field === "fullName")?.status).toBe("mismatch");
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
    // 3 of 3 name words (JR is too short to count): accepted by the 50% rule.
    expect(textStatusesOf({ ...base, fullName: "JUAN DELA CRUZ" }, record)[0]).toBe("match");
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

    it("\"SANTIAGO RAMOS SR\" matches with or without its suffix read (50% rule)", () => {
      const record: CardRecord = { ...JOEL, fullName: "SANTIAGO RAMOS SR", businessType: "RICE" };
      const base = { vendorId: OTHER_ID, associationName: ASSOC, businessType: "RICE" };
      expect(textStatusesOf({ ...base, fullName: "SANTIAGO RAMOS SR" }, record)).toEqual(["match", "match", "match"]);
      expect(textStatusesOf({ ...base, fullName: "SANTIAGO RAMOS" }, record)[0]).toBe("match");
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
    // 50% name rule: every other field agrees, so a missing name word or an extra word is accepted.
    ["d: business type read twice", [`${BUSINESS} ${NAME}`, ASSOC, BUSINESS], [M, M, M]],
    ["q: surname missing, business type unread", ["MARIA VICTORIA F.", ASSOC, undefined], [M, M, U]],
  ];

  it.each(tolerated)("%s → still accepted by the per-field comparison", (_, slots, expected, record) => {
    expect(text(slots, record)).toEqual(expected);
  });

  // `null` = only that a read field mismatches is fixed, not which one.
  const rejected: Case[] = [
    ["k: four words read as one", ["JUANDELACRUZ", ASSOC, BUSINESS], [X, M, M], named("JUAN DE LA CRUZ")],
    ["l: a different word of the same length", ["JUAN REYNA", ASSOC, BUSINESS], [X, M, M], named("JUAN REYES")],
    ["n: another vendor's name", ["SAMPLEVENDOR, BRAVO C.", ASSOC, BUSINESS], [X, M, M]],
    ["n: another vendor's name in the association slot", [BUSINESS, `SAMPLEVENDOR BRAVO C. ${ASSOC}`, undefined], null],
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

  // card-field-partial-match: with the vendor ID matching, the association and business type pass at
  // 50% of their words, and then the name at 50%, so these former rejections now match.
  it.each<Case>([
    ["k: words joined across two fields", ["MARIA VICTORIA F.", "GALLARDOOSMENA SANCIANGKO UNITED VENDORS ASSOCIATION", BUSINESS], [M, M, M]],
    ["o: missing association word", [NAME, "OSMENA SANCIANGKO VENDORS ASSOCIATION", BUSINESS], [M, M, M]],
  ])("%s → matches at 50% (card-field-partial-match)", (_, slots, expected) => {
    expect(text(slots)).toEqual(expected);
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

  it("t: the vendor ID stays strict, and the expiry date outside the day tolerance, when the text matches", () => {
    const moved = card(["MARIA VICTORIA F.", `${ASSOC} GALLARDO`, BUSINESS]);
    const statuses = (patch: Partial<PrintedCard>) => compareCard({ ...moved, ...patch }, RECORD).map((c) => c.status);
    expect(statuses({ vendorId: OTHER_ID })).toEqual([X, M, M, M, M]);
    // An earlier day or another tens digit stays a mismatch; a later day with the same tens digit is
    // an OCR slip in the last digit (card-expiry-day-tolerance).
    expect(statuses({ expiryDate: "2027-11-23" })).toEqual([M, M, M, M, X]);
    expect(statuses({ expiryDate: "2027-11-14" })).toEqual([M, M, M, M, X]);
    expect(statuses({ expiryDate: "2027-11-25" })).toEqual([M, M, M, M, M]);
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
      Array.from({ length: count }, (_, i) => `${letter}${letter}${String(i).padStart(3, "0")}`).join(" ");
    // Two-letter prefixes: one OCR typo (distance 1) must not make "XX000" a "BB000".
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

  it("other extra words around a fully read name are accepted by the 50% rule", () => {
    const ana: CardRecord = { ...BONJOVI, fullName: "ANA CRUZ" };
    expect(statuses("br ANA CRUZ", ana)).toEqual(ALL);
    expect(statuses("MA ANA CRUZ", ana)).toEqual(ALL);
    expect(statuses("bro ANA CRUZ", ana)).toEqual(ALL);
    expect(statuses("ANA CRUZ jr", ana)).toEqual(ALL);
    // Only one of the two name words: still a mismatch.
    expect(statuses("MA ANA SANTOS", ana)[1]).toBe("mismatch");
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

describe("compareCard: a name mostly read is a match when everything else matches (50% of the registered words)", () => {
  const record = () => vendor({ fullName: "SAMPLEDAO, TESTMAD KORANA", fullNameKey: "sampledao, testmad korana" });
  const card = (fullName: string, patch: Partial<PrintedCard> = {}): PrintedCard => ({
    vendorId: QR_ID,
    fullName,
    associationName: "TEST VENDORS ASSOCIATION",
    businessType: "DRY GOODS",
    expiryDate: "2027-11-24",
    ...patch,
  });
  const nameStatus = (printed: PrintedCard) => compareCard(printed, record()).find((c) => c.field === "fullName")?.status;

  it("a stray word plus 2 of 3 registered words matches (regression: 'bila' read from the background)", () => {
    expect(nameStatus(card("bila SAMPLEDAO, TESTMAD"))).toBe("match");
    expect(hasMismatch(compareCard(card("bila SAMPLEDAO, TESTMAD"), record()))).toBe(false);
  });

  it("2 of 3 words in another order, or with one OCR typo, matches", () => {
    expect(nameStatus(card("TESTMAD KORANA"))).toBe("match");
    expect(nameStatus(card("SAMPLEDA0, TESTMAD"))).toBe("match");
  });

  it("a different person's name is still a mismatch", () => {
    expect(nameStatus(card("RANDOM PERSONA DIFFERENTE"))).toBe("mismatch");
  });

  it("only 1 of 3 registered words is a mismatch", () => {
    expect(nameStatus(card("SAMPLEDAO, OTHERNAME PERSON"))).toBe("mismatch");
  });

  it("does not apply when another field mismatches or the vendor ID differs", () => {
    expect(nameStatus(card("bila SAMPLEDAO, TESTMAD", { businessType: "FISH" }))).toBe("mismatch");
    expect(nameStatus(card("bila SAMPLEDAO, TESTMAD", { expiryDate: "2028-01-01" }))).toBe("mismatch");
    expect(nameStatus(card("bila SAMPLEDAO, TESTMAD", { vendorId: "CEB-VND-2026-0001" }))).toBe("mismatch");
  });

  it("a two-word registered name needs both words", () => {
    const two = vendor({ fullName: "SAMPLEDAO TESTMAD", fullNameKey: "sampledao testmad" });
    expect(compareCard(card("SAMPLEDAO OTHER"), two).find((c) => c.field === "fullName")?.status).toBe("mismatch");
    expect(compareCard(card("bila SAMPLEDAO TESTMAD"), two).find((c) => c.field === "fullName")?.status).toBe("match");
  });
});

describe("compareCard: association and business type pass at 50% of their words (card-field-partial-match)", () => {
  const RECORD50: CardRecord = {
    id: OTHER_ID,
    fullName: "SAMPLEDAO, TESTMAD KORANA",
    associationName: "PLAZA SUGBO VENDORS ASSOCIATION",
    businessType: "DRY GOODS",
    expiryDate: "2027-12-02",
  };
  const read50 = (patch: Partial<PrintedCard>): PrintedCard => ({
    vendorId: OTHER_ID,
    fullName: RECORD50.fullName,
    associationName: RECORD50.associationName,
    businessType: RECORD50.businessType,
    expiryDate: RECORD50.expiryDate,
    ...patch,
  });
  const status = (card: PrintedCard, field: CardField, record: CardRecord = RECORD50) =>
    compareCard(card, record).find((c) => c.field === field)?.status;

  it("AC1: 2 of 4 association words read → match", () => {
    expect(fieldMostlyMatches("PLAZA SUGBO", RECORD50.associationName!)).toBe(true);
    expect(status(read50({ associationName: "PLAZA SUGBO" }), "associationName")).toBe("match");
    expect(hasMismatch(compareCard(read50({ associationName: "PLAZA SUGBO" }), RECORD50))).toBe(false);
  });

  it("AC2: 1 of 2 business type words read → match; a one-word business type needs that word", () => {
    expect(status(read50({ businessType: "DRY" }), "businessType")).toBe("match");
    expect(status(read50({ businessType: "GOODS" }), "businessType")).toBe("match");
    const fish = { ...RECORD50, businessType: "FISH" };
    expect(status(read50({ businessType: "FISH" }), "businessType", fish)).toBe("match");
    expect(status(read50({ businessType: "MEAT" }), "businessType", fish)).toBe("mismatch");
  });

  it("AC3: under 50%, or no shared word → mismatch", () => {
    expect(fieldMostlyMatches("PLAZA", RECORD50.associationName!)).toBe(false);
    expect(status(read50({ associationName: "PLAZA" }), "associationName")).toBe("mismatch");
    expect(status(read50({ associationName: "CARBON MARKET GUILD" }), "associationName")).toBe("mismatch");
    expect(status(read50({ businessType: "FRESH FISH" }), "businessType")).toBe("mismatch");
    // Short words (under 3 letters) never count.
    expect(fieldMostlyMatches("OF", "OF")).toBe(false);
  });

  it("AC4: another vendor ID keeps the strict comparison", () => {
    const card = { ...read50({ associationName: "PLAZA SUGBO", businessType: "DRY" }), vendorId: "CEB-VND-2026-0001" };
    const checks = compareCard(card, RECORD50);
    expect(checks.find((c) => c.field === "vendorId")?.status).toBe("mismatch");
    expect(checks.find((c) => c.field === "associationName")?.status).toBe("mismatch");
    expect(checks.find((c) => c.field === "businessType")?.status).toBe("mismatch");
  });

  it("AC5: another person's name still mismatches; the expiry date stays exact", () => {
    const fake = compareCard(read50({ fullName: "RANDOLF OMALSA DINI-AY", associationName: "PLAZA SUGBO" }), RECORD50);
    expect(fake.find((c) => c.field === "fullName")?.status).toBe("mismatch");
    expect(fake.find((c) => c.field === "associationName")?.status).toBe("match");
    const expired = compareCard(read50({ expiryDate: "2026-12-02", businessType: "DRY" }), RECORD50);
    expect(expired.find((c) => c.field === "expiryDate")?.status).toBe("mismatch");
    // The name's 50% rule still applies once the association passes at 50%.
    const wrapped = compareCard(read50({ fullName: "bila SAMPLEDAO, TESTMAD", associationName: "PLAZA SUGBO" }), RECORD50);
    expect(hasMismatch(wrapped)).toBe(false);
  });
});

describe("compareCard: an empty business type is printed as TYPE OF BUSINESS (card-field-partial-match)", () => {
  const card = (businessType: string | undefined): PrintedCard => ({ ...CLEAN_CARD, businessType });
  const status = (checks: ReturnType<typeof compareCard>) => checks.find((c) => c.field === "businessType")?.status;
  const record = (businessType: string | undefined): CardRecord => ({
    id: QR_ID,
    fullName: CLEAN_CARD.fullName!,
    associationName: CLEAN_CARD.associationName,
    businessType,
    expiryDate: CLEAN_CARD.expiryDate!,
  });

  it("matches the portal's placeholder text", () => {
    expect(BUSINESS_TYPE_PLACEHOLDER).toBe("TYPE OF BUSINESS");
  });

  it.each([undefined, "", "   "])("a record with business type %j matches a card printed with TYPE OF BUSINESS", (businessType) => {
    const checks = compareCard(card("TYPE OF BUSINESS"), record(businessType));
    expect(status(checks)).toBe("match");
    expect(hasMismatch(checks)).toBe(false);
  });

  it("tolerates OCR misreads and a partial read of the placeholder", () => {
    expect(status(compareCard(card("TYPE 0F BUSlNESS"), record(undefined)))).toBe("match");
    expect(status(compareCard(card("BUSINESS"), record(undefined)))).toBe("match");
  });

  it("a real business type printed for a record without one is still a mismatch", () => {
    expect(status(compareCard(card("FISH"), record(undefined)))).toBe("mismatch");
  });

  it("the placeholder printed for a record that has a business type is a mismatch", () => {
    expect(status(compareCard(card("TYPE OF BUSINESS"), record("DRY GOODS")))).toBe("mismatch");
  });

  it("decidePass: an imported vendor with no business type scans as valid", async () => {
    const doc = vendor({ businessType: "" });
    const d = await decide(doc, card("TYPE OF BUSINESS"), doc.qrToken!);
    expect(d.status).toBe("valid");
  });
});

describe("compareCard: the association's tail sent as the business type by older Verifier APKs (verifier-business-type-before-mayor)", () => {
  const RECORD_K: CardRecord = {
    id: QR_ID,
    fullName: "ALPHA B. TESTVENDOR",
    associationName: "SAMPLE UNITED VENDORS and PHOTOGRAPHERS ASSOCIATION",
    businessType: "KEYCHAIN",
    expiryDate: "2027-12-08",
  };
  const read = (patch: Partial<PrintedCard>): PrintedCard => ({
    vendorId: QR_ID,
    fullName: RECORD_K.fullName,
    associationName: "SAMPLE UNITED VENDORS and PHOTOGRAPHERS",
    businessType: "ASSOCIATION",
    expiryDate: RECORD_K.expiryDate,
    ...patch,
  });
  const status = (card: PrintedCard, field: CardField, record: CardRecord = RECORD_K) =>
    compareCard(card, record).find((c) => c.field === field)?.status;

  it("the association's last word read as the business type → business type unread, not a mismatch", () => {
    const checks = compareCard(read({}), RECORD_K);
    expect(status(read({}), "businessType")).toBe("unread");
    expect(status(read({}), "associationName")).toBe("match");
    expect(hasMismatch(checks)).toBe(false);
    expect(status(read({ associationName: "SAMPLE UNITED VENDORS", businessType: "PHOTOGRAPHERS ASSOCIATION" }), "businessType")).toBe("unread");
  });

  it("decidePass: such a scan is valid", async () => {
    const doc = vendor({ fullName: RECORD_K.fullName, fullNameKey: "alpha b. testvendor", associationName: RECORD_K.associationName, businessType: RECORD_K.businessType }, RECORD_K.expiryDate);
    const d = await decide(doc, read({}), doc.qrToken!);
    expect(d.status).toBe("valid");
  });

  it("still a mismatch: another business type, words not at the association's end, another vendor ID, or the association not matching", () => {
    expect(status(read({ businessType: "FISH" }), "businessType")).toBe("mismatch");
    expect(status(read({ businessType: "UNITED" }), "businessType")).toBe("mismatch");
    expect(status(read({ vendorId: "CEB-VND-2026-0001" }), "businessType")).toBe("mismatch");
    expect(status(read({ associationName: "CARBON MARKET GUILD" }), "businessType")).toBe("mismatch");
  });

  it("the real business type read normally still matches", () => {
    expect(status(read({ associationName: RECORD_K.associationName, businessType: "KEYCHAIN" }), "businessType")).toBe("match");
  });
});

describe("dashed association code and name (AC8)", () => {
  const dashed = vendor({
    associationCode: "SAVE-A",
    associationName: "SIDEWALK AREA VENDORS EMPOWERMENT - ASSOCIATION",
  });

  it("matches when OCR reads the name with or without the dash", () => {
    for (const associationName of [
      "SIDEWALK AREA VENDORS EMPOWERMENT - ASSOCIATION",
      "SIDEWALK AREA VENDORS EMPOWERMENT ASSOCIATION",
      "SIDEWALK AREA VENDORS EMPOWERMENT—ASSOCIATION",
    ]) {
      const checks = compareCard({ ...CLEAN_CARD, associationName }, dashed);
      expect(checks.find((c) => c.field === "associationName")?.status).toBe("match");
      expect(hasMismatch(checks)).toBe(false);
    }
  });

  it("the dash is neutral after normalization; a different association still mismatches", () => {
    expect(normalizeCardText("SAVE-A")).toBe(normalizeCardText("SAVE A"));
    expect(textMatches("(SAVE-A) SIDEWALK AREA VENDORS EMPOWERMENT", "SIDEWALK AREA VENDORS EMPOWERMENT - ASSOCIATION")).toBe(
      textMatches("(SAVE A) SIDEWALK AREA VENDORS EMPOWERMENT", "SIDEWALK AREA VENDORS EMPOWERMENT - ASSOCIATION"),
    );
    const checks = compareCard({ ...CLEAN_CARD, associationName: "SAMPLE SELLERS GUILD" }, dashed);
    expect(checks.find((c) => c.field === "associationName")?.status).toBe("mismatch");
  });
});

describe("compareCard: a read that stopped after the name's wrapped tail (card-name-tail-truncated-read)", () => {
  const RECORD_J: CardRecord = {
    id: QR_ID,
    fullName: "JAKOSALEM, ISIDRA BALDIVING",
    associationName: "PVO",
    businessType: "",
    expiryDate: "2027-12-13",
  };
  // What the phone sent: only the top of the card was read (no business type, no Valid Until).
  const read = (patch: Partial<PrintedCard> = {}): PrintedCard => ({
    vendorId: QR_ID,
    fullName: "JAKOSALEM, ISIDRA",
    associationName: "BALDIVING",
    ...patch,
  });
  const status = (card: PrintedCard, field: CardField, record: CardRecord = RECORD_J) =>
    compareCard(card, record).find((c) => c.field === field)?.status;

  it("AC1: the name's tail sent as the association → name match, association unread, no mismatch", () => {
    const checks = compareCard(read(), RECORD_J);
    expect(status(read(), "fullName")).toBe("match");
    expect(status(read(), "associationName")).toBe("unread");
    expect(status(read(), "businessType")).toBe("unread");
    expect(status(read(), "expiryDate")).toBe("unread");
    expect(hasMismatch(checks)).toBe(false);
    // With the expiry read too.
    expect(hasMismatch(compareCard(read({ expiryDate: "2027-12-13" }), RECORD_J))).toBe(false);
    // An OCR slip in the tail word is tolerated like any other word.
    expect(status(read({ associationName: "BALDIV1NG" }), "fullName")).toBe("match");
    // The photo-box initials read before the name are ignored first (stripRecordInitials).
    expect(status(read({ fullName: "JB JAKOSALEM, ISIDRA" }), "fullName")).toBe("match");
    expect(status(read({ fullName: "JB JAKOSALEM, ISIDRA" }), "associationName")).toBe("unread");
    // Initials at the start of the association slot: only stripped first are its words the name's own.
    expect(status(read({ associationName: "JB BALDIVING" }), "fullName")).toBe("match");
    expect(status(read({ associationName: "JB BALDIVING" }), "associationName")).toBe("unread");
  });

  it("AC1: decidePass: such a scan is valid", async () => {
    const doc = vendor(
      { fullName: RECORD_J.fullName, fullNameKey: "jakosalem, isidra baldiving", associationName: "PVO", businessType: "" },
      RECORD_J.expiryDate,
    );
    const d = await decide(doc, read(), doc.qrToken!);
    expect(d.status).toBe("valid");
  });

  it("AC2: still a mismatch when the association is not the name's missing words, or the read did not stop there", () => {
    // The real association read while the name is cut short: judged as before (association match;
    // the name passes on the existing 50% rule), not by this rule.
    expect(status(read({ associationName: "PVO" }), "associationName")).toBe("match");
    // A word that is not the record name's.
    expect(status(read({ associationName: "SANTOS" }), "associationName")).toBe("mismatch");
    // A business type was also read: the read went past the association.
    expect(status(read({ businessType: "DRY GOODS" }), "associationName")).toBe("mismatch");
    // Another vendor ID.
    expect(status(read({ vendorId: "CEB-VND-2026-0001" }), "associationName")).toBe("mismatch");
    // Another person's name, even with this vendor's tail word.
    expect(status(read({ fullName: "REYES, MARIA" }), "fullName")).toBe("mismatch");
    // The tail word of a name that does not have it.
    const other = { ...RECORD_J, fullName: "JAKOSALEM, ISIDRA" };
    expect(status(read(), "associationName", other)).toBe("mismatch");
  });

  it("the full read of this card still matches every field (re-split and the business-type placeholder)", () => {
    const full = { expiryDate: "2027-12-13", businessType: BUSINESS_TYPE_PLACEHOLDER };
    expect(hasMismatch(compareCard(read({ ...full, associationName: "BALDIVING PVO" }), RECORD_J))).toBe(false);
    expect(hasMismatch(compareCard(read({ ...full, fullName: RECORD_J.fullName, associationName: "PVO" }), RECORD_J))).toBe(false);
    expect(status(read({ ...full, fullName: RECORD_J.fullName, associationName: "PVO" }), "associationName")).toBe("match");
  });
});

describe("compareCard: stray digits OCR stuck to an association or business word (card-field-stray-digits)", () => {
  const RECORD_P: CardRecord = {
    id: QR_ID,
    fullName: "JAKOSALEM, ISIDRA BALDIVING",
    associationName: "PVO",
    businessType: "",
    expiryDate: "2027-12-13",
  };
  const read = (patch: Partial<PrintedCard> = {}): PrintedCard => ({
    vendorId: QR_ID,
    fullName: "JAKOSALEM, ISIDRA",
    associationName: "BALDIVING PVO4",
    businessType: BUSINESS_TYPE_PLACEHOLDER,
    expiryDate: "2027-12-13",
    ...patch,
  });
  const status = (card: PrintedCard, field: CardField, record: CardRecord = RECORD_P) =>
    compareCard(card, record).find((c) => c.field === field)?.status;

  it("AC1: 'BALDIVING PVO4' for association PVO passes, and the whole card has no mismatch", () => {
    expect(status(read(), "associationName")).toBe("match");
    expect(status(read(), "fullName")).toBe("match");
    expect(hasMismatch(compareCard(read(), RECORD_P))).toBe(false);
    expect(status(read({ associationName: "PVO4" }), "associationName")).toBe("match");
    expect(status(read({ associationName: "4PVO" }), "associationName")).toBe("match");
    expect(status(read({ associationName: "PVO12" }), "associationName")).toBe("match");
  });

  it("AC1: decidePass: such a scan is valid", async () => {
    const doc = vendor(
      { fullName: RECORD_P.fullName, fullNameKey: "jakosalem, isidra baldiving", associationName: "PVO", businessType: "" },
      RECORD_P.expiryDate,
    );
    const d = await decide(doc, read(), doc.qrToken!);
    expect(d.status).toBe("valid");
  });

  it("AC2: still a mismatch: another word, too many digits, digits inside the word, another vendor ID", () => {
    expect(status(read({ associationName: "ABC4" }), "associationName")).toBe("mismatch");
    expect(status(read({ associationName: "PVO123" }), "associationName")).toBe("mismatch");
    expect(status(read({ associationName: "P4VO" }), "associationName")).toBe("mismatch");
    // More than 2 stray digits in total, split over both ends.
    expect(status(read({ associationName: "12PVO34" }), "associationName")).toBe("mismatch");
    expect(status(read({ associationName: "4PVO4" }), "associationName")).toBe("match");
    // The new tolerance never takes a word an exact pairing needs (two passes).
    expect(fieldMostlyMatches("PVO4 PVO", "PVO PVO4 XYZ")).toBe(true);
    expect(status(read({ vendorId: "CEB-VND-2026-0001" }), "associationName")).toBe("mismatch");
  });

  it("AC3: a registered word with digits is compared as before", () => {
    const zone = { ...RECORD_P, associationName: "ZONE4 VENDORS" };
    expect(fieldMostlyMatches("ZONE VENDORS", zone.associationName)).toBe(true); // VENDORS alone is 50%
    expect(fieldMostlyMatches("ZONE4", zone.associationName)).toBe(true);
  });

  it("the business type gets the same tolerance", () => {
    const rec = { ...RECORD_P, businessType: "DRY GOODS" };
    expect(status(read({ associationName: "PVO", businessType: "DRY GOODS7" }), "businessType", rec)).toBe("match");
  });
});

describe("compareCard: an OCR slip in the expiry day's last digit (card-expiry-day-tolerance)", () => {
  const RECORD_E: CardRecord = {
    id: QR_ID,
    fullName: "JAKOSALEM, ISIDRA BALDIVING",
    associationName: "PVO",
    businessType: "",
    expiryDate: "2027-12-13",
  };
  const read = (expiryDate: string, patch: Partial<PrintedCard> = {}): PrintedCard => ({
    vendorId: QR_ID,
    fullName: RECORD_E.fullName,
    associationName: "PVO",
    businessType: BUSINESS_TYPE_PLACEHOLDER,
    expiryDate,
    ...patch,
  });
  const expiry = (card: PrintedCard, record: CardRecord = RECORD_E) =>
    compareCard(card, record).find((c) => c.field === "expiryDate")?.status;

  it("AC1: Dec 19 read for Dec 13 (same month, year and tens digit, day not earlier) passes", () => {
    expect(expiry(read("2027-12-19"))).toBe("match");
    expect(hasMismatch(compareCard(read("2027-12-19"), RECORD_E))).toBe(false);
    expect(expiry(read("2027-12-13"))).toBe("match");
    expect(expiryMostlyMatches("2027-12-10", "2027-12-10")).toBe(true);
    expect(expiryMostlyMatches("2027-12-09", "2027-12-03")).toBe(true);
  });

  it("AC1: decidePass: such a scan is valid", async () => {
    const doc = vendor(
      { fullName: RECORD_E.fullName, fullNameKey: "jakosalem, isidra baldiving", associationName: "PVO", businessType: "" },
      RECORD_E.expiryDate,
    );
    const d = await decide(doc, read("2027-12-19"), doc.qrToken!);
    expect(d.status).toBe("valid");
  });

  it("AC2: still a mismatch: earlier day, other tens digit, month, year or vendor ID", () => {
    for (const date of ["2027-12-11", "2027-12-23", "2027-12-03", "2027-11-19", "2028-12-19"]) {
      expect(expiry(read(date))).toBe("mismatch");
    }
    expect(expiry(read("2027-12-19", { vendorId: "CEB-VND-2026-0001" }))).toBe("mismatch");
    expect(expiryMostlyMatches("2027-12-19", "not-a-date")).toBe(false);
    expect(expiryMostlyMatches("2027-11-31", "2027-11-30")).toBe(false); // not a real date
  });

  it("AC3: an unread expiry stays unread; the pass status still comes from the record's expiry", async () => {
    const { expiryDate: _omit, ...noExpiry } = read("2027-12-19");
    expect(expiry(noExpiry)).toBe("unread");
    // Record already expired: a printed date inside the tolerance does not make it valid.
    const doc = vendor({ fullName: RECORD_E.fullName, fullNameKey: "jakosalem, isidra baldiving", associationName: "PVO", businessType: "" }, "2020-12-13");
    const d = await decide(doc, read("2020-12-19"), doc.qrToken!);
    expect(d.status).toBe("expired");
  });
});

describe("nameMostlyMatches at 50% (name-match-50)", () => {
  it("2 of 4 registered name words is now enough", () => {
    expect(NAME_PARTIAL_MATCH_RATIO).toBe(0.5);
    expect(nameMostlyMatches("SAMPLEDA TESTMARIA", "SAMPLEDA TESTMARIA KORANA VILLAREAL")).toBe(true);
  });
  it("still needs at least 2 words, and fewer than half is not enough", () => {
    expect(nameMostlyMatches("SAMPLEDA", "SAMPLEDA KORANA")).toBe(false);
    expect(nameMostlyMatches("SAMPLEDA TESTMARIA", "SAMPLEDA TESTMARIA KORANA VILLAREAL BENITEZ")).toBe(false);
  });
});
