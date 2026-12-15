/** Deployment constants shared by every function. */
export const REGION = "asia-southeast1";
export const MAX_INSTANCES = 10;

/** Max data rows accepted by `importVendors` across all sheets (matches the portal's import limit). */
export const MAX_IMPORT_ROWS = 500;
/** Rows issued per Firestore transaction during an import. */
export const IMPORT_CHUNK_SIZE = 100;

export const COLLECTIONS = {
  associations: "associations",
  vendors: "vendors",
  officers: "officers",
  counters: "counters",
  scans: "scans",
  activationTokens: "activationTokens",
  staffDevices: "staffDevices",
  sweeperCleaners: "sweeperCleaners",
  sweeperDistricts: "sweeperDistricts",
  sweeperRoutes: "sweeperRoutes",
  sweeperAssignments: "sweeperAssignments",
  sweeperCheckIns: "sweeperCheckIns",
  /** `scans/{scanId}/investigationNotes/{autoId}` (inspector-reports-log): append-only, server-only. */
  investigationNotes: "investigationNotes",
  /** `vendors/{vendorId}/locationHistory/{autoId}` (ci-location-verification): append-only, server-only. */
  locationHistory: "locationHistory",
} as const;

/** An activation QR/link is valid for 24 hours and single use. */
export const ACTIVATION_TTL_MS = 24 * 60 * 60 * 1000;
/** Consecutive wrong PINs that lock an enrolled device (recovery: the admin regenerates the activation). */
export const MAX_PIN_ATTEMPTS = 5;
/** Defaults for accounts created in the portal (same as the grant-officer CLI). */
export const DEFAULT_DESK = "Market Admin Desk";
export const DEFAULT_DESK_PRINTER = "Fargo DTC1250e";
/** `listAccounts` returns at most this many accounts. */
export const MAX_LIST_ACCOUNTS = 1000;

export const VENDOR_PHOTO_PREFIX = "vendor-photos";

/** Report photos (scan-report-photo, Amendment A1): written only by `recordScanAction` (Admin SDK). */
export const SCAN_REPORT_PREFIX = "scan-reports";
/** Max decoded size of a report photo (the app sends ~200–500 KB after resizing). */
export const REPORT_PHOTO_MAX_BYTES = 2 * 1024 * 1024;

/** Inspector reports log: max length of the inspector's note sent with a report (trimmed). */
export const REPORT_NOTE_MAX = 500;
/** Max length of one officer note in the investigation history (trimmed). */
export const INVESTIGATION_NOTE_MAX = 1000;
/** `listScanReports` returns at most this many reports (newest first), with `truncated: true` beyond. */
export const REPORT_LIST_MAX = 500;
/** Longest `listScanReports` range in calendar days, both ends included. */
export const REPORT_RANGE_MAX_DAYS = 31;
/** Long edge of the `thumb` variant returned by `getScanReportPhoto`. */
export const REPORT_THUMB_PX = 240;
/** Long edge of the `full` variant returned by `getScanReportPhoto`. */
export const REPORT_FULL_PX = 1600;
/** Max investigation notes returned with a report detail (newest first). */
export const REPORT_NOTES_MAX = 100;
/** Max accepted GPS accuracy radius of a report location, in metres. */
export const REPORT_LOCATION_ACCURACY_MAX_M = 5000;

/**
 * Storage path of one report photo upload for `scans/{scanId}`: `scan-reports/{scanId}/{requestId}.jpg`.
 * Each `recordScanAction` call writes its own object, so a concurrent losing call can never
 * overwrite the photo the winning call linked (`ScanDoc.reportPhotoPath`).
 */
export function reportPhotoPath(scanId: string, requestId: string): string {
  return `${SCAN_REPORT_PREFIX}/${scanId}/${requestId}.jpg`;
}

/**
 * Testing aid: when the functions run in the Firebase emulator, vendors may be saved with an expiry
 * today or in the past so a signed QR that scans as `expired` can be produced. Never true in a
 * deployed function (the emulator sets `FUNCTIONS_EMULATOR=true`; production does not).
 */
export function allowPastExpiry(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FUNCTIONS_EMULATOR === "true";
}

/** Street Sweepers v2: route check-in photos, written only by `submitRouteCheckIn` (Admin SDK). */
export const SWEEPER_CHECK_IN_PREFIX = "sweeper-check-ins";
/** Max decoded size of a check-in photo. */
export const CHECK_IN_PHOTO_MAX_BYTES = 2 * 1024 * 1024;
/** A check-in is accepted from this many minutes before an occurrence starts (feature plan D9, Q2). */
export const CHECK_IN_EARLY_MINUTES = 15;
/** Largest accepted GPS accuracy radius in metres (feature plan D9, Q3). */
export const MAX_CHECK_IN_ACCURACY_M = 50;

/** Storage path of a check-in photo: `sweeper-check-ins/{routeId}/{checkInId}.jpg`. */
export function checkInPhotoPath(routeId: string, checkInId: string): string {
  return `${SWEEPER_CHECK_IN_PREFIX}/${routeId}/${checkInId}.jpg`;
}

/** CI Location (ci-location-verification): storefront photos, written only by `setVerifiedLocation` (Admin SDK). */
export const CI_LOCATION_PHOTO_PREFIX = "ci-location-photos";
/** Largest accepted GPS accuracy radius of an on-site verification, in metres. */
export const CI_LOCATION_MAX_ACCURACY_M = 50;
/** Max decoded size of a storefront photo. */
export const CI_PHOTO_MAX_BYTES = 2 * 1024 * 1024;

/** Storage path of one storefront photo upload: `ci-location-photos/{vendorId}/{requestId}.jpg`. */
export function ciLocationPhotoPath(vendorId: string, requestId: string): string {
  return `${CI_LOCATION_PHOTO_PREFIX}/${vendorId}/${requestId}.jpg`;
}
