import { FieldValue } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { daysFrom, manilaDate } from "../lib/dates.js";
import { db, loadOfficer } from "../lib/firebase.js";
import {
  compareCard,
  hasMismatch,
  isIsoDate,
  normalizeOcrVendorId,
  PRINTED_TEXT_MAX,
  type FieldCheck,
  type PrintedCard,
} from "../lib/printed-card.js";
import { verifyQrToken, type QrKeyRing } from "../lib/qr-token.js";
import { keyRing, QR_SIGNING_PRIVATE_KEY } from "../lib/secrets.js";
import {
  toPassVendorSummary,
  type OwnerStatus,
  type PassStatus,
  type ScanMethod,
  type VendorDoc,
  type VerifyPassDto,
} from "../lib/types.js";
import { isPlainObject } from "../lib/validation.js";
import { isVendorId } from "../lib/vendor-id.js";

export type VerifyPassRequest = {
  token: string;
  /** Typed Vendor ID from the printed card (earlier clients). Same as `printed: { vendorId }`. */
  printedId?: string;
  /** Details read from the printed card by on-device OCR. */
  printed?: PrintedCard;
};

export type PassDecision = {
  status: PassStatus;
  tokenId: string | null;
  vendor: VendorDoc | null;
  /** Only for `id-mismatch`: the QR owner's pass status. */
  ownerStatus?: OwnerStatus;
  /** Only when card details were given and the QR owner's record was compared. */
  fieldChecks?: FieldCheck[];
};

export type ParsedVerifyPass = {
  token: unknown;
  /** The normalized printed Vendor ID (from `printed.vendorId` or `printedId`), or null. */
  printedId: string | null;
  /** The validated card details when the request had `printed`, else null. */
  printed: PrintedCard | null;
};

export const PRINTED_ID_MESSAGE = "printedId must look like CEB-VND-YYYY-NNNN.";
export const PRINTED_SHAPE_MESSAGE = "printed must be an object with a vendorId like CEB-VND-YYYY-NNNN.";
export const PRINTED_TEXT_MESSAGE = `printed fields must be text of ${PRINTED_TEXT_MAX} characters or fewer.`;
export const PRINTED_EXPIRY_MESSAGE = "printed.expiryDate must be a date like YYYY-MM-DD.";
export const PRINTED_CONFLICT_MESSAGE = "printedId and printed.vendorId differ.";

/**
 * Normalizes a printed Vendor ID: trim, upper case, spaces around dashes removed, and OCR digit
 * swaps in the year/sequence groups (so `ceb-vnd-2O26-0135` matches `CEB-VND-2026-0135`).
 */
export function normalizePrintedId(value: string): string {
  return normalizeOcrVendorId(value);
}

function parseVendorIdField(raw: unknown, message: string): string {
  const id = typeof raw === "string" ? normalizePrintedId(raw) : undefined;
  if (!isVendorId(id)) throw new HttpsError("invalid-argument", message);
  return id;
}

/** An optional printed text field: absent, null or blank → undefined (unread); else trimmed, ≤ 200 chars. */
function parsePrintedText(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.length > PRINTED_TEXT_MAX) {
    throw new HttpsError("invalid-argument", PRINTED_TEXT_MESSAGE);
  }
  const value = raw.trim();
  return value ? value : undefined;
}

function parsePrinted(raw: unknown): PrintedCard {
  if (!isPlainObject(raw)) throw new HttpsError("invalid-argument", PRINTED_SHAPE_MESSAGE);
  const card: PrintedCard = { vendorId: parseVendorIdField(raw.vendorId, PRINTED_SHAPE_MESSAGE) };
  for (const field of ["fullName", "associationName", "businessType"] as const) {
    const value = parsePrintedText(raw[field]);
    if (value !== undefined) card[field] = value;
  }
  const expiry = parsePrintedText(raw.expiryDate);
  if (expiry !== undefined) {
    if (!isIsoDate(expiry)) throw new HttpsError("invalid-argument", PRINTED_EXPIRY_MESSAGE);
    card.expiryDate = expiry;
  }
  return card;
}

/**
 * Parses a `verifyPass` request. `printed` (card details) and the older `printedId` are optional;
 * absent or null = the pre-printed-ID behaviour. Anything malformed is `invalid-argument`, thrown
 * before any scan doc is written.
 */
export function parseVerifyPassRequest(data: unknown): ParsedVerifyPass {
  if (!isPlainObject(data)) return { token: undefined, printedId: null, printed: null };
  const legacy =
    data.printedId === undefined || data.printedId === null ? null : parseVendorIdField(data.printedId, PRINTED_ID_MESSAGE);
  if (data.printed === undefined || data.printed === null) {
    return { token: data.token, printedId: legacy, printed: null };
  }
  const printed = parsePrinted(data.printed);
  if (legacy !== null && legacy !== printed.vendorId) throw new HttpsError("invalid-argument", PRINTED_CONFLICT_MESSAGE);
  return { token: data.token, printedId: printed.vendorId, printed };
}

/** The owner's pass status from the vendor doc alone: revoked → expired (Asia/Manila) → valid. */
export function ownerStatusOf(vendor: VendorDoc, now: Date): OwnerStatus {
  if (vendor.status === "revoked") return "revoked";
  if ((daysFrom(vendor.expiryDate, manilaDate(now)) ?? -1) < 0) return "expired";
  return "valid";
}

/**
 * Decides a scan result. Order: tampered (format/signature) → when a printed vendor ID is given
 * and differs from the token's ID: not-registered (no vendor doc for the QR) or id-mismatch (with
 * the QR owner's `ownerStatus`) → not-registered (no vendor doc) → any printed card detail that
 * does not match the QR owner's record: id-mismatch → revoked → mismatch (id/exp differ from the
 * doc, or a newer token superseded this one) → expired (exp before today in Asia/Manila; the expiry
 * day itself is still valid) → valid.
 *
 * `printed` is the normalized printed Vendor ID (typed) or the parsed card details (OCR); only the
 * card details produce `fieldChecks`.
 */
export async function decidePass(
  token: unknown,
  ring: QrKeyRing,
  loadVendor: (id: string) => Promise<VendorDoc | null>,
  now: Date,
  printed?: string | PrintedCard | null,
): Promise<PassDecision> {
  const checked = verifyQrToken(token, ring);
  if (!checked.ok) return { status: "tampered", tokenId: null, vendor: null };
  const { id, exp } = checked.payload;
  const vendor = await loadVendor(id);
  const card = typeof printed === "string" ? null : (printed ?? null);
  const printedId = typeof printed === "string" ? printed : (card?.vendorId ?? null);
  const checks = card && vendor ? { fieldChecks: compareCard(card, vendor) } : {};

  if (printedId && printedId !== id) {
    if (!vendor) return { status: "not-registered", tokenId: id, vendor: null };
    return { status: "id-mismatch", tokenId: id, vendor, ownerStatus: ownerStatusOf(vendor, now), ...checks };
  }
  if (!vendor) return { status: "not-registered", tokenId: id, vendor: null };
  if (checks.fieldChecks && hasMismatch(checks.fieldChecks)) {
    return { status: "id-mismatch", tokenId: id, vendor, ownerStatus: ownerStatusOf(vendor, now), ...checks };
  }
  if (vendor.status === "revoked") return { status: "revoked", tokenId: id, vendor, ...checks };
  if (vendor.id !== id || vendor.expiryDate !== exp || vendor.qrToken !== token) {
    return { status: "mismatch", tokenId: id, vendor, ...checks };
  }
  if ((daysFrom(exp, manilaDate(now)) ?? -1) < 0) return { status: "expired", tokenId: id, vendor, ...checks };
  return { status: "valid", tokenId: id, vendor, ...checks };
}

/**
 * For the CityPass scanner app: officers or inspectors only. Every call writes a `scans/{autoId}`
 * audit doc (`method: "qr"`, `printedId` and `fieldChecks`, or null) and returns its ID as `scanId`.
 * Malformed printed data is rejected before any doc is written.
 */
export const verifyPass = callable<VerifyPassRequest, VerifyPassDto>(
  "verifyPass",
  async (request) => {
    const caller = await requireStaff(request.auth, ["officer", "inspector"], loadOfficer);
    const { token, printedId, printed } = parseVerifyPassRequest(request.data);
    const now = new Date();
    const decision = await decidePass(
      token,
      keyRing(),
      async (id) => {
        const snap = await db().collection(COLLECTIONS.vendors).doc(id).get();
        return snap.exists ? (snap.data() as VendorDoc) : null;
      },
      now,
      printed ?? printedId,
    );

    const scan = await db().collection(COLLECTIONS.scans).add({
      tokenId: decision.tokenId,
      status: decision.status,
      method: "qr" satisfies ScanMethod,
      printedId,
      // Field + status only: the printed text itself is never stored.
      fieldChecks: decision.fieldChecks ?? null,
      scannedBy: caller.uid,
      at: FieldValue.serverTimestamp(),
    });

    const result: VerifyPassDto = { status: decision.status, checkedAt: now.toISOString(), scanId: scan.id };
    if (printedId) result.printedId = printedId;
    // Scanner-safe summary only: never birth date, addresses or contact number.
    if (decision.vendor) result.vendor = toPassVendorSummary(decision.vendor);
    if (decision.ownerStatus) result.ownerStatus = decision.ownerStatus;
    if (decision.fieldChecks) result.fieldChecks = decision.fieldChecks;
    return result;
  },
  { secrets: [QR_SIGNING_PRIVATE_KEY] },
);
