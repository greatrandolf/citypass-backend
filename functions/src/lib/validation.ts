/**
 * Server-side vendor validation. Same rules and messages as the portal's `validateVendorForm`
 * (`citypass-portal/src/utils/validation.ts`), duplicated here on purpose (no cross-folder imports).
 *
 * Vendors belong to an association (`associations/{code}`) and carry the columns of the association
 * vendor lists: type of business, business address, and optional personal details.
 */
import { allowPastExpiry } from "./config.js";
import { daysFrom, parseIsoDate, type IsoDateParts } from "./dates.js";

export type Sex = "F" | "M";

/** Raw vendor fields as strings (blank = not provided). */
export type VendorFields = {
  fullName: string;
  associationCode: string;
  businessType: string;
  businessAddress: string;
  contactNumber: string;
  sex: string;
  birthDate: string;
  civilStatus: string;
  birthPlace: string;
  residentialAddress: string;
  registeredBarangay: string;
  emergencyContactName: string;
  emergencyContactAddress: string;
  emergencyContactNumber: string;
  expiryDate: string;
  /** Map pin as "lat,lng" (blank or absent = none). Not a duplicate-rule detail; never printed. */
  businessLocation?: string;
};

export type VendorField = keyof VendorFields;
export type FieldErrors = Partial<Record<VendorField, string>>;

export const VENDOR_FIELDS: readonly VendorField[] = [
  "fullName",
  "associationCode",
  "businessType",
  "businessAddress",
  "contactNumber",
  "sex",
  "birthDate",
  "civilStatus",
  "birthPlace",
  "residentialAddress",
  "registeredBarangay",
  "emergencyContactName",
  "emergencyContactAddress",
  "emergencyContactNumber",
  "expiryDate",
  "businessLocation",
];

/** Max lengths of the free-text fields (after trimming and collapsing spaces). */
export const TEXT_LIMITS = {
  businessType: 80,
  businessAddress: 200,
  civilStatus: 40,
  birthPlace: 120,
  residentialAddress: 200,
  registeredBarangay: 80,
  emergencyContactName: 80,
  emergencyContactAddress: 200,
} as const;

export const VENDOR_FORM_MESSAGES = {
  nameRequired: "Enter the vendor's full name",
  nameLength: "Name must be 2 to 80 characters",
  nameChars: "Use letters, spaces, and . , ' - only",
  associationRequired: "Select an association",
  businessTypeRequired: "Enter the type of business",
  businessTypeLength: `Type of business must be ${TEXT_LIMITS.businessType} characters or fewer`,
  businessAddressRequired: "Enter the business address",
  businessAddressLength: `Business address must be ${TEXT_LIMITS.businessAddress} characters or fewer`,
  contactFormat: "Enter a PH mobile number (09XXXXXXXXX or +639XXXXXXXXX)",
  sexFormat: "Choose F or M",
  birthDateFormat: "Enter a real date as YYYY-MM-DD",
  birthDatePast: "Date of birth must be in the past",
  civilStatusLength: `Civil status must be ${TEXT_LIMITS.civilStatus} characters or fewer`,
  birthPlaceLength: `Place of birth must be ${TEXT_LIMITS.birthPlace} characters or fewer`,
  residentialAddressLength: `Residential address must be ${TEXT_LIMITS.residentialAddress} characters or fewer`,
  registeredBarangayLength: `Registered barangay must be ${TEXT_LIMITS.registeredBarangay} characters or fewer`,
  emergencyContactNameLength: `Emergency contact name must be ${TEXT_LIMITS.emergencyContactName} characters or fewer`,
  emergencyContactAddressLength: `Emergency contact address must be ${TEXT_LIMITS.emergencyContactAddress} characters or fewer`,
  emergencyContactNumberFormat: "Enter a PH mobile number (09XXXXXXXXX or +639XXXXXXXXX)",
  expiryRequired: "Enter the accreditation expiry date",
  expiryFormat: "Enter a real date as YYYY-MM-DD",
  expiryFuture: "Expiry date must be after today",
  businessLocationFormat: "Pick the business location on the map again",
  /** ci-location-live-view (D3): the address is fixed once the vendor is registered. */
  businessAddressLocked: "The business address can't be changed after the vendor is registered",
  /** ci-location-live-view (D1, D3): only the inspector app's CI Location sets the pin. */
  businessLocationLocked: "The pin is set with CI Location in the app",
} as const;

export const DUPLICATE_REASON = "A vendor with the same details is already registered in this association";
export const EXHAUSTED_REASON = "No more vendor IDs are available for this year";

/** Per-row import warnings: the row is imported with the value left empty. */
export const IMPORT_WARNINGS = {
  contact: "Contact number is not a PH mobile number — left empty",
  emergencyContactNumber: "Emergency contact number is not a PH mobile number — left empty",
  birthDate: "Date of birth is not a valid date — left empty",
  sex: "Sex is not F or M — left empty",
  businessType: "Type of business is missing",
  businessAddress: "Business address is missing",
} as const;

// Letters (including accented Latin letters such as ñ), spaces, and . , ' -
// (commas: association lists write names as "LAST, FIRST MIDDLE").
const NAME_CHARS = /^[A-Za-zÀ-ÖØ-öø-ÿ .,'-]+$/;
const PH_MOBILE = /^(09\d{9}|\+639\d{9})$/;
/**
 * Association codes as written in the sheet titles, e.g. `(ABC)` or `(SAVE-A)`: upper-case letters,
 * digits and inner single dashes, max 20 characters. Use `isAssociationCode` (it also rejects `--`).
 * Same rule as the portal's `association-sheet.ts`.
 */
export const ASSOCIATION_CODE = /^[A-Z0-9](?:[A-Z0-9-]{0,18}[A-Z0-9])?$/;

/** True for an already normalized (upper-cased) association code. */
export function isAssociationCode(code: string): boolean {
  return ASSOCIATION_CODE.test(code) && !code.includes("--");
}
export const MAX_ASSOCIATION_NAME = 120;

/** Removes spaces and dashes from a phone number. */
export function normalizePhone(raw: string): string {
  return raw.replace(/[\s-]/g, "");
}

export function isValidPhMobile(raw: string): boolean {
  return PH_MOBILE.test(normalizePhone(raw));
}

/** Trims and collapses runs of whitespace. */
export function cleanText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** Lower-cased, trimmed, whitespace-collapsed key used for duplicate detection. */
export function normalizeKey(value: string): string {
  return cleanText(value).toLowerCase();
}

export function normalizeAssociationCode(value: string): string {
  return value.trim().toUpperCase();
}

/** Spreadsheet placeholders for "no value". */
const EMPTY_MARKERS = new Set(["n/a", "na", "none", "-", "--", "?", "nil"]);

/** Trimmed text, or "" for blanks and placeholders such as `N/A`. */
export function optionalText(value: string): string {
  const text = cleanText(value);
  return EMPTY_MARKERS.has(text.toLowerCase()) ? "" : text;
}

export function parseSex(value: string): Sex | null {
  const v = optionalText(value).toUpperCase();
  if (v === "F" || v === "FEMALE") return "F";
  if (v === "M" || v === "MALE") return "M";
  return null;
}

function checkName(raw: string): string | undefined {
  const m = VENDOR_FORM_MESSAGES;
  const name = cleanText(raw);
  if (!name) return m.nameRequired;
  if (name.length < 2 || name.length > 80) return m.nameLength;
  if (!NAME_CHARS.test(name)) return m.nameChars;
  return undefined;
}

function checkBirthDate(raw: string, today: IsoDateParts): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  if (!parseIsoDate(value)) return VENDOR_FORM_MESSAGES.birthDateFormat;
  if ((daysFrom(value, today) ?? 1) > 0) return VENDOR_FORM_MESSAGES.birthDatePast;
  return undefined;
}

function checkLength(value: string, field: keyof typeof TEXT_LIMITS): boolean {
  return cleanText(value).length <= TEXT_LIMITS[field];
}

function checkEmergencyLengths(values: VendorFields, errors: FieldErrors): void {
  const m = VENDOR_FORM_MESSAGES;
  if (!checkLength(values.emergencyContactName, "emergencyContactName")) {
    errors.emergencyContactName = m.emergencyContactNameLength;
  }
  if (!checkLength(values.emergencyContactAddress, "emergencyContactAddress")) {
    errors.emergencyContactAddress = m.emergencyContactAddressLength;
  }
}

export type ValidateVendorOptions = {
  /**
   * Skip the "expiry after today" rule (format and required rules still apply). Defaults to
   * `allowPastExpiry()`: true only in the Functions emulator, for testing expired QR codes.
   */
  allowPastExpiry?: boolean;
};

/** Validates the registration form (`issueVendor`, `updateVendor`). Optional fields may be blank. */
export function validateVendorFields(
  values: VendorFields,
  today: IsoDateParts,
  options: ValidateVendorOptions = {},
): FieldErrors {
  const pastExpiryOk = options.allowPastExpiry ?? allowPastExpiry();
  const m = VENDOR_FORM_MESSAGES;
  const errors: FieldErrors = {};

  const nameError = checkName(values.fullName);
  if (nameError) errors.fullName = nameError;

  if (!isAssociationCode(normalizeAssociationCode(values.associationCode))) {
    errors.associationCode = m.associationRequired;
  }

  if (!cleanText(values.businessType)) errors.businessType = m.businessTypeRequired;
  else if (!checkLength(values.businessType, "businessType")) errors.businessType = m.businessTypeLength;

  if (!cleanText(values.businessAddress)) errors.businessAddress = m.businessAddressRequired;
  else if (!checkLength(values.businessAddress, "businessAddress")) errors.businessAddress = m.businessAddressLength;

  const phone = values.contactNumber.trim();
  if (phone && !isValidPhMobile(phone)) errors.contactNumber = m.contactFormat;

  if (values.sex.trim() && parseSex(values.sex) === null) errors.sex = m.sexFormat;

  const birthError = checkBirthDate(values.birthDate, today);
  if (birthError) errors.birthDate = birthError;

  if (!checkLength(values.civilStatus, "civilStatus")) errors.civilStatus = m.civilStatusLength;
  if (!checkLength(values.birthPlace, "birthPlace")) errors.birthPlace = m.birthPlaceLength;
  if (!checkLength(values.residentialAddress, "residentialAddress")) {
    errors.residentialAddress = m.residentialAddressLength;
  }
  if (!checkLength(values.registeredBarangay, "registeredBarangay")) {
    errors.registeredBarangay = m.registeredBarangayLength;
  }
  checkEmergencyLengths(values, errors);
  const emergencyPhone = values.emergencyContactNumber.trim();
  if (emergencyPhone && !isValidPhMobile(emergencyPhone)) {
    errors.emergencyContactNumber = m.emergencyContactNumberFormat;
  }

  const location = (values.businessLocation ?? "").trim();
  if (location && parseBusinessLocation(location) === null) {
    errors.businessLocation = m.businessLocationFormat;
  }

  const expiry = values.expiryDate.trim();
  if (!expiry) errors.expiryDate = m.expiryRequired;
  else if (!parseIsoDate(expiry)) errors.expiryDate = m.expiryFormat;
  else if (!pastExpiryOk && (daysFrom(expiry, today) ?? 0) <= 0) errors.expiryDate = m.expiryFuture;

  return errors;
}

/**
 * ci-location-live-view (D3, Q10): `issueVendor` refuses a pin. Anything other than an absent,
 * `null` or blank `businessLocation` is a field error (older portal builds send `null`). Pure.
 */
export function issueLocationError(data: Record<string, unknown>): FieldErrors {
  const value = data.businessLocation;
  if (value === undefined || value === null) return {};
  if (typeof value === "string" && !value.trim()) return {};
  return { businessLocation: VENDOR_FORM_MESSAGES.businessLocationLocked };
}

export function hasErrors(errors: FieldErrors): boolean {
  return Object.values(errors).some(Boolean);
}

/** "Name must be 2 to 80 characters; Select an association" — the skipped-row reason format. */
export function describeErrors(errors: FieldErrors): string {
  return VENDOR_FIELDS.map((f) => errors[f]).filter(Boolean).join("; ");
}

/** Philippine bounds for a business pin (catches swapped or garbage coordinates). */
export const PH_BOUNDS = { south: 4.5, north: 21.5, west: 116, east: 127 } as const;
const LOCATION = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

/**
 * "lat,lng" inside the Philippines, normalized to 6 decimals ("10.293400,123.901200"); null when
 * malformed or outside. Same rule as the portal's `business-location.ts`.
 */
export function parseBusinessLocation(raw: string): string | null {
  const match = LOCATION.exec(raw);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  const b = PH_BOUNDS;
  if (!(lat >= b.south && lat <= b.north && lng >= b.west && lng <= b.east)) return null;
  return `${lat.toFixed(6)},${lng.toFixed(6)}`;
}

/** Validated, normalized vendor values ready to store (association name is added by the caller). */
export type PreparedVendor = {
  fullName: string;
  fullNameKey: string;
  associationCode: string;
  businessType: string;
  businessAddress: string;
  contactNumber: string | null;
  sex: Sex | null;
  birthDate: string | null;
  civilStatus: string | null;
  birthPlace: string | null;
  residentialAddress: string | null;
  registeredBarangay: string | null;
  emergencyContactName: string | null;
  emergencyContactAddress: string | null;
  emergencyContactNumber: string | null;
  expiryDate: string;
  businessLocation: string | null;
};

function orNull(value: string): string | null {
  const text = optionalText(value);
  return text ? text : null;
}

/** Normalizes values that already passed `validateVendorFields`. */
export function prepareVendor(values: VendorFields): PreparedVendor {
  const fullName = cleanText(values.fullName);
  const phone = normalizePhone(values.contactNumber.trim());
  const birthDate = values.birthDate.trim();
  const emergencyPhone = normalizePhone(values.emergencyContactNumber.trim());
  return {
    fullName,
    fullNameKey: normalizeKey(fullName),
    associationCode: normalizeAssociationCode(values.associationCode),
    businessType: cleanText(values.businessType),
    businessAddress: cleanText(values.businessAddress),
    contactNumber: phone ? phone : null,
    sex: parseSex(values.sex),
    birthDate: birthDate ? birthDate : null,
    civilStatus: orNull(values.civilStatus),
    birthPlace: orNull(values.birthPlace),
    residentialAddress: orNull(values.residentialAddress),
    registeredBarangay: orNull(values.registeredBarangay),
    emergencyContactName: orNull(values.emergencyContactName),
    emergencyContactAddress: orNull(values.emergencyContactAddress),
    emergencyContactNumber: emergencyPhone ? emergencyPhone : null,
    expiryDate: values.expiryDate.trim(),
    businessLocation: (values.businessLocation ?? "").trim() ? parseBusinessLocation(values.businessLocation ?? "") : null,
  };
}

export type ImportRowOutcome =
  | { ok: true; vendor: PreparedVendor; warnings: string[] }
  | { ok: false; reason: string };

/**
 * Validates and normalizes one imported row. Only the name, the association, and text lengths can
 * skip a row; an invalid contact number, birth date or sex is stored empty with a warning, and a
 * missing type of business / business address is stored empty with a warning.
 */
export function prepareImportRow(values: VendorFields, today: IsoDateParts): ImportRowOutcome {
  const m = VENDOR_FORM_MESSAGES;
  const errors: FieldErrors = {};
  const nameError = checkName(values.fullName);
  if (nameError) errors.fullName = nameError;
  if (!isAssociationCode(normalizeAssociationCode(values.associationCode))) {
    errors.associationCode = m.associationRequired;
  }
  if (!checkLength(values.businessType, "businessType")) errors.businessType = m.businessTypeLength;
  if (!checkLength(values.businessAddress, "businessAddress")) errors.businessAddress = m.businessAddressLength;
  if (!checkLength(values.civilStatus, "civilStatus")) errors.civilStatus = m.civilStatusLength;
  if (!checkLength(values.birthPlace, "birthPlace")) errors.birthPlace = m.birthPlaceLength;
  if (!checkLength(values.residentialAddress, "residentialAddress")) {
    errors.residentialAddress = m.residentialAddressLength;
  }
  if (!checkLength(values.registeredBarangay, "registeredBarangay")) {
    errors.registeredBarangay = m.registeredBarangayLength;
  }
  checkEmergencyLengths(values, errors);
  if (hasErrors(errors)) return { ok: false, reason: describeErrors(errors) };

  const warnings: string[] = [];
  const contact = optionalText(values.contactNumber);
  let contactNumber = contact;
  if (contact && !isValidPhMobile(contact)) {
    contactNumber = "";
    warnings.push(IMPORT_WARNINGS.contact);
  }
  const emergency = optionalText(values.emergencyContactNumber);
  let emergencyContactNumber = emergency;
  if (emergency && !isValidPhMobile(emergency)) {
    emergencyContactNumber = "";
    warnings.push(IMPORT_WARNINGS.emergencyContactNumber);
  }
  const birth = optionalText(values.birthDate);
  let birthDate = birth;
  if (birth && checkBirthDate(birth, today)) {
    birthDate = "";
    warnings.push(IMPORT_WARNINGS.birthDate);
  }
  const sexText = optionalText(values.sex);
  if (sexText && parseSex(sexText) === null) warnings.push(IMPORT_WARNINGS.sex);
  if (!cleanText(values.businessType)) warnings.push(IMPORT_WARNINGS.businessType);
  if (!cleanText(values.businessAddress)) warnings.push(IMPORT_WARNINGS.businessAddress);

  return {
    ok: true,
    vendor: prepareVendor({ ...values, contactNumber, emergencyContactNumber, birthDate, sex: sexText }),
    warnings,
  };
}

/**
 * Every vendor detail the duplicate rule compares. Not compared: `expiryDate` (an issue-time default,
 * not a personal detail), photo, ID, QR, status and audit fields.
 */
export const DUPLICATE_FIELDS = [
  "fullNameKey",
  "associationCode",
  "businessType",
  "businessAddress",
  "contactNumber",
  "sex",
  "birthDate",
  "civilStatus",
  "birthPlace",
  "residentialAddress",
  "registeredBarangay",
  "emergencyContactName",
  "emergencyContactAddress",
  "emergencyContactNumber",
] as const satisfies readonly (keyof PreparedVendor)[];

export type DuplicateFields = { [K in (typeof DUPLICATE_FIELDS)[number]]?: string | null };

/** Case-, space- and blank-insensitive form of one detail; null, undefined and "" are all "". */
function detailKey(value: unknown): string {
  return typeof value === "string" ? normalizeKey(value) : "";
}

/**
 * Duplicate rule: two vendors are duplicates only when EVERY detail in `DUPLICATE_FIELDS` is the
 * same, ignoring case and extra spaces (blank equals only blank). Same name and association with a
 * different business type, address, contact, birth date, … is a different vendor. Old docs that
 * lack an optional field count it as blank.
 */
export function isDuplicateOf(a: DuplicateFields, b: DuplicateFields): boolean {
  return DUPLICATE_FIELDS.every((field) => detailKey(a[field]) === detailKey(b[field]));
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Reads the vendor fields from untrusted callable data; non-string values become "" (and fail validation where required). */
export function readVendorFields(data: Record<string, unknown>): VendorFields {
  return {
    fullName: str(data.fullName),
    associationCode: str(data.associationCode),
    businessType: str(data.businessType),
    businessAddress: str(data.businessAddress),
    contactNumber: str(data.contactNumber),
    sex: str(data.sex),
    birthDate: str(data.birthDate),
    civilStatus: str(data.civilStatus),
    birthPlace: str(data.birthPlace),
    residentialAddress: str(data.residentialAddress),
    registeredBarangay: str(data.registeredBarangay),
    emergencyContactName: str(data.emergencyContactName),
    emergencyContactAddress: str(data.emergencyContactAddress),
    emergencyContactNumber: str(data.emergencyContactNumber),
    expiryDate: str(data.expiryDate),
    businessLocation: str(data.businessLocation),
  };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
