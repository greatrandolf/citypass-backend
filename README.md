# citypass-backend

Firebase backend for CityPass (project `citypass-29c3b`): Cloud Functions (2nd gen, TypeScript,
region `asia-southeast1`), Firestore + Storage security rules, and admin scripts. The Expo officer
portal lives in `../citypass-portal/`; the QR scanner app in `../citypass/`.

## Layout

| Path | What |
| --- | --- |
| `firebase.json` | Functions, Firestore (rules + indexes), Storage rules, Hosting (serves `hosting/`, a git-ignored copy of `../citypass-portal/dist` made by the portal deploy scripts), emulator ports |
| `storage-cors.json` | CORS rule for the production Storage bucket (see "Storage CORS") |
| `firestore.rules`, `storage.rules`, `firestore.indexes.json` | Security rules and indexes |
| `functions/src/index.ts` | Entry point; exports every function |
| `functions/src/lib/` | `validation.ts` (form + import rules), `dates.ts` (Asia/Manila), `vendor-id.ts`, `auth.ts` (staff and account-manager guards), `roles.ts` (role vocabulary, `expandRoles`, claim mapping), `account-scope.ts` (Super Admin / Admin scope), `activation.ts` (activation tokens), `pin.ts` (PIN rules, scrypt, lockout), `password-policy.ts`, `qr-token.ts` (Ed25519 tokens), `secrets.ts`, `types.ts` |
| `functions/src/vendors/` | `issueVendor`, `importVendors`, `setVendorPhoto`, `peekNextVendorId`, `regenerateVendorQr`, `verifyPass`, `lookupPass`, `getPublicPass` (public), shared transaction in `store.ts` |
| `functions/src/scans/` | `recordScanAction` (scanner follow-ups); Inspection Reports log: `listScanReports`, `getScanReport`, `getScanReportPhoto`, `updateScanReport` (parsers in `report-input.ts`, query/joins/DTOs in `report-store.ts`) |
| `functions/src/officers/` | `getOfficerProfile` |
| `functions/src/accounts/` | User Accounts: `listAccounts`, `createAccount`, `updateAccount`, `setAccountActive`, `regenerateActivation` (Super Admins and scoped Admins); `checkActivation`, `redeemActivationWeb`, `redeemActivationMobile`, `signInWithPin` (public); shared updates in `store.ts` |
| `functions/scripts/` | `grant-officer.ts`, `migrate-admin-tiers.ts`, `qr-keygen.ts` |
| `functions/test/unit/` | Unit tests (no emulators; synthetic data only) |
| `functions/test/emulator/` | Security-rules tests and callable integration tests (emulators) |

## Data model (Firestore)

- `officers/{uid}` — the staff account: `{ name, email, desk, deskPrinter, active: boolean, roles: AccountRole[],
  createdAt, createdVia?: 'cli'|'admin', createdBy?, updatedAt?, updatedBy?, activatedAt?, passwordSetAt?,
  activation?: { tokenHash, expiresAt, createdAt, createdBy } | null, deactivatedAt?, deactivatedBy?,
  adminGrantedBy?: uid|'cli'|'migration', adminGrantedAt? }`.
  `AccountRole` is `'officer'|'inspector'|'streetSweeper'|'ccto'|'admin'|'superAdmin'`.
  `adminGrantedBy` / `adminGrantedAt` are set whenever `admin` or `superAdmin` is newly added (by a
  Super Admin's uid, the CLI, or the migration); an `admin` doc without `adminGrantedBy` is a legacy
  CLI admin from before the tiers. The fields after `createdAt`
  are optional (missing `createdVia` = a legacy CLI account). `activation` is the one live token (hash only).
- `activationTokens/{sha256Hex(token)}` — `{ uid, createdAt, createdBy, expiresAt (createdAt + 24 h),
  usedAt, usedVia: 'web'|'mobile'|null, revokedAt }`. The raw token is never stored. Expired docs are
  harmless (a TTL policy on `expiresAt` is a deploy follow-up).
- `staffDevices/{deviceId}` — a phone enrolled for Verifier PIN sign-in: `{ uid, label, createdAt,
  secretHash: sha256Hex(deviceSecret), pinHash: 'scrypt$N$r$p$<salt>$<hash>', failedAttempts,
  status: 'active'|'locked'|'revoked', lastSignInAt, revokedAt }`.
- `associations/{code}` — `{ code, name, createdAt }`. Created/updated by `importVendors` from the
  sheet titles `(CODE) NAME`; the portal's registration form selects from this list.
- `vendors/{vendorId}` (ID `CEB-VND-YYYY-NNNN`) — `{ id, fullName, fullNameKey, associationCode,
  associationName, businessType, businessAddress, contactNumber: string|null, sex: 'F'|'M'|null,
  birthDate: 'YYYY-MM-DD'|null, civilStatus, birthPlace, residentialAddress, registeredBarangay
  (string|null), expiryDate (YYYY-MM-DD), photoPath (Storage path | null), issuedAt (Timestamp),
  issuedBy (uid), source: 'manual'|'import', importName?, status: 'active'|'revoked', qrToken }`
  - `fullNameKey`: trimmed, whitespace-collapsed, lower-cased name. Duplicate rule: same
    `fullNameKey` + `associationCode`, unless both vendors have a birth date and they differ.
  - Age is computed from `birthDate`, never stored. `associationName` is copied from
    `associations/{code}` at issue time (shown on the ID card).
- `counters/vendor-{YYYY}` — `{ last: number }`, the per-year sequence (year and "today" are Asia/Manila).
- `scans/{autoId}` — `{ tokenId (vendor ID or null), status, method: 'qr'|'manual', printedId (QR checks:
  the normalized Vendor ID typed or read from the printed card, or null), fieldChecks (QR checks with
  card details: `[{ field, status }]` only, never the printed text; else null), scannedBy (uid), at,
  action?, actionBy?, actionAt?, reportPhotoPath? }`, written by `verifyPass` (`qr`) and `lookupPass` (`manual`); the
  follow-up fields are set once by `recordScanAction`. `reportPhotoPath` (`scan-reports/{scanId}/<requestId>.jpg`) is
  set only when a `reported` action was sent with the captured ID-card photo (scan-report-photo). It is the source of
  truth for which photo belongs to the report: always read the object it names, never build the path yourself.
  Inspector reports log (inspector-reports-log): a `reported` action may also set `reportNote` (trimmed, ≤ 500
  characters) and `reportLocation` (`{ lat, lng, accuracyM | null }`, 5 decimals), and always sets
  `investigation: { status: 'new', updatedAt, updatedBy }`. Officers change `investigation` with `updateScanReport`.
  Reports written before this feature have no `investigation` and read as `new`.
- `scans/{scanId}/investigationNotes/{autoId}` — `{ by (uid), at, text, from, to }`: the append-only investigation
  history of a report (one entry per `updateScanReport` call; `from`/`to` are null for a note-only entry). Server-only.

Indexes: composite indexes on `vendors (fullNameKey, associationCode)` for the duplicate check and on
`scans (action ASC, at DESC)` for `listScanReports` (wait for it to finish building after a deploy).
Listing vendors ordered by `id` uses the automatic single-field index.

## Authorization

Every staff role is a boolean custom claim with the same key, mirrored in `officers/{uid}.roles`:

| Role | Claim | Portal | Verifier | Granted by |
| --- | --- | --- | --- | --- |
| Officer (Vendor Management) | `officer: true` | Vendor Management | Scanner | CLI or User Accounts |
| Inspector (Vendor Management) | `inspector: true` | "No modules available yet" | Scanner | CLI or User Accounts |
| Street Sweepers | `streetSweeper: true` | "No modules available yet" | "No modules available yet" | User Accounts |
| CCTO Personnel | `ccto: true` | "No modules available yet" | "No modules available yet" | User Accounts |
| Admin (scoped) | `admin: true` | User Accounts, only for accounts inside its own modules | — | A Super Admin in User Accounts (or `grant-officer --role admin`) |
| Super Admin | every role claim (see below) | Every module + User Accounts for every account | Scanner | A Super Admin in User Accounts; the first one with `grant-officer --role superAdmin` |

**Super Admin expansion.** An account with `superAdmin` always holds **every** role in
`ACCOUNT_ROLES` (`officer`, `inspector`, `streetSweeper`, `ccto`, `admin`, `superAdmin`), in both its
claims and its doc `roles` (no role claims while deactivated). Every role write goes through
`expandRoles` (`createAccount`, `updateAccount`, reactivation, `grant-officer`, `migrate-admin-tiers`), so
the existing role checks, rules and app routing pass for a Super Admin with no special case.
**`superAdmin` alone grants nothing**: a `{ superAdmin: true }` token or doc that was not expanded (for
example a manual console edit) passes no vendor, scan or rules check and is not an account manager.

**Account-management scope** (`lib/account-scope.ts`, enforced in all five account callables):
- A Super Admin sees and manages every account, including legacy docs without `roles`, and may grant
  any role, `admin` and `superAdmin` included. Nobody can deactivate themselves or remove their own
  `admin` / `superAdmin` (`failed-precondition`), so a calling Super Admin always remains.
- A scoped Admin's modules are its own effective module roles. It sees and manages only accounts
  that have no `admin` / `superAdmin`, have at least one module role, and whose module roles are all
  among its modules. It can grant only such role sets (never `admin` or `superAdmin`). An Admin must
  hold at least one module (`invalid-argument` "Select at least one module for this admin").
- Every scope denial is `permission-denied` with the message "You can't manage this account." and
  `details: { reason: 'out-of-scope' }`, whichever rule failed. A denied call writes nothing and
  creates no Auth user.

A caller is authorized for a callable when (claims ∩ the callable's allowed roles) is non-empty
**and** `officers/{uid}` has `active: true`. When the doc has a `roles` array the effective roles are
claims ∩ doc roles, so removing a role in User Accounts takes effect at once (before the ID token
refreshes); docs without `roles` (older fixtures) use the claims only. Claim updates always merge
with the user's existing claims. Deactivate someone in User Accounts (or set `active: false` on the doc
and remove the claims).

- Firestore: active officers can read `vendors/*` and `associations/*` (and, when the doc has `roles`, it
  must still include `officer`); any staff role can read its own `officers/{uid}`.
  **All client writes are denied**; `counters/*`, `scans/*` (and `scans/*/investigationNotes/*`),
  `activationTokens/*` and `staffDevices/*` have no client access (not even for admins).
- Storage: officers and inspectors can read `vendor-photos/**`; only officers upload `vendor-photos/{vendorId}/{file}`, only
  as `image/jpeg` or `image/png`, at most 2 MB. Deletes and every other path are denied.
- Storage `scan-reports/{scanId}/<requestId>.jpg` (report photos, one object per `recordScanAction` call; the scan
  doc's `reportPhotoPath` names the linked one): **no client can write or delete** them; only
  `recordScanAction` writes them with the Admin SDK, after its own checks. Only admins (claim `admin`; an expanded
  Super Admin has it) can read them; `{ superAdmin: true }` alone, scanners and everyone else cannot. No
  `firestore.get()` is used in the Storage rules, so no cross-service IAM grant is needed on deploy.

## Callable functions (`onCall`, region `asia-southeast1`, App Check not enforced)

Errors are `HttpsError`s: `unauthenticated`, `permission-denied`, `invalid-argument`
(validation; details carry `fieldErrors`), `already-exists` (duplicate name + association),
`resource-exhausted` (sequence past 9999), `failed-precondition` (scan follow-up already recorded or not
fitting the result), `not-found`, `internal`.

| Function | Who | Input | Output |
| --- | --- | --- | --- |
| `issueVendor` | officer | app `NewVendorInput` (`photoUri` ignored) | `VendorDto` |
| `importVendors` | officer | `{ sourceName, associations: {code, name}[], rows: ImportRow[] }`, max 500 rows | `{ created: VendorDto[], skipped: {sheet, row, reason}[], warnings: {sheet, row, message}[], associations, sourceName, expiryDate }` |
| `setVendorPhoto` | officer | `{ vendorId, photoPath: string \| null }` | `VendorDto` |
| `getOfficerProfile` | any active staff role | — | `{ uid, name, email, desk, deskPrinter, active, createdAt, roles }` (`roles`: effective roles) |
| `peekNextVendorId` | officer | — | `{ id: string \| null }` (informational) |
| `regenerateVendorQr` | officer | `{ vendorId }` | `VendorDto` with a new `qrToken` |
| `verifyPass` | officer or inspector | `{ token, printedId?, printed? }` (`printedId`: Vendor ID typed from the printed card; `printed`: `{ vendorId, fullName?, associationName?, businessType?, expiryDate? }` read from the card by on-device OCR; vendor IDs are normalized (trim, upper case, OCR digit swaps); malformed ID, a text field over 200 chars, or a non-`YYYY-MM-DD` `expiryDate` → `invalid-argument`, no scan doc) | `{ status, vendor?, checkedAt, scanId, printedId?, ownerStatus?, fieldChecks? }`; `ownerStatus` (`valid`\|`expired`\|`revoked`) only with `id-mismatch`; `fieldChecks` only with `printed` and a QR owner record |
| `lookupPass` | officer or inspector | `{ vendorId }` (typed from the card) | `{ status, vendor?, checkedAt, scanId, method: 'manual' }`; status is `valid`, `expired`, `not-registered` or `revoked` |
| `getPublicPass` | anyone holding the card's current token | `{ token }` | `{ id, fullName, associationName, businessType, expiryDate, status, photo }` for the public page a card's QR opens (`/v` in the portal). `status` is `valid`, `expired` or `revoked`; `photo` is a JPEG data URI re-encoded with `sharp` (at most 480 px, no metadata such as GPS) or null. Every token that opens nothing gives the same `not-found`. Writes no scan doc, never logs the token, and has its own limits (3 instances, 10 requests each, 512 MiB) |
| `listAccounts` | Super Admin or Admin | — | `{ accounts: AccountDto[] }`, sorted by name (max 1000 read): every `officers` doc for a Super Admin; only the in-scope docs for an Admin (filtered on the server; its own doc is not listed). `AccountDto = { uid, name, email, roles, status: 'pending'\|'activation-expired'\|'active'\|'deactivated', active, createdAt, activatedAt, activationExpiresAt, enrolledDevice: { label, lastSignInAt, status } \| null, createdVia }` |
| `createAccount` | Super Admin or Admin (scope) | `{ name (2–80), email, roles: AccountRole[] (the full role set; ≥ 1, no duplicates; `superAdmin` is expanded; `admin` needs a module) }` | `{ account, activation: { token, expiresAt } }`. The scope check runs before any Auth user is created or adopted. Creates a password-less Auth user (or adopts an existing one without a doc, replacing its staff role claims), sets the claims, writes the doc (`createdVia: 'admin'`, default desk/printer, `adminGrantedBy` for a tier). `invalid-argument` + `fieldErrors`; `already-exists` (doc exists); `permission-denied` `out-of-scope` |
| `updateAccount` | Super Admin or Admin (scope) | `{ uid, name?, roles? }` | `AccountDto`. `roles` replaces the account's **full** role set (omitting `admin` removes it; expanded for `superAdmin`); unrelated claims stay; removing any role (tiers included) revokes refresh tokens. The target must be in scope even for a rename. `not-found`, `invalid-argument`, `permission-denied` `out-of-scope`, `failed-precondition` (removing your own `admin` / `superAdmin`) |
| `setAccountActive` | Super Admin or Admin (scope, both directions) | `{ uid, active }` | `AccountDto`. Deactivate: doc `active: false`, Auth user disabled, refresh tokens revoked, role claims removed (doc roles kept), phones revoked, live token revoked. Reactivate: re-enables and re-applies claims from doc roles (expanded). `failed-precondition` (own account), `not-found`, `permission-denied` `out-of-scope` |
| `regenerateActivation` | Super Admin or Admin (scope) | `{ uid }` | `{ account, activation }`; revokes the previous token in the same transaction. `failed-precondition` (deactivated), `not-found`, `permission-denied` `out-of-scope` (the live token is untouched) |
| `checkActivation` | anyone | `{ token }` | `{ name, email, emailMasked, roles, expiresAt }`. `failed-precondition` `activation-invalid`; `invalid-argument` (bad format) |
| `redeemActivationWeb` | anyone | `{ token, password }` | `{ email, roles }`; sets the password (10–128 chars, a letter and a digit, not the email or its local part). `invalid-argument` `fieldErrors.password`; `failed-precondition` `activation-invalid` |
| `redeemActivationMobile` | anyone | `{ token, pin, deviceLabel? }` | `{ uid, deviceId, deviceSecret, customToken, name, email, roles }` (once). Revokes the account's other phones. `invalid-argument` `fieldErrors.pin`; `failed-precondition` `activation-invalid` |
| `signInWithPin` | anyone holding the device secret | `{ deviceId, deviceSecret, pin }` | `{ customToken }`. `permission-denied` `{ reason: 'wrong-pin', attemptsLeft }`; `failed-precondition` `{ reason: 'device-locked' }` / `{ reason: 'device-not-enrolled' }`; `invalid-argument` |
| `recordScanAction` | officer or inspector, own scans only | `{ scanId, action: 'inspected'\|'renewal-flagged'\|'reported', reportPhoto?: { contentType: 'image/jpeg', data: <base64> } }` | `{ scanId, action, actionAt, reportPhoto?: true }`; once per scan (`failed-precondition`), and the action must fit the status (`inspected`: valid; `renewal-flagged`: expired; `reported`: not-registered, tampered, mismatch, revoked, id-mismatch). `reportPhoto` (scan-report-photo) is only allowed with `reported` and must have that exact shape (`invalid-argument` otherwise). Order: ownership and status are checked first; then the photo must be strict padded base64 of 1 byte to 2 MB starting with the JPEG magic `FF D8 FF` (`failed-precondition`, `details.reason: 'report-photo-invalid'`, nothing written); it is written to this call's own object `scan-reports/{scanId}/<requestId>.jpg` (a random UUID per call, so concurrent reports never overwrite each other), then the transaction re-checks and sets the action plus `reportPhotoPath` to that object. If the transaction fails (e.g. a concurrent report won: `failed-precondition`), the call deletes its unlinked object (best effort) before returning the error, so no orphan is left. A failed write (`unavailable`) leaves the scan unreported so the app can retry. Photos are not cleaned up automatically (retention is a follow-up). inspector-reports-log: optional `reportNote` (string, trimmed, ≤ 500; blank = none) and `reportLocation` (`{ lat: -90..90, lng: -180..180, accuracyM: 0..5000 \| null }`), only with `reported` (`invalid-argument` otherwise, validated before anything is read). The response adds `note: true` / `location: true` when stored. Requests without them behave as before. |
| `listScanReports` | officer | `{ from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }` (Asia/Manila dates, both included; at most 31 days; `from <= to`) | `{ reports: ScanReportSummaryDto[], truncated }`: every `reported` scan whose scan time (`at`) is in range, newest first, at most 500 (`truncated: true` beyond). Joins `officers/{uid}.name` and `vendors/{tokenId}.fullName`. Never returns private vendor fields, Storage paths or photo bytes. |
| `getScanReport` | officer | `{ scanId }` | `ScanReportDetailDto`: summary + method, note, location, field checks, vendor summary (id, name, association, business type, expiry, status), investigation and up to 100 notes (newest first). `not-found` for a missing or unreported scan. |
| `getScanReportPhoto` | officer | `{ scanId, variant: 'thumb'\|'full' }` | `{ photo: <data:image/jpeg;base64,…> \| null }`: the linked report photo re-encoded with `sharp` (upright, ≤ 240 px thumb or ≤ 1600 px full, no metadata). Never a Storage URL. Every `full` view logs `scan report photo viewed` with only `{ scanId, uid }`. `not-found` for an unreported scan; `unavailable` when the object cannot be read. |
| `updateScanReport` | officer | `{ scanId, status?: 'new'\|'investigating'\|'resolved', note?: string }` | `ScanReportDetailDto`. Transitions: new → investigating \| resolved, investigating → resolved, resolved → investigating; resolving needs a note (≤ 1000). The same status (or none) with a note appends a note-only entry; without a note it is `invalid-argument`. Each call appends one `investigationNotes` entry in the same transaction. |

`VendorDto` matches the app's `Vendor` type except it has `photoPath` (resolve it with
`getDownloadURL`) instead of `photoUri`. `issuedAt` is an ISO string. `verifyPass` returns only the
scanner-safe summary `{ id, fullName, associationName, businessType, expiryDate, photoPath }` —
never birth date, addresses or contact number.

Validation (`issueVendor`) matches the portal form: name 2–80 letters/spaces/`.,'-` (commas allow
"LAST, FIRST" list names); `associationCode` must be an existing `associations/{code}`; type of
business (≤ 80) and business address (≤ 200) required; contact optional, PH mobile `09XXXXXXXXX` or
`+639XXXXXXXXX` (spaces/dashes removed); sex optional `F`/`M`; birth date optional, a real past
`YYYY-MM-DD`; civil status / place of birth / residential address / registered barangay optional
with length limits; expiry a real `YYYY-MM-DD` strictly after today in Asia/Manila.

`importVendors` (rows come from the web portal's spreadsheet parser, identified by `{ sheet, row }`):
upserts the given associations, sets every vendor's expiry to the import date + 1 year (Asia/Manila;
any client value is ignored), and skips a row only for a missing/invalid name, an association not in
the request, or over-long text. An invalid contact number, birth date or sex is stored as `null`
with a per-row warning; a missing type of business / business address is stored empty with a
warning. Duplicates (stored, or earlier in the same file) are skipped with "A vendor with this name
is already registered in this association", so re-importing the same file creates nothing.

Issuance runs in a Firestore transaction that reads and writes `counters/vendor-{year}`, so
concurrent calls serialize and never receive the same ID. Imports run 100 rows per transaction.

Photo flow: `issueVendor` → upload to `vendor-photos/{vendorId}/<file>` → `setVendorPhoto`
(checks the vendor and the Storage object exist).

### Report photos: access and retention (inspector-reports-log)

- Officers see report photos only through `getScanReportPhoto` (role-checked, re-encoded, data URI). The portal
  never uses `getDownloadURL` for `scan-reports/**` (download tokens are bearer links that never expire), and
  `storage.rules` keep `scan-reports/**` client-write-denied with admin-claim read (console and backups).
- Retention (RA 10173, Data Privacy Act): **no automatic deletion yet**. Proposed policy, pending the City DPO's
  confirmation: delete a report photo 180 days after its report is Resolved; keep the photos of unresolved
  reports. A follow-up scheduled function will implement it. On the Verifier, a queued report photo stays in the
  app cache for at most 24 hours and is deleted on success, final rejection or expiry.

## User accounts and activation

Admins create accounts in the portal (User Accounts). Each create or regenerate returns one
**activation token**: 32 bytes from `crypto.randomBytes`, base64url (43 chars), stored only as
`sha256Hex(token)`. It is **single use**, valid for **24 hours**, and one per account (regenerating
revokes the previous one). Unknown, used, revoked and expired tokens all fail with the same
`failed-precondition` (`details.reason: 'activation-invalid'`) and message.

Link and QR payload (the same string): `<portal origin>/activate#token=<token>`. The token is in
the URL fragment, so browsers never send it to the hosting server or in `Referer`. The portal sets a
password with it (`redeemActivationWeb`); the Verifier scans the QR and enrolls the phone with a PIN
(`redeemActivationMobile`). One token covers one channel: for both a web password and a phone PIN,
the admin regenerates after the first redemption. Redeeming a regenerated token on an activated
account resets the password (web) or re-enrolls the phone (mobile) — the recovery path.

**PIN design (Verifier).** Device-bound secret + a PIN the server verifies:
- `redeemActivationMobile` checks the PIN rules (exactly 6 digits; not one repeated digit; not an
  ascending/descending run such as `123456`, `654321`, `012345`), generates a 128-bit `deviceId` and a
  256-bit `deviceSecret`, stores `sha256(deviceSecret)` and `scrypt(pin)` (N = 2^14, r = 8, p = 1,
  32-byte key, 16-byte random salt), revokes the account's other phones (one phone per account) and
  returns the secret once. The app keeps `{ uid, deviceId, deviceSecret, name, email }` in
  `expo-secure-store`; the PIN is never stored on the phone.
- `signInWithPin` compares `sha256(deviceSecret)` with `timingSafeEqual`, verifies the PIN with scrypt
  in a transaction, and returns a custom token. **5 consecutive wrong PINs lock the phone**; there is
  no time-based unlock — the admin regenerates the activation and the user re-enrolls. A correct PIN
  resets the counter. Unknown/revoked phones, a wrong secret and deactivated accounts are all
  `device-not-enrolled` and never change a counter.
- Limits: no per-IP rate limit (callables have no reliable one) and no App Check yet (follow-up);
  instances are capped by `maxInstances: 10`. Deactivation stops PIN sign-in at once; an existing ID
  token stays valid for up to 1 hour (same as before).

## Signed QR tokens

```
CP1.<base64url(JSON payload)>.<base64url(Ed25519 signature)>
payload   = { "v": 1, "kid": "<key id>", "t": "vendor", "id": "CEB-VND-2026-0418", "exp": "2027-11-24", "iat": <unix seconds> }
signature = Ed25519 over the ASCII bytes of "CP1.<payload part>"   (i.e. the first two dot-joined parts)
kid       = first 16 chars of base64url(SHA-256(public key SPKI DER))
```

`issueVendor` / `importVendors` store the token on the vendor doc and return it; the portal encodes
it in the ID card QR. `regenerateVendorQr` signs a new token from the stored doc (e.g. after an
expiry renewal); the old token then verifies as `mismatch`.

`verifyPass` result order: `tampered` (bad format, unknown `kid`, or bad signature) →
`not-registered` (signature OK, no vendor doc) → `revoked` (`status: 'revoked'`) → `mismatch`
(token `id`/`exp` differ from the doc, or the doc holds a newer token) → `expired` (`exp` before
today in Asia/Manila; the expiry day itself is still valid) → `valid`. `vendor` is included whenever
the doc exists. Every call writes a `scans/{autoId}` audit doc.

With `printedId` (the Vendor ID the inspector typed from the card): after `tampered`, if `printedId`
differs from the token's `id` the result is `not-registered` (no doc for the QR's vendor) or
`id-mismatch` — `vendor` is then the QR's owner and `ownerStatus` its pass status (revoked → expired →
valid from the doc). An equal `printedId` (any letter case) runs the chain above unchanged; an absent
(or null) `printedId` behaves exactly as before.

With `printed` (card details read by OCR, `src/lib/printed-card.ts`): `printed.vendorId` is handled
like `printedId` (normalized with the OCR digit swaps O→0, I/l/|→1, S→5, B→8 in the year and
sequence groups only, mirrored in the scanner's `src/utils/card-ocr.ts`). When the QR owner exists,
each field is compared with the record. `vendorId` and `expiryDate` must be equal. Fields not sent
are `unread`. Any `mismatch` gives `id-mismatch` (with `ownerStatus`) before the
revoked → mismatch → expired → valid chain; otherwise the chain runs and `fieldChecks` is returned.

`fullName` / `associationName` / `businessType` are normalized (accents folded, upper case,
non-alphanumerics → one space) and first compared as one pool of words, because OCR can read a word
into the wrong slot:

- Every word read must be one of the owner's words, in any of the three fields, and every record word
  of a read field must have been read. Each word counts once. Then all read text fields `match`, even
  if the slots were swapped. Words of an unread field are allowed in other slots but not required.
- Two words are the same when equal, when Levenshtein similarity is ≥ 0.85, or when both have 4 or
  more characters and differ by one edit (`CRUS` / `CRUZ`).
- Two or three consecutive words of one field may be read as one word (`DELACRUZ` for `DE LA CRUZ`),
  or the reverse. The edits must be fewer than the letters of the shortest joined word.

If the pool does not match (or the read is over 40 words or 300 characters), each field is compared
on its own: a `match` when equal or Levenshtein similarity ≥ 0.85 (also with words sorted), after
words read across a field boundary are moved back. This tolerates small differences in a long text,
such as a dropped middle initial.

### Keys

- Private key: Firebase secret **`QR_SIGNING_PRIVATE_KEY`** (Ed25519, PKCS8 PEM), bound with
  `defineSecret` to `issueVendor`, `importVendors`, `regenerateVendorQr`, `verifyPass`, `getPublicPass`.
- **Emulators:** `npm run qr:keygen` writes a dev key to `functions/.secret.local` (git-ignored,
  mode 600) and the public key to `functions/qr-public-key.dev.pem`. `test:emulator` and `serve` run
  it with `--if-missing`. Never commit private keys; the dev key must never be used in production.
- **Production (not done yet):** generate a key offline, e.g.
  `openssl genpkey -algorithm ed25519 -out qr.private.pem` and
  `openssl pkey -in qr.private.pem -pubout -out qr-public-key.pem`, then
  `firebase functions:secrets:set QR_SIGNING_PRIVATE_KEY < qr.private.pem` and delete the local file.

### Public key distribution (offline verification in the scanner)

The public key is not secret. Ship it in the scanner app (`citypass/`) as a `kid → PEM` map (start
with the production `qr-public-key.pem`; use `qr-public-key.dev.pem` against emulators). Offline the
scanner can check format, signature and `exp`, which yields `valid` / `expired` / `tampered`; it
cannot detect `not-registered`, `revoked` or `mismatch`, so show offline results as "signature OK —
not checked online" and call `verifyPass` whenever a network is available.

### Key rotation

1. Generate a new key pair; set it as the new `QR_SIGNING_PRIVATE_KEY` version and redeploy.
2. Keep the old public key trusted by the server: put its PEM in `QR_RETIRED_PUBLIC_KEYS` (one or
   more concatenated PEM blocks) in `functions/.env`. `verifyPass` builds its key ring from the
   current key plus these, selected by `kid`.
3. Add the new `kid → PEM` to the scanner app and release it (keep the old one).
4. Reissue tokens with `regenerateVendorQr` (and reprint cards). After all cards are reprinted,
   remove the old key from `QR_RETIRED_PUBLIC_KEYS` and the scanner.

## Street Sweepers (v2)

Every callable below requires the `streetSweeper` claim and an active officer doc whose roles include
`streetSweeper` (`permission-denied` otherwise). Input is parsed strictly (unknown keys are
`invalid-argument`; `details.fieldErrors` names the field). Nothing is ever deleted: cleaners are
deactivated, assignments are ended, districts and routes are edited.

| Function | Input | Output / errors |
| --- | --- | --- |
| `createCleaner` | `{ fullName }` (2–80 letters, spaces, `.,'-`) | Cleaner DTO with the next `CEB-SWP-<year>-NNNN` ID (`counters/sweeper-<year>`, transactional). `already-exists` (an active cleaner with the same name) |
| `updateCleaner` | `{ cleanerId, fullName }` | Cleaner DTO; the ID never changes |
| `setCleanerActive` | `{ cleanerId, active }` | `{ cleaner, endedAssignmentIds }`; deactivation ends the cleaner's active assignments in the same transaction (`endedReason: 'cleaner-deactivated'`); idempotent |
| `saveSweeperDistrict` | `{ districtId?, name, outline: {lat,lng}[] }` | District DTO. Name unique (case-insensitive); outline 3–200 points inside Cebu City, simple, 0.01–50 km² |
| `saveSweeperRoute` | `{ routeId?, districtId, number, label, street, polygon: {lat,lng}[] }` | Route DTO. Number 1–99 unique per district; polygon 3–100 points, simple, 100 m²–5 km²; a route cannot move district; `lastCheckIn` is kept |
| `createSweeperAssignment` | `{ cleanerId, routeId, daysOfWeek: 1..7[], startMinute 0–1439, endMinute 1–1440, startDate, endDate \| null }` (Asia/Manila) | Assignment DTO. `failed-precondition` with `reason` `route-conflict` / `cleaner-conflict` (+ `conflictId`) or `cleaner-inactive`; `not-found` `cleaner-not-found` / `route-not-found`. Conflict checks are serialized by an `assignmentsVersion` counter on the route and cleaner docs |
| `endSweeperAssignment` | `{ assignmentId }` | Assignment DTO (`ended-by-staff`); `failed-precondition` `already-ended` |
| `submitRouteCheckIn` | `{ clientRequestId (UUID v4), routeId, location: {lat,lng,accuracyM}, photo: {contentType:'image/jpeg', data}, capturedAt, rating? }` | `{ checkInId, assignmentId, cleanerId, occurrence, receivedAt, duplicate, rating }`. `rating` is optional: a whole number from 1 to 5 (else `invalid-argument`), stored on the check-in and on `lastCheckIn`; absent or `null` is stored as `null`. A duplicate returns the stored rating. Rejections (`failed-precondition`): `low-accuracy` (> 50 m), `photo-invalid`, `outside-route`, `no-active-shift` (from 15 min before a shift to its end). Idempotent per `clientRequestId`; another user's ID is `permission-denied` `not-owner`. The photo goes to `sweeper-check-ins/{routeId}/{checkInId}.jpg`; the route's `lastCheckIn` is updated in the same transaction. Logs never carry coordinates |

Rules: `sweeperDistricts`, `sweeperRoutes`, `sweeperCleaners` and `sweeperAssignments` are readable by
active `streetSweeper` staff only; `sweeperCheckIns` and every client write are denied. Storage
`sweeper-check-ins/**` is readable with the claim, never writable by clients.

### Sample data and a test check-in (emulators only)

Both scripts refuse to run unless every emulator host variable they use is `127.0.0.1:<port>`
(they exit before the Admin SDK loads). Sample names are fictional (`SAMPLE, ALPHA` …).

```bash
cd functions
npm run serve                                   # in another terminal
export FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199
npm run seed:sweepers                           # District 2, 16 routes, 16 sample cleaners, routes 1–14 assigned
npm run seed:sweepers -- --force                # overwrite an existing seed
npm run dev:check-in -- --route d2-r01 --where inside    # or --where outside; --functions 127.0.0.1:5001
npm run dev:check-in -- --route d2-r01 --where inside --rating 4   # optional 1–5 work rating
```

`--rating` is optional and must be a whole number from 1 to 5; anything else exits with an error
before any Firebase call.

The route shapes come from `scripts/data/district-2-routes.json` (OpenStreetMap street paths turned
into 20 m corridors by `scripts/lib/corridor.ts`).

## Run locally (emulators)

Requires Node 22 (newer works with a warning), Java 11+ for the Firestore/Storage emulators, and the
Firebase CLI.

```bash
cd functions
npm install
npm run build          # compile to lib/
npm run lint           # typecheck src + scripts + tests
npm test               # unit tests (no emulators)
npm run test:emulator  # build, dev key, then unit + rules + callable tests in firebase emulators:exec
npm run serve          # build, dev key, then `firebase emulators:start` (all emulators)
```

Emulator ports: Auth 9099, Firestore 8080, Storage 9199, Functions 5001, Hosting 5002 (serves
`../citypass-portal/dist`), UI http://127.0.0.1:4000.
`test:emulator` uses the offline project ID `demo-citypass`; `serve` uses the default
`citypass-29c3b` so the portal's Firebase config talks to the same emulator namespace.

There is no sample-data seed: populate vendors by importing an association list from the web
portal (or registering vendors) against the emulators. Tests use synthetic data only.

## Grant an officer, inspector, admin or Super Admin

The user must already exist in Firebase Auth (Console, or the Emulator UI at
http://127.0.0.1:4000/auth for emulators — set any password there yourself). The script only takes
an email; it never takes or stores a password.

```bash
# Emulators
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 \
  npm run grant-officer -- --email officer@example.com --name "Jane Cruz" --desk "Market Admin Desk" --printer "Fargo DTC1250e"

# Scanner access
... npm run grant-officer -- --email inspector@example.com --role inspector

# The first Super Admin (bootstrap): every role claim + every doc role, adminGrantedBy: 'cli'.
# After that, Super Admins grant Admin / Super Admin in the portal (User Accounts).
... npm run grant-officer -- --email superadmin@example.com --role superAdmin

# A scoped Admin (manages accounts inside its modules), e.g. Vendor Management
... npm run grant-officer -- --email admin@example.com --role admin
... npm run grant-officer -- --email admin@example.com --role inspector
... npm run grant-officer -- --email admin@example.com --role officer

# Live project (Application Default Credentials: `gcloud auth application-default login`)
npm run grant-officer -- --email officer@example.com --live
```

`--role` is `officer` (default), `inspector`, `admin` or `superAdmin` (case-sensitive); anything else
exits with an error. It merges the claim into existing custom claims and upserts `officers/{uid}` with
`active: true` and the role added to `roles` (through `expandRoles`, so `superAdmin` sets every role).
Tier grants (`admin`, `superAdmin`) stamp `adminGrantedBy: 'cli'`; the script warns when an Admin then
has no module role (it would manage nothing).
The user must sign in again (or force-refresh the ID token) to receive the claim.

## Migrate admin tiers

Before the tiers, `admin` was CLI-only and meant "manage every account". `migrate-admin-tiers` turns
those legacy CLI admins into Super Admins. It is idempotent and a **dry run by default**:

```bash
# Emulators: dry run (prints uid, email, current roles and planned roles; writes nothing)
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 \
  npm run migrate-admin-tiers
# ... then write the changes
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 \
  npm run migrate-admin-tiers -- --apply

# Live project
npm run migrate-admin-tiers -- --live            # dry run
npm run migrate-admin-tiers -- --apply --live
```

- **Promote pass:** docs with `admin`, without `superAdmin` and without `adminGrantedBy` (exactly the
  legacy CLI admins; Admins granted later always have `adminGrantedBy`, so reruns never promote them).
- **Re-expand pass** (always): Super Admins missing any role in `ACCOUNT_ROLES`. **Run
  `migrate-admin-tiers --apply` again whenever a role is added to `ACCOUNT_ROLES`**, so existing Super
  Admins get it.
- `--apply` sets doc `roles` to every role, `adminGrantedBy: 'migration'`, `adminGrantedAt`,
  `updatedAt`, and for **active** accounts the claims (unrelated claims kept). Deactivated accounts get
  the doc change only. Users must sign out and in again to pick up the new claims.
- Same safety as `grant-officer`: both emulator variables or neither; the live project needs `--live`.
  Never takes a password.

Until it runs, a legacy admin is treated as a scoped Admin of its own module roles (an admin-only
account manages nothing). That fails safe: access gets narrower, never wider.

## Deploy (not done — ask first)

1. Upgrade the project to the **Blaze** plan (required for Cloud Functions 2nd gen and Secret Manager).
2. Create the Firestore database in the Firebase console (Native mode). Suggested location:
   **`asia-southeast1`** (same as the functions). Enable Storage.
3. Set the production `QR_SIGNING_PRIVATE_KEY` secret (see "Keys").
4. `firebase deploy --only firestore:rules,firestore:indexes,storage,functions` from this folder.
   Ship the portal build and run `npm run migrate-admin-tiers -- --apply --live` together with this
   functions deploy (an old cached portal bundle sends `roles` without `admin` and would demote an
   Admin under the full-set semantics).
5. Grant officers with the script above (`--live`), and bootstrap at least one `--role superAdmin`.
6. **Custom tokens (Verifier PIN sign-in).** `createCustomToken` in deployed 2nd-gen functions signs
   through the IAM `signBlob` API: enable the **IAM Service Account Credentials API** and grant the
   functions' runtime service account `roles/iam.serviceAccountTokenCreator` on itself. (The
   emulator signs without IAM.)
7. Optional: a Firestore TTL policy on `activationTokens.expiresAt` to clean up expired tokens.

Follow-ups: App Check (`enforceAppCheck` is off), a revoke callable for vendors, and production key
generation.

## Storage CORS (needed for printing photos)

The portal prints an ID card by downloading the vendor photo with `fetch` and embedding it in the print page. Browsers allow that download only if the bucket sends CORS headers. The Storage emulator always sends them; the production bucket sends them only after this rule is applied. Without it, printed cards show the initials instead of the photo.

`storage-cors.json` allows `GET`/`HEAD` from every origin that serves the portal:

| Origin | What |
| --- | --- |
| `https://cebu.citypass.ph` | Production domain (primary, Firebase Hosting) |
| `https://citypass-staging.web.app`, `https://citypass-staging.firebaseapp.com` | Staging portal (project `citypass-staging`) |
| `https://citypass-29c3b.web.app`, `https://citypass-29c3b.firebaseapp.com` | Default Firebase Hosting domains (fallback) |
| `https://citypass-portal.expo.app` | Former EAS Hosting deploy, kept live as a fallback until retired |
| `http://localhost:8081`, `http://localhost:8091` | Local web dev servers |

Apply it once, and again whenever the list changes (a new domain, or retiring `expo.app`). This
changes the live bucket, so ask first:

```bash
gcloud auth login
gcloud storage buckets update gs://citypass-29c3b.firebasestorage.app --cors-file=storage-cors.json
gcloud storage buckets describe gs://citypass-29c3b.firebasestorage.app --format="default(cors_config)"  # verify
```

## Hosting (the portal at cebu.citypass.ph)

The `hosting` block in `firebase.json` serves `hosting/`: a git-ignored copy of the portal's web export (`../citypass-portal/dist`) that the deploy scripts make, because Firebase CLI 15+ refuses a public folder outside this project. It is served on
the default site `citypass-29c3b`: an SPA rewrite to `/index.html` for every path except `/_expo/**`
and `/assets/**` (a missing hashed file returns 404 instead of HTML), `Cache-Control: public,
max-age=31536000, immutable` on those hashed folders, `no-cache` on everything else (so `index.html`
is revalidated on every load), and `X-Content-Type-Options`, `Referrer-Policy` and
`X-Frame-Options: DENY` on every response. Deploy it only through the portal's production pipeline
(`npm run deploy:prod` in `../citypass-portal`, see its README), which runs
`firebase deploy --only hosting` and never touches Functions, Firestore or Storage.

`npm run serve` also starts the Hosting emulator on port 5002, serving whatever is in
`hosting/` (copy `../citypass-portal/dist` there after `npx expo export -p web`).

## Staging and production projects

`.firebaserc` defines two aliases: `staging` → `citypass-staging` and `prod` → `citypass-29c3b`. `default` stays `citypass-29c3b`.

From `functions/`:

- `npm run deploy:staging`: functions, Firestore rules and indexes, Storage rules → `citypass-staging`.
- `npm run deploy:prod`: the same → `citypass-29c3b`.
- `npm run logs:staging` / `npm run logs:prod`.

**One-time staging setup:**

- **QR signing key:** staging needs its own Ed25519 key, never the production one. Generate it with `openssl` as described under "Keys" above, then run `npx firebase functions:secrets:set QR_SIGNING_PRIVATE_KEY --project staging < qr.private.pem` and delete the local file.
- **Storage CORS:** apply it with `gsutil cors set storage-cors.json gs://citypass-staging.firebasestorage.app`.
- **First Super Admin:** create it with the `grant-officer` script against staging.
- **Custom-token signing:** mobile activation and PIN sign-in mint custom tokens, so the functions' service account must be allowed to sign as itself. Without it they fail with `iam.serviceAccounts.signBlob denied`. Run `gcloud iam service-accounts add-iam-policy-binding <PROJECT_NUMBER>-compute@developer.gserviceaccount.com --project citypass-staging --member="serviceAccount:<PROJECT_NUMBER>-compute@developer.gserviceaccount.com" --role="roles/iam.serviceAccountTokenCreator"`. Production has it; staging got it on 2026-12-13.
