/** Firestore document shapes and the JSON shapes returned by callables. */
import type { Timestamp } from "firebase-admin/firestore";
import { accountStatus } from "./activation.js";
import type { OfficerRecord } from "./auth.js";
import type { FieldCheck } from "./printed-card.js";
import { normalizeRoles, type AccountRole } from "./roles.js";
import type { Sex } from "./validation.js";

export type VendorSource = "manual" | "import";
export type VendorStatus = "active" | "revoked";

/** `associations/{code}` — upserted by `importVendors` from the sheet titles `(CODE) NAME`. */
export type AssociationDoc = {
  code: string;
  name: string;
  createdAt: Timestamp;
};

/** `vendors/{vendorId}` */
export type VendorDoc = {
  id: string;
  fullName: string;
  fullNameKey: string;
  associationCode: string;
  /** Denormalized from `associations/{code}` at issue time (shown on the ID card). */
  associationName: string;
  businessType: string;
  businessAddress: string;
  contactNumber: string | null;
  sex: Sex | null;
  /** `YYYY-MM-DD` or null. Age is computed from it, never stored. */
  birthDate: string | null;
  civilStatus: string | null;
  birthPlace: string | null;
  residentialAddress: string | null;
  registeredBarangay: string | null;
  /** Printed on the back of the ID card; never in the scanner summary. */
  emergencyContactName?: string | null;
  emergencyContactAddress?: string | null;
  emergencyContactNumber?: string | null;
  expiryDate: string;
  photoPath: string | null;
  issuedAt: Timestamp;
  issuedBy: string;
  source: VendorSource;
  importName?: string;
  status: VendorStatus;
  /** Current signed QR token; older tokens for this vendor verify as `mismatch`. */
  qrToken: string | null;
  /** Set by `updateVendor`. */
  updatedAt?: Timestamp;
  updatedBy?: string;
};

/** `counters/vendor-{YYYY}` */
export type CounterDoc = { last: number };

export type AssociationDto = { code: string; name: string };

/**
 * Vendor as returned to officers. Matches the portal's `Vendor` type except `photoPath` (a Storage
 * path the app resolves with `getDownloadURL`) instead of `photoUri`.
 */
export type VendorDto = {
  id: string;
  fullName: string;
  associationCode: string;
  associationName: string;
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
  photoPath: string | null;
  /** ISO timestamp. */
  issuedAt: string;
  source: VendorSource;
  importName?: string;
  status: VendorStatus;
  qrToken: string | null;
};

/** Identifies an imported row: the sheet name and its 1-based row number in that sheet. */
export type RowRef = { sheet: string; row: number };
/** The vendor (or earlier row in the same file) a skipped duplicate row matched. */
export type DuplicateOf = {
  /** Stored vendor ID, or null when the match is an earlier row in the same file. */
  id: string | null;
  fullName: string;
  /** Set when `id` is null: the earlier row's sheet and row number. */
  sheet?: string;
  row?: number;
};
export type SkippedRow = RowRef & {
  reason: string;
  /** The skipped row's name from the sheet (set for duplicate skips). */
  fullName?: string;
  /** Only set for duplicate skips. */
  duplicateOf?: DuplicateOf;
};
export type RowWarning = RowRef & { message: string };

export type ImportResultDto = {
  created: VendorDto[];
  skipped: SkippedRow[];
  warnings: RowWarning[];
  associations: AssociationDto[];
  sourceName: string;
  /** The expiry given to every vendor created by this import (import date + 1 year, Asia/Manila). */
  expiryDate: string;
};

export type OfficerProfileDto = {
  uid: string;
  name: string;
  email: string;
  desk: string;
  deskPrinter: string;
  active: boolean;
  createdAt: string | null;
  /** Effective roles: claims ∩ `officers/{uid}.roles` (claims only for docs without `roles`). */
  roles: AccountRole[];
};

/** The one live activation token of an account (hash only; the raw token is never stored). */
export type AccountActivation = {
  tokenHash: string;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  createdBy: string;
};

/** `officers/{uid}`: the staff account document. Fields after `createdAt` are optional (legacy docs). */
export type AccountDoc = Omit<OfficerRecord, "createdAt"> & {
  createdAt?: Timestamp | null;
  /** Missing = legacy account made with the grant-officer CLI. */
  createdVia?: "cli" | "admin";
  createdBy?: string;
  updatedAt?: Timestamp;
  updatedBy?: string;
  /** First successful redemption (web or mobile). */
  activatedAt?: Timestamp | null;
  passwordSetAt?: Timestamp | null;
  activation?: AccountActivation | null;
  deactivatedAt?: Timestamp | null;
  deactivatedBy?: string | null;
  /**
   * Set whenever `admin` or `superAdmin` is newly added: the granting uid, `'cli'` (grant-officer)
   * or `'migration'` (migrate-admin-tiers). Missing on an admin = a legacy CLI admin from before the
   * tiers (the migration's promote candidates).
   */
  adminGrantedBy?: string;
  adminGrantedAt?: Timestamp;
};

export type ActivationChannel = "web" | "mobile";

/** `activationTokens/{sha256Hex(token)}` (no client access). */
export type ActivationTokenDoc = {
  uid: string;
  createdAt: Timestamp;
  createdBy: string;
  expiresAt: Timestamp;
  usedAt: Timestamp | null;
  usedVia: ActivationChannel | null;
  /** Set by regenerateActivation / setAccountActive(false). */
  revokedAt: Timestamp | null;
};

export type DeviceStatus = "active" | "locked" | "revoked";

/** `staffDevices/{deviceId}`: a phone enrolled for PIN sign-in (no client access). */
export type StaffDeviceDoc = {
  uid: string;
  label: string;
  createdAt: Timestamp;
  /** sha256Hex(deviceSecret); the secret itself exists only on the phone. */
  secretHash: string;
  /** `scrypt$N$r$p$<saltB64>$<hashB64>`. */
  pinHash: string;
  failedAttempts: number;
  status: DeviceStatus;
  lastSignInAt: Timestamp | null;
  revokedAt: Timestamp | null;
};

export type AccountStatus = "pending" | "activation-expired" | "active" | "deactivated";

export type EnrolledDeviceDto = { label: string; lastSignInAt: string | null; status: DeviceStatus };

export type AccountDto = {
  uid: string;
  name: string;
  email: string;
  roles: AccountRole[];
  status: AccountStatus;
  active: boolean;
  createdAt: string | null;
  activatedAt: string | null;
  /** ISO expiry of the live activation token, or null. */
  activationExpiresAt: string | null;
  enrolledDevice: EnrolledDeviceDto | null;
  createdVia: "cli" | "admin";
};

/** Returned once by createAccount / regenerateActivation; only its hash is stored. */
export type ActivationDto = { token: string; expiresAt: string };

export type AccountWithActivationDto = { account: AccountDto; activation: ActivationDto };

export type CheckActivationDto = {
  name: string;
  email: string;
  emailMasked: string;
  roles: AccountRole[];
  expiresAt: string;
};

export type RedeemWebDto = { email: string; roles: AccountRole[] };

export type RedeemMobileDto = {
  uid: string;
  deviceId: string;
  deviceSecret: string;
  customToken: string;
  name: string;
  email: string;
  roles: AccountRole[];
};

export type SignInWithPinDto = { customToken: string };

function iso(ts: { toDate(): Date } | null | undefined): string | null {
  return ts ? ts.toDate().toISOString() : null;
}

/** The account as shown in User Accounts. `device` is the account's non-revoked device, if any. */
export function toAccountDto(uid: string, doc: AccountDoc, device: StaffDeviceDoc | null, now: Date): AccountDto {
  const roles = normalizeRoles(Array.isArray(doc.roles) ? doc.roles : []);
  const liveActivation = doc.activation && doc.activation.expiresAt.toMillis() > now.getTime() ? doc.activation : null;
  return {
    uid,
    name: doc.name ?? "",
    email: doc.email ?? "",
    roles,
    status: accountStatus(doc, now),
    active: doc.active === true,
    createdAt: iso(doc.createdAt),
    activatedAt: iso(doc.activatedAt),
    activationExpiresAt: liveActivation ? iso(liveActivation.expiresAt) : null,
    enrolledDevice:
      device && device.status !== "revoked"
        ? { label: device.label, lastSignInAt: iso(device.lastSignInAt), status: device.status }
        : null,
    createdVia: doc.createdVia ?? "cli",
  };
}

export type NextVendorIdDto = { id: string | null };

export type PassStatus =
  | "valid"
  | "expired"
  | "tampered"
  | "not-registered"
  | "revoked"
  | "mismatch"
  /** A genuine QR whose registered vendor ID differs from the Vendor ID printed on the card. */
  | "id-mismatch";

/** Pass status of a QR's owner, reported with `id-mismatch` (for the scanner's Vendor profile). */
export type OwnerStatus = "valid" | "expired" | "revoked";

/** What a scanner may see about a vendor: never birth date, addresses, contact number or emergency contact. */
export type PassVendorSummary = Pick<
  VendorDto,
  "id" | "fullName" | "associationName" | "businessType" | "expiryDate" | "photoPath"
>;

export type VerifyPassDto = {
  status: PassStatus;
  vendor?: PassVendorSummary;
  /** ISO timestamp. */
  checkedAt: string;
  /** The `scans/{id}` audit doc this check wrote (used by `recordScanAction`). */
  scanId: string;
  /** Echo of the normalized (trimmed, upper-cased) printed Vendor ID, when the request had one. */
  printedId?: string;
  /** Only for `id-mismatch`: the pass status of the QR's owner (`vendor`). */
  ownerStatus?: OwnerStatus;
  /**
   * Only when the request had `printed` (card details read by OCR) and the QR owner's record was
   * compared: match / mismatch / unread per field. Never echoes the printed text.
   */
  fieldChecks?: FieldCheck[];
};

/** What anyone holding a card may see (`getPublicPass`): the details printed on it, the photo and the live status. */
export type PublicPassDto = Pick<VendorDto, "id" | "fullName" | "associationName" | "businessType" | "expiryDate"> & {
  status: OwnerStatus;
  /** JPEG data URI (at most 480 px, no metadata), or null without a readable photo. */
  photo: string | null;
};

/** How the scanner identified the vendor: a scanned QR token, or a typed Vendor ID. */
export type ScanMethod = "qr" | "manual";

/** `lookupPass` result: the same shape as `verifyPass`, plus the method. */
export type LookupPassDto = VerifyPassDto & { method: "manual" };

/** Follow-up recorded on a scan by the staff member who made it (`recordScanAction`). */
export type ScanAction = "inspected" | "renewal-flagged" | "reported";

export type ScanActionDto = {
  scanId: string;
  action: ScanAction;
  /** ISO timestamp. */
  actionAt: string;
  /** True when a report photo was stored and linked to the scan (scan-report-photo). */
  reportPhoto?: boolean;
};

/** `scans/{autoId}` audit record (no client access). */
export type ScanDoc = {
  /** Vendor ID from the token (QR) or the typed ID (manual); null for a tampered QR. */
  tokenId: string | null;
  status: PassStatus;
  /** Absent on scans written before the scanner app existed (all of those were QR checks). */
  method?: ScanMethod;
  /** The Vendor ID typed from the printed card for a QR check (normalized), or null. Absent on older scans. */
  printedId?: string | null;
  /** Per-field result of comparing the printed card with the QR owner (field + status only), or null. */
  fieldChecks?: FieldCheck[] | null;
  scannedBy: string;
  at: Timestamp;
  /** Set once by `recordScanAction`. */
  action?: ScanAction;
  actionBy?: string;
  actionAt?: Timestamp;
  /** Storage path of the photo sent with a `reported` action (`scan-reports/{scanId}/{requestId}.jpg`). */
  reportPhotoPath?: string;
};

export function toVendorDto(doc: VendorDoc): VendorDto {
  const dto: VendorDto = {
    id: doc.id,
    fullName: doc.fullName,
    associationCode: doc.associationCode ?? "",
    associationName: doc.associationName ?? "",
    businessType: doc.businessType ?? "",
    businessAddress: doc.businessAddress ?? "",
    contactNumber: doc.contactNumber ?? null,
    sex: doc.sex ?? null,
    birthDate: doc.birthDate ?? null,
    civilStatus: doc.civilStatus ?? null,
    birthPlace: doc.birthPlace ?? null,
    residentialAddress: doc.residentialAddress ?? null,
    registeredBarangay: doc.registeredBarangay ?? null,
    emergencyContactName: doc.emergencyContactName ?? null,
    emergencyContactAddress: doc.emergencyContactAddress ?? null,
    emergencyContactNumber: doc.emergencyContactNumber ?? null,
    expiryDate: doc.expiryDate,
    photoPath: doc.photoPath ?? null,
    issuedAt: doc.issuedAt.toDate().toISOString(),
    source: doc.source,
    status: doc.status ?? "active",
    qrToken: doc.qrToken ?? null,
  };
  if (doc.importName) dto.importName = doc.importName;
  return dto;
}

/** The scanner-safe subset of a vendor (AI5). */
export function toPassVendorSummary(doc: VendorDoc): PassVendorSummary {
  return {
    id: doc.id,
    fullName: doc.fullName,
    associationName: doc.associationName ?? "",
    businessType: doc.businessType ?? "",
    expiryDate: doc.expiryDate,
    photoPath: doc.photoPath ?? null,
  };
}
