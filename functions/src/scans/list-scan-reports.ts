import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { db, loadOfficer } from "../lib/firebase.js";
import type { ListScanReportsDto } from "../lib/types.js";
import { parseReportRange } from "./report-input.js";
import { listReports } from "./report-store.js";

export type ListScanReportsRequest = { from: string; to: string };

/**
 * Inspection Reports log (inspector-reports-log D2, D5–D7): every `reported` scan whose scan time is
 * in the Manila dates `from`..`to` (both included, at most 31 days), newest first, at most 500 with
 * `truncated: true` beyond. Officers only (an expanded Super Admin holds `officer`).
 */
export const listScanReports = callable<ListScanReportsRequest, ListScanReportsDto>("listScanReports", async (request) => {
  await requireStaff(request.auth, ["officer"], loadOfficer);
  const range = parseReportRange(request.data);
  return listReports(db(), range);
});
