/**
 * Reads for the inspector reports log (inspector-reports-log): the range query on `scans`, the
 * `officers` / `vendors` joins and the pure DTO mappers. Responses never carry private vendor fields
 * (birth date, addresses, contact numbers, emergency contact, QR token), Storage paths or photo bytes.
 */
import type { DocumentReference, Firestore, Timestamp } from "firebase-admin/firestore";
import { COLLECTIONS, REPORT_LIST_MAX, REPORT_NOTES_MAX } from "../lib/config.js";
import { isLocationVerified } from "../lib/location-status.js";
import type {
  InvestigationNoteDoc,
  InvestigationStatus,
  ListScanReportsDto,
  ReportableStatus,
  ReportVendorDto,
  ScanDoc,
  ScanReportDetailDto,
  ScanReportSummaryDto,
  VendorDoc,
} from "../lib/types.js";
import type { ReportRange } from "./report-input.js";

/** Characters of the inspector's note shown in a list row. */
export const NOTE_PREVIEW_LENGTH = 140;

/** A scan that carries the `reported` action. */
export type ReportScan = ScanDoc & { action: "reported" };

export function isReport(doc: ScanDoc | null | undefined): doc is ReportScan {
  return !!doc && doc.action === "reported";
}

/** The officer name joined into a DTO: `officers/{uid}.name`, "" when unknown. */
export type NameLookup = ReadonlyMap<string, string>;
/** The report-safe vendor fields by vendor ID. */
export type VendorLookup = ReadonlyMap<string, ReportVendorDto>;

function iso(ts: Timestamp | null | undefined): string {
  return ts ? ts.toDate().toISOString() : "";
}

/** The reporter of a report: `actionBy`, falling back to `scannedBy` (always the same person today). */
export function reporterUid(doc: ScanDoc): string {
  return doc.actionBy ?? doc.scannedBy;
}

export function investigationStatusOf(doc: ScanDoc): InvestigationStatus {
  return doc.investigation?.status ?? "new";
}

/** Only the fields of a vendor doc an officer sees on a report. */
export function toReportVendor(doc: VendorDoc): ReportVendorDto {
  return {
    id: doc.id,
    fullName: doc.fullName,
    associationName: doc.associationName ?? "",
    businessType: doc.businessType ?? "",
    expiryDate: doc.expiryDate,
    status: doc.status ?? "active",
    locationVerified: isLocationVerified(doc),
  };
}

export function toSummaryDto(scanId: string, doc: ReportScan, names: NameLookup, vendors: VendorLookup): ScanReportSummaryDto {
  const uid = reporterUid(doc);
  const note = doc.reportNote?.trim() || null;
  return {
    scanId,
    scannedAt: iso(doc.at),
    reportedAt: iso(doc.actionAt) || iso(doc.at),
    // An automatic off-site report shows as its own result (the card itself was genuine).
    status: doc.offSite ? "off-site" : (doc.status as ReportableStatus),
    checkedId: doc.tokenId ?? doc.printedId ?? null,
    printedId: doc.printedId ?? null,
    vendorName: doc.tokenId ? (vendors.get(doc.tokenId)?.fullName ?? null) : null,
    reporter: { uid, name: names.get(uid) ?? "" },
    notePreview: note ? note.slice(0, NOTE_PREVIEW_LENGTH) : null,
    hasPhoto: typeof doc.reportPhotoPath === "string" && doc.reportPhotoPath.length > 0,
    hasLocation: !!doc.reportLocation,
    investigationStatus: investigationStatusOf(doc),
  };
}

export function toDetailDto(
  scanId: string,
  doc: ReportScan,
  notes: readonly InvestigationNoteDoc[],
  names: NameLookup,
  vendors: VendorLookup,
): ScanReportDetailDto {
  const summary = toSummaryDto(scanId, doc, names, vendors);
  const updatedBy = doc.investigation?.updatedBy ?? null;
  return {
    ...summary,
    method: doc.method ?? "qr",
    note: doc.reportNote?.trim() || null,
    location: doc.reportLocation
      ? { lat: doc.reportLocation.lat, lng: doc.reportLocation.lng, accuracyM: doc.reportLocation.accuracyM ?? null }
      : null,
    offSite: doc.offSite
      ? { distanceM: doc.offSite.distanceM, limitM: doc.offSite.limitM, designated: { ...doc.offSite.designated } }
      : null,
    fieldChecks: Array.isArray(doc.fieldChecks) ? doc.fieldChecks.map((c) => ({ field: c.field, status: c.status })) : null,
    vendor: doc.tokenId ? (vendors.get(doc.tokenId) ?? null) : null,
    investigation: {
      status: summary.investigationStatus,
      updatedAt: doc.investigation ? iso(doc.investigation.updatedAt) || null : null,
      updatedByName: updatedBy ? (names.get(updatedBy) ?? "") : null,
    },
    notes: [...notes]
      .sort((a, b) => b.at.toMillis() - a.at.toMillis())
      .slice(0, REPORT_NOTES_MAX)
      .map((n) => ({ at: iso(n.at), byName: names.get(n.by) ?? "", text: n.text ?? "", from: n.from ?? null, to: n.to ?? null })),
  };
}

/** Loads `officers/{uid}.name` for the distinct uids (one `getAll`). */
export async function loadNames(db: Firestore, uids: Iterable<string>): Promise<Map<string, string>> {
  const distinct = [...new Set(uids)].filter(Boolean);
  const names = new Map<string, string>();
  if (distinct.length === 0) return names;
  const refs = distinct.map((uid) => db.collection(COLLECTIONS.officers).doc(uid));
  const snaps = await db.getAll(...refs);
  for (const snap of snaps) {
    const name = snap.exists ? snap.get("name") : undefined;
    names.set(snap.id, typeof name === "string" ? name : "");
  }
  return names;
}

/** Loads the report-safe fields of `vendors/{id}` for the distinct IDs (one `getAll`). */
export async function loadVendors(db: Firestore, ids: Iterable<string | null | undefined>): Promise<Map<string, ReportVendorDto>> {
  const distinct = [...new Set([...ids].filter((id): id is string => typeof id === "string" && id.length > 0))];
  const vendors = new Map<string, ReportVendorDto>();
  if (distinct.length === 0) return vendors;
  const refs: DocumentReference[] = distinct.map((id) => db.collection(COLLECTIONS.vendors).doc(id));
  const snaps = await db.getAll(...refs);
  for (const snap of snaps) {
    if (snap.exists) vendors.set(snap.id, toReportVendor(snap.data() as VendorDoc));
  }
  return vendors;
}

/** Reports scanned in `[range.start, range.end)`, newest first, at most 500 (`truncated` beyond). */
export async function listReports(db: Firestore, range: Pick<ReportRange, "start" | "end">): Promise<ListScanReportsDto> {
  const snap = await db
    .collection(COLLECTIONS.scans)
    .where("action", "==", "reported")
    .where("at", ">=", range.start)
    .where("at", "<", range.end)
    .orderBy("at", "desc")
    .limit(REPORT_LIST_MAX + 1)
    .get();
  const docs = snap.docs.slice(0, REPORT_LIST_MAX).map((d) => ({ id: d.id, doc: d.data() as ReportScan }));
  const names = await loadNames(db, docs.map(({ doc }) => reporterUid(doc)));
  const vendors = await loadVendors(db, docs.map(({ doc }) => doc.tokenId));
  return {
    reports: docs.map(({ id, doc }) => toSummaryDto(id, doc, names, vendors)),
    truncated: snap.size > REPORT_LIST_MAX,
  };
}

/** The detail of one report, or null when the scan is missing or not reported. */
export async function loadReportDetail(db: Firestore, scanId: string): Promise<ScanReportDetailDto | null> {
  const ref = db.collection(COLLECTIONS.scans).doc(scanId);
  const snap = await ref.get();
  const doc = snap.exists ? (snap.data() as ScanDoc) : null;
  if (!isReport(doc)) return null;
  const notesSnap = await ref.collection(COLLECTIONS.investigationNotes).orderBy("at", "desc").limit(REPORT_NOTES_MAX).get();
  const notes = notesSnap.docs.map((d) => d.data() as InvestigationNoteDoc);
  const uids = [reporterUid(doc), ...(doc.investigation ? [doc.investigation.updatedBy] : []), ...notes.map((n) => n.by)];
  const names = await loadNames(db, uids);
  const vendors = await loadVendors(db, [doc.tokenId]);
  return toDetailDto(scanId, doc, notes, names, vendors);
}
