/** importVendors association handling: dashed / code-only codes and the placeholder-name rule. Synthetic data only. */
import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { isPlaceholderName, parseImportRequest, upsertAssociations } from "../../src/vendors/import-vendors.js";

type Write = { op: "create" | "update"; code: string; data: Record<string, unknown> };

/** Minimal in-memory Firestore: `collection().doc()`, `getAll`, and a batch with create/update/commit. */
function fakeFirestore(stored: Record<string, { name: string }>) {
  const writes: Write[] = [];
  let commits = 0;
  const firestore = {
    collection: () => ({ doc: (code: string) => ({ id: code }) }),
    getAll: async (...refs: { id: string }[]) =>
      refs.map((ref) => ({
        exists: ref.id in stored,
        get: (field: string) => (stored[ref.id] as Record<string, unknown> | undefined)?.[field],
      })),
    batch: () => ({
      create: (ref: { id: string }, data: Record<string, unknown>) => writes.push({ op: "create", code: ref.id, data }),
      update: (ref: { id: string }, data: Record<string, unknown>) => writes.push({ op: "update", code: ref.id, data }),
      commit: async () => {
        commits++;
      },
    }),
  };
  // Only the methods above are used by upsertAssociations.
  return { firestore: firestore as unknown as Firestore, writes, commits: () => commits };
}

const now = new Date("2026-11-25T03:00:00Z");
const row = (n: number, associationCode: string) => ({
  sheet: `Sheet ${associationCode}`,
  row: n,
  associationCode,
  fullName: "VENDOR, TEST A",
  businessType: "DRY GOODS",
  businessAddress: "TEST STREET",
  contactNumber: null,
  sex: null,
  birthDate: null,
  civilStatus: null,
  birthPlace: null,
  residentialAddress: null,
  registeredBarangay: null,
});

describe("parseImportRequest with dashed and code-only associations", () => {
  it("accepts SAVE-A, CCSACTA-VA, NAMASAJO and FFVA (code-only: name = code)", () => {
    const associations = [
      { code: "save-a", name: "SIDEWALK AREA VENDORS EMPOWERMENT - ASSOCIATION" },
      { code: "CCSACTA-VA", name: "CITY CENTRAL SCHOOL ABELLANA COLLEGE TRADE AND ARTS - VENDORS ASSOCIATION" },
      { code: "NAMASAJO", name: "NAMASAJO" },
      { code: "FFVA", name: "FFVA" },
    ];
    const parsed = parseImportRequest(
      {
        sourceName: "lists.xlsx",
        associations,
        rows: [row(4, "SAVE-A"), row(4, "CCSACTA-VA"), row(4, "NAMASAJO"), row(4, "FFVA")],
      },
      now,
    );
    expect(parsed.associations.map((a) => a.code)).toEqual(["SAVE-A", "CCSACTA-VA", "NAMASAJO", "FFVA"]);
    expect(parsed.valid.map((v) => v.vendor.associationCode)).toEqual(["SAVE-A", "CCSACTA-VA", "NAMASAJO", "FFVA"]);
    expect(parsed.skipped).toEqual([]);
  });

  it.each(["-AB", "AB-", "A--B", "SAVE A", "A".repeat(21)])("rejects association code %j", (code) => {
    expect(() => parseImportRequest({ sourceName: "a.xlsx", associations: [{ code, name: "X" }], rows: [] }, now)).toThrow(
      /letters\/digits\/inner dashes, max 20/,
    );
  });
});

describe("upsertAssociations (placeholder names)", () => {
  it("isPlaceholderName is true only when name === code", () => {
    expect(isPlaceholderName({ code: "FFVA", name: "FFVA" })).toBe(true);
    expect(isPlaceholderName({ code: "FFVA", name: "FRUIT FRESH VENDORS ASSOC" })).toBe(false);
  });

  it("a code-only title never overwrites an existing name; the stored name is returned (AC5)", async () => {
    const db = fakeFirestore({ FFVA: { name: "FRUIT FRESH VENDORS ASSOC" } });
    const names = await upsertAssociations(db.firestore, [{ code: "FFVA", name: "FFVA" }]);
    expect(db.writes).toEqual([]);
    expect(db.commits()).toBe(0);
    expect(names.get("FFVA")).toBe("FRUIT FRESH VENDORS ASSOC");
  });

  it("a real name still refreshes the stored name (AC5)", async () => {
    const db = fakeFirestore({ FFVA: { name: "FRUIT FRESH VENDORS ASSOC" } });
    const names = await upsertAssociations(db.firestore, [{ code: "FFVA", name: "NEW NAME" }]);
    expect(db.writes).toEqual([{ op: "update", code: "FFVA", data: { name: "NEW NAME" } }]);
    expect(db.commits()).toBe(1);
    expect(names.get("FFVA")).toBe("NEW NAME");
  });

  it("creates a missing association with the code as its name; unchanged names are not written", async () => {
    const db = fakeFirestore({ "SAVE-A": { name: "SIDEWALK AREA VENDORS EMPOWERMENT - ASSOCIATION" } });
    const names = await upsertAssociations(db.firestore, [
      { code: "NAMASAJO", name: "NAMASAJO" },
      { code: "SAVE-A", name: "SIDEWALK AREA VENDORS EMPOWERMENT - ASSOCIATION" },
    ]);
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0]).toMatchObject({ op: "create", code: "NAMASAJO", data: { code: "NAMASAJO", name: "NAMASAJO" } });
    expect([...names]).toEqual([
      ["NAMASAJO", "NAMASAJO"],
      ["SAVE-A", "SIDEWALK AREA VENDORS EMPOWERMENT - ASSOCIATION"],
    ]);
  });

  it("no associations: no reads or writes", async () => {
    const db = fakeFirestore({});
    expect((await upsertAssociations(db.firestore, [])).size).toBe(0);
    expect(db.commits()).toBe(0);
  });
});

/** ci-location-live-view AC7 [U]: a location value in an import row is dropped silently. */
describe("parseImportRequest drops businessLocation (AC7)", () => {
  const associations = [{ code: "TVA", name: "TEST VENDORS ASSOCIATION" }];
  it.each([
    ["a valid pin", "10.2934,123.9012"],
    ["a malformed value", "garbage"],
    ["a number", 123],
  ])("imports a row carrying %s like the same row without the key", (_label, businessLocation) => {
    const without = parseImportRequest({ sourceName: "a.xlsx", associations, rows: [row(4, "TVA")] }, now);
    const withPin = parseImportRequest(
      { sourceName: "a.xlsx", associations, rows: [{ ...row(4, "TVA"), businessLocation }] },
      now,
    );
    expect(withPin).toEqual(without);
    expect(withPin.skipped).toEqual([]);
    expect(withPin.warnings).toEqual([]);
    expect(withPin.valid).toHaveLength(1);
    expect(withPin.valid[0].vendor.businessLocation).toBeNull();
  });
});
