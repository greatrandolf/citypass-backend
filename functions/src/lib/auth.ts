/** Caller authorization for callables: Firebase Auth + custom claims + an active `officers/{uid}` doc. */
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { scopeOf, type AccountScope } from "./account-scope.js";
import { ACCOUNT_ROLES, normalizeRoles, rolesFromClaims, type AccountRole } from "./roles.js";

export type { AccountRole } from "./roles.js";

export type OfficerRecord = {
  name: string;
  email: string;
  desk: string;
  deskPrinter: string;
  active: boolean;
  /** Source of truth for display and (with the claims) for server checks. Missing on old fixtures. */
  roles?: AccountRole[];
  createdAt?: { toDate(): Date } | null;
};

export type CallerContext = { uid: string; roles: AccountRole[]; officer: OfficerRecord };

/** Loads `officers/{uid}`; injected so the guard can be unit tested without Firestore. */
export type OfficerLoader = (uid: string) => Promise<OfficerRecord | null>;

type Auth = CallableRequest["auth"];

export function claimRoles(auth: Auth): AccountRole[] {
  if (!auth) return [];
  return rolesFromClaims(auth.token as Record<string, unknown>);
}

const NOT_AUTHORIZED = "This account is not authorized for the CityPass portal.";

/**
 * Throws `unauthenticated` without a signed-in user, and `permission-denied` unless the caller has
 * one of `allowed` as a custom claim AND an `officers/{uid}` doc with `active: true`. When the doc
 * has a `roles` array, the effective roles are claims ∩ doc roles, so a role removed by an admin
 * stops working before the ID token refreshes.
 */
export async function requireStaff(
  auth: Auth,
  allowed: readonly AccountRole[],
  loadOfficer: OfficerLoader,
): Promise<CallerContext> {
  if (!auth) throw new HttpsError("unauthenticated", "Sign in to continue.");
  let roles = claimRoles(auth).filter((r) => allowed.includes(r));
  if (roles.length === 0) throw new HttpsError("permission-denied", NOT_AUTHORIZED);
  const officer = await loadOfficer(auth.uid);
  if (!officer || officer.active !== true) throw new HttpsError("permission-denied", NOT_AUTHORIZED);
  if (Array.isArray(officer.roles)) {
    const docRoles = normalizeRoles(officer.roles);
    roles = roles.filter((r) => docRoles.includes(r));
    if (roles.length === 0) throw new HttpsError("permission-denied", NOT_AUTHORIZED);
  }
  return { uid: auth.uid, roles, officer };
}

export function requireOfficer(auth: Auth, loadOfficer: OfficerLoader): Promise<CallerContext> {
  return requireStaff(auth, ["officer"], loadOfficer);
}

/**
 * The five account-management callables (User Accounts): a Super Admin or a scoped Admin with an
 * active doc. Returns the caller's full effective roles and its scope; `permission-denied` (the
 * usual "not authorized" message) for everyone else.
 */
export async function requireAccountManager(
  auth: Auth,
  loadOfficer: OfficerLoader,
): Promise<CallerContext & { scope: AccountScope }> {
  const caller = await requireStaff(auth, ACCOUNT_ROLES, loadOfficer);
  const scope = scopeOf(caller.roles);
  // "Expanded or nothing": a real Super Admin also holds `admin` (expandRoles), so a bare
  // Super Admin tier without `admin` (e.g. a manual console edit) gets no account management.
  if (!scope || !caller.roles.includes("admin")) throw new HttpsError("permission-denied", NOT_AUTHORIZED);
  return { ...caller, scope };
}
