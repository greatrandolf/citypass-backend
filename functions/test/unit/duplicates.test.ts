import { describe, expect, it } from "vitest";
import { DUPLICATE_REASON, EXHAUSTED_REASON, type PreparedVendor } from "../../src/lib/validation.js";
import { skippedFromOutcome, type ValidRow } from "../../src/vendors/import-vendors.js";
import { findDuplicate } from "../../src/vendors/store.js";

// Synthetic test data only.
const fields = (name: string, birthDate: string | null = "1980-01-31") => ({
  fullName: name,
  fullNameKey: name.toLowerCase().replace(/\s+/g, " "),
  associationCode: "TVA",
  birthDate,
});

const validRow = (sheet: string, row: number, name: string): ValidRow => ({
  ref: { sheet, row },
  // Only the fields read by skippedFromOutcome matter here.
  vendor: fields(name) as unknown as PreparedVendor,
  associationName: "TEST VENDORS ASSOCIATION",
});

describe("findDuplicate", () => {
  it("prefers a stored vendor and returns its ID and name", () => {
    const stored = [{ ...fields("TEST VENDOR A"), id: "CEB-VND-2026-0001" }];
    const earlier = [{ index: 0, row: fields("TEST VENDOR A") }];
    expect(findDuplicate(fields("TEST VENDOR A"), stored, earlier)).toEqual({
      kind: "stored",
      id: "CEB-VND-2026-0001",
      fullName: "TEST VENDOR A",
    });
  });

  it("does not match a same-name row with a different business type (stored or earlier row)", () => {
    const stored = [{ ...fields("TEST VENDOR A"), businessType: "Fish", id: "CEB-VND-2026-0001" }];
    const earlier = [{ index: 0, row: { ...fields("TEST VENDOR A"), businessType: "Fish" } }];
    expect(findDuplicate({ ...fields("TEST VENDOR A"), businessType: "Dry goods" }, stored, earlier)).toBeNull();
  });

  it("falls back to an earlier row in the same call", () => {
    const earlier = [
      { index: 0, row: fields("TEST VENDOR B") },
      { index: 2, row: fields("TEST VENDOR A") },
    ];
    expect(findDuplicate(fields("TEST VENDOR A"), [], earlier)).toEqual({
      kind: "row",
      index: 2,
      fullName: "TEST VENDOR A",
    });
  });

  it("returns null when names differ or both birth dates differ", () => {
    const stored = [{ ...fields("TEST VENDOR A", "1990-05-05"), id: "CEB-VND-2026-0001" }];
    expect(findDuplicate(fields("TEST VENDOR A"), stored, [])).toBeNull();
    expect(findDuplicate(fields("TEST VENDOR C"), [], [{ index: 0, row: fields("TEST VENDOR A") }])).toBeNull();
  });
});

describe("skippedFromOutcome", () => {
  const chunk = [validRow("Sheet1", 4, "TEST VENDOR A"), validRow("Sheet2", 9, "TEST VENDOR A")];

  it("carries the stored match for a duplicate of a stored vendor", () => {
    const outcome = { kind: "duplicate", matchId: "CEB-VND-2026-0007", matchName: "Test Vendor A" } as const;
    expect(skippedFromOutcome(outcome, chunk[0], chunk)).toEqual({
      sheet: "Sheet1",
      row: 4,
      reason: DUPLICATE_REASON,
      fullName: "TEST VENDOR A",
      duplicateOf: { id: "CEB-VND-2026-0007", fullName: "Test Vendor A" },
    });
  });

  it("resolves an in-file match to the earlier row's sheet and row", () => {
    const outcome = { kind: "duplicate", matchId: null, matchName: "TEST VENDOR A", matchIndex: 0 } as const;
    expect(skippedFromOutcome(outcome, chunk[1], chunk)).toEqual({
      sheet: "Sheet2",
      row: 9,
      reason: DUPLICATE_REASON,
      fullName: "TEST VENDOR A",
      duplicateOf: { id: null, fullName: "TEST VENDOR A", sheet: "Sheet1", row: 4 },
    });
  });

  it("keeps exhausted skips without duplicate fields", () => {
    expect(skippedFromOutcome({ kind: "exhausted" }, chunk[0], chunk)).toEqual({
      sheet: "Sheet1",
      row: 4,
      reason: EXHAUSTED_REASON,
    });
  });
});
