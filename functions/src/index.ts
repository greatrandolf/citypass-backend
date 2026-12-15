// Must stay the first import: initializes firebase-admin and global options before functions are defined.
import "./lib/setup.js";
import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

/** Health check: GET /health -> { ok: true }. */
export const health = onRequest((request, response) => {
  logger.info("health check", { method: request.method });
  response.json({ ok: true, service: "citypass-backend" });
});

export { issueVendor } from "./vendors/issue-vendor.js";
export { importVendors } from "./vendors/import-vendors.js";
export { setVendorPhoto } from "./vendors/set-vendor-photo.js";
export { peekNextVendorId } from "./vendors/peek-next-vendor-id.js";
export { regenerateVendorQr } from "./vendors/regenerate-vendor-qr.js";
export { updateVendor } from "./vendors/update-vendor.js";
export { setVendorStatus } from "./vendors/set-vendor-status.js";
export { verifyPass } from "./vendors/verify-pass.js";
export { lookupPass } from "./vendors/lookup-pass.js";
export { getPublicPass } from "./vendors/get-public-pass.js";
export { getVendorLocation } from "./vendors/get-vendor-location.js";
export { setVerifiedLocation } from "./vendors/set-verified-location.js";
export { getVendorLocationPhoto } from "./vendors/get-vendor-location-photo.js";
export { recordScanAction } from "./scans/record-scan-action.js";
export { listScanReports } from "./scans/list-scan-reports.js";
export { getScanReport } from "./scans/get-scan-report.js";
export { getScanReportPhoto } from "./scans/get-scan-report-photo.js";
export { updateScanReport } from "./scans/update-scan-report.js";
export { getOfficerProfile } from "./officers/get-officer-profile.js";
export { listAccounts } from "./accounts/list-accounts.js";
export { createAccount } from "./accounts/create-account.js";
export { updateAccount } from "./accounts/update-account.js";
export { setAccountActive } from "./accounts/set-account-active.js";
export { regenerateActivation } from "./accounts/regenerate-activation.js";
export { checkActivation } from "./accounts/check-activation.js";
export { redeemActivationWeb } from "./accounts/redeem-activation-web.js";
export { redeemActivationMobile } from "./accounts/redeem-activation-mobile.js";
export { signInWithPin } from "./accounts/sign-in-with-pin.js";
export { createCleaner } from "./sweepers/create-cleaner.js";
export { updateCleaner } from "./sweepers/update-cleaner.js";
export { setCleanerActive } from "./sweepers/set-cleaner-active.js";
export { saveSweeperDistrict } from "./sweepers/save-district.js";
export { saveSweeperRoute } from "./sweepers/save-route.js";
export { createSweeperAssignment } from "./sweepers/create-assignment.js";
export { endSweeperAssignment } from "./sweepers/end-assignment.js";
export { submitRouteCheckIn } from "./sweepers/submit-route-check-in.js";
