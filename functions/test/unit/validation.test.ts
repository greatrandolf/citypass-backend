import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowPastExpiry } from "../../src/lib/config.js";
import { addYears, daysFrom, importExpiryDate, manilaDate, parseIsoDate } from "../../src/lib/dates.js";
import {
  ASSOCIATION_CODE,
  describeErrors,
  isAssociationCode,
  issueLocationError,
  IMPORT_WARNINGS as W,
  DUPLICATE_FIELDS,
  isDuplicateOf,
  isValidPhMobile,
  normalizeKey,
  optionalText,
  parseSex,
  prepareImportRow,
  prepareVendor,
  readVendorFields,
  validateVendorFields,
  VENDOR_FORM_MESSAGES as M,
  type VendorFields,
} from "../../src/lib/validation.js";

const today = { year: 2026, month: 11, day: 25 };
// Synthetic test data only.
const valid: VendorFields = {
  fullName: "Testa Vendora",
  associationCode: "TVA",
  businessType: "Dry goods",
  businessAddress: "Test Street 1",
  contactNumber: "0917 000 5003",
  sex: "F",
  birthDate: "1990-02-03",
  civilStatus: "Single",
  birthPlace: "Test Town",
  residentialAddress: "Test Road 2",
  registeredBarangay: "Test Barangay",
  emergencyContactName: "Testo Contacta",
  emergencyContactAddress: "Test Lane 3",
  emergencyContactNumber: "0918 000 1111",
  expiryDate: "2027-11-24",
};
const blankOptional: Partial<VendorFields> = {
  contactNumber: "",
  sex: "",
  birthDate: "",
  civilStatus: "",
  birthPlace: "",
  residentialAddress: "",
  registeredBarangay: "",
  emergencyContactName: "",
  emergencyContactAddress: "",
  emergencyContactNumber: "",
};

// Production behaviour unless a test opts into the emulator mode.
beforeEach(() => vi.stubEnv("FUNCTIONS_EMULATOR", ""));
afterEach(() => vi.unstubAllEnvs());

describe("validateVendorFields", () => {
  it("accepts valid input, with or without the optional fields", () => {
    expect(validateVendorFields(valid, today)).toEqual({});
    expect(validateVendorFields({ ...valid, ...blankOptional }, today)).toEqual({});
  });

  it.each([
    [{ fullName: "" }, "fullName", M.nameRequired],
    [{ fullName: "A" }, "fullName", M.nameLength],
    [{ fullName: "x".repeat(81) }, "fullName", M.nameLength],
    [{ fullName: "R2-D2" }, "fullName", M.nameChars],
    [{ associationCode: "" }, "associationCode", M.associationRequired],
    [{ associationCode: "not a code!" }, "associationCode", M.associationRequired],
    [{ businessType: " " }, "businessType", M.businessTypeRequired],
    [{ businessType: "x".repeat(81) }, "businessType", M.businessTypeLength],
    [{ businessAddress: "" }, "businessAddress", M.businessAddressRequired],
    [{ businessAddress: "x".repeat(201) }, "businessAddress", M.businessAddressLength],
    [{ contactNumber: "0817 000 5003" }, "contactNumber", M.contactFormat],
    [{ contactNumber: "+63917000500" }, "contactNumber", M.contactFormat],
    [{ sex: "X" }, "sex", M.sexFormat],
    [{ birthDate: "03/02/1990" }, "birthDate", M.birthDateFormat],
    [{ birthDate: "2026-11-26" }, "birthDate", M.birthDatePast],
    [{ civilStatus: "x".repeat(41) }, "civilStatus", M.civilStatusLength],
    [{ birthPlace: "x".repeat(121) }, "birthPlace", M.birthPlaceLength],
    [{ residentialAddress: "x".repeat(201) }, "residentialAddress", M.residentialAddressLength],
    [{ registeredBarangay: "x".repeat(81) }, "registeredBarangay", M.registeredBarangayLength],
    [{ emergencyContactName: "x".repeat(81) }, "emergencyContactName", M.emergencyContactNameLength],
    [{ emergencyContactAddress: "x".repeat(201) }, "emergencyContactAddress", M.emergencyContactAddressLength],
    [{ emergencyContactNumber: "12345" }, "emergencyContactNumber", M.emergencyContactNumberFormat],
    [{ emergencyContactNumber: "+63917000500" }, "emergencyContactNumber", M.emergencyContactNumberFormat],
    [{ expiryDate: "" }, "expiryDate", M.expiryRequired],
    [{ expiryDate: "2027-02-30" }, "expiryDate", M.expiryFormat],
    [{ expiryDate: "2026-11-25" }, "expiryDate", M.expiryFuture],
  ] as const)("rejects %o", (patch, field, message) => {
    expect(validateVendorFields({ ...valid, ...patch }, today)[field]).toBe(message);
  });

  it("accepts accented names, list-style names with a comma, and both PH mobile formats", () => {
    expect(validateVendorFields({ ...valid, fullName: "Niño O'Brien-Peña Jr." }, today)).toEqual({});
    expect(validateVendorFields({ ...valid, fullName: "VENDORA, TESTA B." }, today)).toEqual({});
    expect(isValidPhMobile("+63 917-000-5003")).toBe(true);
    expect(isValidPhMobile("0917 - 000 - 0000")).toBe(true);
  });

  it("joins messages in field order for skipped-row reasons", () => {
    const errors = validateVendorFields({ ...valid, fullName: "", associationCode: "" }, today);
    expect(describeErrors(errors)).toBe(`${M.nameRequired}; ${M.associationRequired}`);
  });

  it("reads non-string fields as empty", () => {
    const fields = readVendorFields({ fullName: 42, associationCode: null, contactNumber: null });
    expect(fields.fullName).toBe("");
    expect(fields.associationCode).toBe("");
    expect(fields.contactNumber).toBe("");
    expect(Object.keys(fields)).toHaveLength(16);
    expect(readVendorFields({ emergencyContactNumber: 5 }).emergencyContactNumber).toBe("");
  });
});

describe("prepareVendor", () => {
  it("normalizes the emergency contact like the other optional fields", () => {
    const p = prepareVendor({
      ...valid,
      emergencyContactName: "  Testo   Contacta ",
      emergencyContactAddress: "N/A",
      emergencyContactNumber: "+63 918-000-1111",
    });
    expect(p).toMatchObject({
      emergencyContactName: "Testo Contacta",
      emergencyContactAddress: null,
      emergencyContactNumber: "+639180001111",
    });
  });

  it("normalizes text, phone, code and keys; blanks become null", () => {
    const p = prepareVendor({ ...valid, fullName: "  Testa   Vendora ", associationCode: "tva", civilStatus: "N/A" });
    expect(p).toMatchObject({
      fullName: "Testa Vendora",
      fullNameKey: "testa vendora",
      associationCode: "TVA",
      contactNumber: "09170005003",
      sex: "F",
      birthDate: "1990-02-03",
      civilStatus: null,
    });
    const empty = prepareVendor({ ...valid, ...blankOptional });
    expect(empty).toMatchObject({
      contactNumber: null,
      sex: null,
      birthDate: null,
      birthPlace: null,
      residentialAddress: null,
      registeredBarangay: null,
      emergencyContactName: null,
      emergencyContactAddress: null,
      emergencyContactNumber: null,
    });
    expect(normalizeKey(" A  b ")).toBe("a b");
  });

  it("reads placeholders and sex spellings", () => {
    expect(optionalText(" n/a ")).toBe("");
    expect(optionalText("-")).toBe("");
    expect(optionalText("  Some  Place ")).toBe("Some Place");
    expect(parseSex("female")).toBe("F");
    expect(parseSex(" m ")).toBe("M");
    expect(parseSex("?")).toBeNull();
  });
});

describe("prepareImportRow (AI2)", () => {
  const row = (patch: Partial<VendorFields> = {}) => ({ ...valid, expiryDate: "2027-11-25", ...patch });

  it("stores invalid contact/birth date/sex as empty with warnings and still imports", () => {
    const out = prepareImportRow(row({ contactNumber: "12345", birthDate: "2020-13-01", sex: "Q" }), today);
    expect(out).toMatchObject({ ok: true, warnings: [W.contact, W.birthDate, W.sex] });
    if (!out.ok) throw new Error("expected ok");
    expect(out.vendor).toMatchObject({ contactNumber: null, birthDate: null, sex: null });
  });

  it("normalizes spaced/dashed contacts and treats N/A as empty without a warning", () => {
    const spaced = prepareImportRow(row({ contactNumber: "0917 - 000 - 0000" }), today);
    expect(spaced.ok && spaced.vendor.contactNumber).toBe("09170000000");
    const na = prepareImportRow(row({ contactNumber: "N/A" }), today);
    expect(na).toMatchObject({ ok: true, warnings: [] });
    expect(na.ok && na.vendor.contactNumber).toBeNull();
  });

  it("stores an invalid emergency number as empty with a warning; missing emergency columns are fine", () => {
    const out = prepareImportRow(row({ emergencyContactNumber: "12345" }), today);
    expect(out).toMatchObject({ ok: true, warnings: [W.emergencyContactNumber] });
    expect(out.ok && out.vendor.emergencyContactNumber).toBeNull();
    const missing = prepareImportRow(
      row({ emergencyContactName: "", emergencyContactAddress: "", emergencyContactNumber: "" }),
      today,
    );
    expect(missing).toMatchObject({
      ok: true,
      warnings: [],
      vendor: { emergencyContactName: null, emergencyContactAddress: null, emergencyContactNumber: null },
    });
    expect(prepareImportRow(row({ emergencyContactName: "x".repeat(81) }), today)).toEqual({
      ok: false,
      reason: M.emergencyContactNameLength,
    });
  });

  it("imports rows missing business type/address with warnings", () => {
    const out = prepareImportRow(row({ businessType: "", businessAddress: "" }), today);
    expect(out).toMatchObject({ ok: true, warnings: [W.businessType, W.businessAddress] });
  });

  it("skips rows with no usable name or association", () => {
    expect(prepareImportRow(row({ fullName: "" }), today)).toEqual({ ok: false, reason: M.nameRequired });
    expect(prepareImportRow(row({ associationCode: "" }), today)).toEqual({ ok: false, reason: M.associationRequired });
  });
});

describe("isDuplicateOf", () => {
  // Synthetic test data only.
  const a = {
    fullNameKey: "sarona, testa tienga",
    associationCode: "TVA",
    businessType: "Dry goods",
    businessAddress: "Test Market Stall 1",
    contactNumber: "09170000001",
    sex: "F",
    birthDate: "1990-02-03",
    civilStatus: "Single",
    birthPlace: null,
    residentialAddress: "Test Street",
    registeredBarangay: null,
    emergencyContactName: "Test Contact",
    emergencyContactAddress: null,
    emergencyContactNumber: null,
  };
  it("is a duplicate only when every detail is the same", () => {
    expect(isDuplicateOf(a, { ...a })).toBe(true);
  });
  it("ignores case, extra spaces, and null vs missing vs blank", () => {
    expect(isDuplicateOf(a, { ...a, businessType: "  DRY   goods ", birthPlace: "", registeredBarangay: undefined })).toBe(true);
  });
  it("same name and association but a different business type is a different vendor", () => {
    expect(isDuplicateOf(a, { ...a, businessType: "Fish" })).toBe(false);
  });
  it.each([
    ["associationCode", "OTHER"],
    ["fullNameKey", "someone else"],
    ["businessAddress", "Test Market Stall 2"],
    ["contactNumber", "09170000002"],
    ["sex", "M"],
    ["birthDate", "1991-01-01"],
    ["civilStatus", "Married"],
    ["birthPlace", "Test City"],
    ["residentialAddress", "Other Street"],
    ["registeredBarangay", "Test Barangay"],
    ["emergencyContactName", "Other Contact"],
    ["emergencyContactAddress", "Test Lane"],
    ["emergencyContactNumber", "09180000000"],
  ])("a different %s is a different vendor", (field, value) => {
    expect(isDuplicateOf(a, { ...a, [field]: value })).toBe(false);
  });
  it("blank vs filled is different (birth date missing on one side)", () => {
    expect(isDuplicateOf(a, { ...a, birthDate: null })).toBe(false);
  });
  it("compares every vendor detail except the expiry date", () => {
    expect([...DUPLICATE_FIELDS]).toEqual([
      "fullNameKey", "associationCode", "businessType", "businessAddress", "contactNumber", "sex", "birthDate",
      "civilStatus", "birthPlace", "residentialAddress", "registeredBarangay", "emergencyContactName",
      "emergencyContactAddress", "emergencyContactNumber",
    ]);
  });
});

describe("Asia/Manila dates", () => {
  it("uses the Manila calendar day, not UTC", () => {
    // 2026-11-25 16:30 UTC is 2026-11-26 00:30 in Manila.
    expect(manilaDate(new Date("2026-11-25T16:30:00Z"))).toEqual({ year: 2026, month: 11, day: 26 });
    expect(manilaDate(new Date("2026-11-25T15:59:59Z"))).toEqual({ year: 2026, month: 11, day: 25 });
    expect(manilaDate(new Date("2026-12-31T16:00:00Z")).year).toBe(2027);
  });

  it("parses strict dates and counts days", () => {
    expect(parseIsoDate("2028-02-29")).toEqual({ year: 2028, month: 2, day: 29 });
    expect(parseIsoDate("2027-02-29")).toBeNull();
    expect(daysFrom("2026-11-26", today)).toBe(1);
    expect(daysFrom("bad", today)).toBeNull();
  });

  it("import expiry is the Manila import date + 1 year (AI2)", () => {
    expect(importExpiryDate(new Date("2026-11-25T03:00:00Z"))).toBe("2027-11-25");
    // Late evening UTC is already the next day in Manila.
    expect(importExpiryDate(new Date("2026-11-25T16:30:00Z"))).toBe("2027-11-26");
    expect(addYears({ year: 2028, month: 2, day: 29 }, 1)).toEqual({ year: 2029, month: 2, day: 28 });
  });

  it("rejects 'tomorrow in UTC' that is today in Manila", () => {
    const now = new Date("2026-11-25T17:00:00Z"); // Nov 26 in Manila
    expect(validateVendorFields({ ...valid, expiryDate: "2026-11-26" }, manilaDate(now)).expiryDate).toBe(
      M.expiryFuture,
    );
  });
});

describe("past expiry (emulator-only testing aid)", () => {
  it("allowPastExpiry is true only when FUNCTIONS_EMULATOR is 'true'", () => {
    expect(allowPastExpiry({ FUNCTIONS_EMULATOR: "true" })).toBe(true);
    expect(allowPastExpiry({ FUNCTIONS_EMULATOR: "false" })).toBe(false);
    expect(allowPastExpiry({ FUNCTIONS_EMULATOR: "1" })).toBe(false);
    expect(allowPastExpiry({})).toBe(false);
  });

  it.each(["2026-11-25", "2026-11-24", "2020-01-01"])("live mode rejects %s (today or past)", (expiryDate) => {
    expect(validateVendorFields({ ...valid, expiryDate }, today).expiryDate).toBe(M.expiryFuture);
    expect(validateVendorFields({ ...valid, expiryDate }, today, { allowPastExpiry: false }).expiryDate).toBe(
      M.expiryFuture,
    );
  });

  it.each(["2026-11-25", "2026-11-24", "2020-01-01"])("allowPastExpiry accepts %s", (expiryDate) => {
    expect(validateVendorFields({ ...valid, expiryDate }, today, { allowPastExpiry: true })).toEqual({});
  });

  it("allowPastExpiry still applies the required and format rules", () => {
    const opts = { allowPastExpiry: true };
    expect(validateVendorFields({ ...valid, expiryDate: "" }, today, opts).expiryDate).toBe(M.expiryRequired);
    expect(validateVendorFields({ ...valid, expiryDate: "2026-02-30" }, today, opts).expiryDate).toBe(M.expiryFormat);
    expect(validateVendorFields({ ...valid, expiryDate: "25/11/2026" }, today, opts).expiryDate).toBe(M.expiryFormat);
  });

  it("defaults to the emulator switch", () => {
    vi.stubEnv("FUNCTIONS_EMULATOR", "true");
    expect(validateVendorFields({ ...valid, expiryDate: "2026-11-24" }, today)).toEqual({});
    vi.stubEnv("FUNCTIONS_EMULATOR", "");
    expect(validateVendorFields({ ...valid, expiryDate: "2026-11-24" }, today).expiryDate).toBe(M.expiryFuture);
  });
});

/** Same vectors as the portal's `association-sheet.test.ts` (code rule must not drift). */
describe("association codes (dashes, max 20)", () => {
  const ACCEPTED = ["SAVE-A", "CCSACTA-VA", "FFVA", "NAMASAJO", "A", "A1", "A-B-C", "12345678901234567890"];
  const REJECTED = ["-AB", "AB-", "A--B", "SAVE A", "123456789012345678901", "", "-", "AB_C", "save-a"];

  it.each(ACCEPTED)("accepts %s", (code) => {
    expect(isAssociationCode(code)).toBe(true);
    expect(ASSOCIATION_CODE.test(code)).toBe(true);
  });

  it.each(REJECTED)("rejects %j", (code) => {
    expect(isAssociationCode(code)).toBe(false);
  });

  it("issueVendor/updateVendor rules: save-a is valid and stored as SAVE-A; SAVE--A and -SAVE are not (AC6)", () => {
    expect(validateVendorFields({ ...valid, associationCode: "save-a" }, today)).toEqual({});
    expect(prepareVendor({ ...valid, associationCode: " save-a " }).associationCode).toBe("SAVE-A");
    for (const code of ["SAVE--A", "-SAVE", "SAVE-", "(SAVE-A)"]) {
      expect(validateVendorFields({ ...valid, associationCode: code }, today)).toEqual({
        associationCode: M.associationRequired,
      });
    }
  });

  it("import rows accept a dashed code and reject a double dash", () => {
    const ok = prepareImportRow({ ...valid, associationCode: "ccsacta-va" }, today);
    expect(ok.ok && ok.vendor.associationCode).toBe("CCSACTA-VA");
    expect(prepareImportRow({ ...valid, associationCode: "A--B" }, today).ok).toBe(false);
  });
});

/** ci-location-live-view AC5 [U]: `issueVendor` refuses any non-blank pin. */
describe("issueLocationError (AC5)", () => {
  it.each([["missing", {}], ["null", { businessLocation: null }], ["empty", { businessLocation: "" }], ["blank", { businessLocation: "   " }]])(
    "accepts %s",
    (_label, data) => {
      expect(issueLocationError(data)).toEqual({});
    },
  );

  it.each([["a valid pin", "10.2934,123.9012"], ["garbage", "garbage"], ["a number", 123], ["an object", {}]])(
    "refuses %s",
    (_label, businessLocation) => {
      expect(issueLocationError({ businessLocation })).toEqual({ businessLocation: "The pin is set with CI Location in the app" });
    },
  );

  it("uses the documented messages", () => {
    expect(M.businessAddressLocked).toBe("The business address can't be changed after the vendor is registered");
    expect(M.businessLocationLocked).toBe("The pin is set with CI Location in the app");
  });
});
