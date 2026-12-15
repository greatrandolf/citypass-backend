import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import type { InvestigationNoteDoc, ScanDoc, ScanReportDetailDto } from "../lib/types.js";
import { REPORT_NOT_FOUND_MESSAGE } from "./get-scan-report.js";
import { parseUpdateScanReportRequest, planInvestigationChange, type UpdateScanReportRequest } from "./report-input.js";
import { investigationStatusOf, isReport, loadReportDetail } from "./report-store.js";

/**
 * Investigation workflow of a report (D4): changes the status (new → investigating | resolved,
 * investigating → resolved, resolved → investigating; resolving needs a note) and/or adds an officer
 * note. Every call appends exactly one `scans/{scanId}/investigationNotes` entry in the same
 * transaction, so the history is a complete audit trail. Officers only. Returns the updated detail.
 */
export const updateScanReport = callable<UpdateScanReportRequest, ScanReportDetailDto>("updateScanReport", async (request) => {
  const caller = await requireStaff(request.auth, ["officer"], loadOfficer);
  const input = parseUpdateScanReportRequest(request.data);
  const ref = db().collection(COLLECTIONS.scans).doc(input.scanId);
  await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const doc = snap.exists ? (snap.data() as ScanDoc) : null;
    if (!isReport(doc)) throw new HttpsError("not-found", REPORT_NOT_FOUND_MESSAGE);
    const change = planInvestigationChange(investigationStatusOf(doc), input);
    const at = Timestamp.now();
    const note: InvestigationNoteDoc = { by: caller.uid, at, text: change.text, from: change.from, to: change.to };
    tx.create(ref.collection(COLLECTIONS.investigationNotes).doc(), note);
    if (change.to) tx.update(ref, { investigation: { status: change.to, updatedAt: at, updatedBy: caller.uid } });
  });
  const detail = await loadReportDetail(db(), input.scanId);
  if (!detail) throw new HttpsError("not-found", REPORT_NOT_FOUND_MESSAGE);
  return detail;
});
