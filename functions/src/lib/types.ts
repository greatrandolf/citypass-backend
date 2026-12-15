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
  /** Map pin "lat,lng" (6 decimals) or null; absent on vendors saved before it existed. */
  businessLocation?: string | null;
  photoPath: string | null;
  issuedAt: Timestamp;
  issuedBy: string;
  source: VendorSource;
  importName?: string;
  status: VendorStatus;
  /** Current signed QR token; older tokens for this vendor verify as `mismatch`. */
  qrToken: string | null;
  /** Set by `updateVendor` and `setVendorStatus`. */
  updatedAt?: Timestamp;
  updatedBy?: string;
  /** Set by `setVendorStatus` when deactivated (status `revoked`); cleared to null on restore. */
  deactivatedAt?: Timestamp | null;
  deactivatedBy?: string | null;
  /**
   * ci-location-verification: set by `setVerifiedLocation` when an inspector verified the pin on site;
   * cleared to null by `updateVendor` when the pin changes. Absent/null with a pin = "set in portal".
   */
  locationVerification?: LocationVerificationDoc | null;
};

/** How a vendor's pin was verified on site (ci-location-verification). */
export type LocationVerificationDoc = {
  method: "on-site";
  byUid: string;
  byName: string;
  at: Timestamp;
  /** GPS accuracy radius of the fix, metres (0 < a ≤ 50). */
  accuracyM: number;
  /** Storage path of the storefront photo (`ci-location-photos/{vendorId}/{requestId}.jpg`). */
  photoPath: string;
  /**
   * ci-location-live-view Addendum B2: whether this save wrote the looked-up address ("lookup") or
   * kept the stored one ("kept"). Absent on verifications saved before the lookup existed.
   */
  addressSource?: AddressSource;
};

/** Where the business address of a CI save came from (Addendum B2). */
export type AddressSource = "lookup" | "kept";

/** `vendors/{id}/locationHistory/{autoId}`: one append-only, server-only pin change. */
export type LocationHistoryDoc = {
  at: Timestamp;
  byUid: string;
  byName: string;
  method: "on-site" | "portal";
  /** Pin before / after ("lat,lng", 6 decimals) or null. */
  previous: string | null;
  next: string | null;
  accuracyM?: number;
  photoPath?: string;
  previousVerification?: { byName: string; at: Timestamp; accuracyM: number; photoPath: string } | null;
  /** On-site saves (Addendum B2): the business address before this save (unchanged when "kept"). */
  previousAddress?: string;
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
  businessLocation: string | null;
  photoPath: string | null;
  /** ISO timestamp. */
  issuedAt: string;
  source: VendorSource;
  importName?: string;
  status: VendorStatus;
  qrToken: string | null;
  /** ci-location-verification: the on-site verification of the pin, or null (never the uid or photo path). */
  locationVerification: VendorLocationVerificationDto | null;
};

/** What officers see of an on-site verification. */
export type VendorLocationVerificationDto = { byName: string; at: string; accuracyM: number; hasPhoto: boolean };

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
  /** Only when the vendor was checked more than 300 m from their pin; the check was logged as a report. */
  offSite?: { distanceM: number; limitM: number };  /**
   * ci-pending-status D1/D3: true when the vendor's location was verified on site (a pin plus a
   * well-formed on-site verification). Only with `vendor`; absent without one.
   */
  locationVerified?: boolean;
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
  /** True when a report note was stored (inspector-reports-log). */
  note?: boolean;
  /** True when a report location was stored (inspector-reports-log). */
  location?: boolean;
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
  /** off-site-vending-report: when the scanner added the captured photo to the logged off-site report. */
  offSitePhotoAt?: Timestamp;
  /** Inspector's note sent with a `reported` action (trimmed, at most 500 characters). */
  reportNote?: string;
  /** Where the report was made (best effort, from the scanner app). */
  reportLocation?: ReportLocation;
  /**
   * Set by `verifyPass` when the vendor was checked more than 300 m from their pinned business
   * location (off-site-vending-report); the scan is then logged as a report automatically.
   */
  offSite?: OffSiteDoc;
  /** Investigation state of a report; absent on reports made before inspector-reports-log (= `new`). */
  investigation?: InvestigationDoc;
};

/** An off-site finding: rounded distance, the limit, and the vendor's pinned location. */
export type OffSiteDoc = { distanceM: number; limitM: number; designated: { lat: number; lng: number } };

/** Where a report was made: WGS84 degrees (5 decimals) and the accuracy radius in metres, or null. */
export type ReportLocation = { lat: number; lng: number; accuracyM: number | null };

/** Investigation state of a report (inspector-reports-log D4). */
export type InvestigationStatus = "new" | "investigating" | "resolved";

export type InvestigationDoc = { status: InvestigationStatus; updatedAt: Timestamp; updatedBy: string };

/** `scans/{scanId}/investigationNotes/{autoId}`: one append-only entry of the investigation history. */
export type InvestigationNoteDoc = {
  by: string;
  at: Timestamp;
  /** Officer note; "" for a status change without a note. */
  text: string;
  /** Status before and after; both null for a note-only entry. */
  from: InvestigationStatus | null;
  to: InvestigationStatus | null;
};

/** The scan results that can be reported (the `reported` action's statuses). */
/** Report results: a failed check, or `off-site` (a genuine card checked more than 300 m from the vendor's pin). */
export type ReportableStatus = "not-registered" | "tampered" | "mismatch" | "revoked" | "id-mismatch" | "off-site";

/** One row of the portal's Inspection Reports log. Never contains private vendor fields or photo bytes. */
export type ScanReportSummaryDto = {
  scanId: string;
  /** ISO time of the check (`scans.at`). */
  scannedAt: string;
  /** ISO time of the report (`scans.actionAt`). */
  reportedAt: string;
  status: ReportableStatus;
  /** `tokenId ?? printedId`. */
  checkedId: string | null;
  printedId: string | null;
  /** From `vendors/{tokenId}` when it exists. */
  vendorName: string | null;
  /** `officers/{uid}.name`, "" when unknown. */
  reporter: { uid: string; name: string };
  /** First 140 characters of the inspector's note. */
  notePreview: string | null;
  hasPhoto: boolean;
  hasLocation: boolean;
  investigationStatus: InvestigationStatus;
};

/** What an officer may see about the vendor of a report (no birth date, addresses or contact numbers). */
export type ReportVendorDto = {
  id: string;
  fullName: string;
  associationName: string;
  businessType: string;
  expiryDate: string;
  status: VendorStatus;
  /** ci-pending-status D9: the vendor's location was verified on site (D1). */
  locationVerified: boolean;
};

export type InvestigationNoteDto = {
  at: string;
  byName: string;
  text: string;
  from: InvestigationStatus | null;
  to: InvestigationStatus | null;
};

export type ScanReportDetailDto = ScanReportSummaryDto & {
  method: ScanMethod;
  note: string | null;
  location: ReportLocation | null;
  /** Only on an off-site report: how far the check was from the vendor's pin, the limit, and the pin. */
  offSite: OffSiteDoc | null;
  fieldChecks: FieldCheck[] | null;
  vendor: ReportVendorDto | null;
  investigation: { status: InvestigationStatus; updatedAt: string | null; updatedByName: string | null };
  /** Newest first, at most 100. */
  notes: InvestigationNoteDto[];
};

export type ListScanReportsDto = { reports: ScanReportSummaryDto[]; truncated: boolean };

export type ScanReportPhotoDto = { photo: string | null };

/** A WGS84 point (degrees). */
export type LatLng = { lat: number; lng: number };

/** Where the vendor's pin came from: verified on site, set in the portal, or no pin (null). */
export type LocationSource = "on-site" | "portal" | null;

/** `getVendorLocation` (inspectors): the scanner-safe vendor summary plus the pin and its source. */
export type CiLocationDto = {
  vendor: PassVendorSummary;
  passStatus: "valid" | "expired";
  location: LatLng | null;
  source: LocationSource;
  verification: { byName: string; at: string; accuracyM: number } | null;
};

/** `setVerifiedLocation` result. */
export type SetVerifiedLocationDto = CiLocationDto & { previousLocation: LatLng | null; movedM: number | null };

/** `getVendorLocationPhoto` result: a re-encoded JPEG data URI, or null without an on-site photo. */
export type VendorLocationPhotoDto = { photo: string | null };

/** Officer view of a verification (no uid, no Storage path); null when absent or malformed. */
export function toVendorLocationVerificationDto(value: unknown): VendorLocationVerificationDto | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<LocationVerificationDoc>;
  if (v.method !== "on-site" || typeof v.byName !== "string" || typeof v.accuracyM !== "number") return null;
  const at = v.at && typeof (v.at as { toDate?: unknown }).toDate === "function" ? v.at.toDate().toISOString() : null;
  if (!at) return null;
  return { byName: v.byName, at, accuracyM: v.accuracyM, hasPhoto: typeof v.photoPath === "string" && v.photoPath.length > 0 };
}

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
    businessLocation: doc.businessLocation ?? null,
    photoPath: doc.photoPath ?? null,
    issuedAt: doc.issuedAt.toDate().toISOString(),
    source: doc.source,
    status: doc.status ?? "active",
    qrToken: doc.qrToken ?? null,
    locationVerification: toVendorLocationVerificationDto(doc.locationVerification),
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
