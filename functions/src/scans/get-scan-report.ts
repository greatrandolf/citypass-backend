import { HttpsError } from "firebase-functions/v2/https";
import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { db, loadOfficer } from "../lib/firebase.js";
import type { ScanReportDetailDto } from "../lib/types.js";
import { parseScanReportRequest } from "./report-input.js";
import { loadReportDetail } from "./report-store.js";

export const REPORT_NOT_FOUND_MESSAGE = "This report is no longer available.";

/** One report with its note, location, field checks, vendor summary and investigation history. Officers only. */
export const getScanReport = callable<{ scanId: string }, ScanReportDetailDto>("getScanReport", async (request) => {
  await requireStaff(request.auth, ["officer"], loadOfficer);
  const { scanId } = parseScanReportRequest(request.data);
  const detail = await loadReportDetail(db(), scanId);
  if (!detail) throw new HttpsError("not-found", REPORT_NOT_FOUND_MESSAGE);
  return detail;
});
