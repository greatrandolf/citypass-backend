/**
 * Staff role vocabulary. Each role is a boolean custom claim with the same key (`officer: true`, …)
 * and is mirrored in `officers/{uid}.roles`.
 *
 * Tiers (Amendment A):
 * - `superAdmin`: every module and every account. An account with `superAdmin` always holds EVERY
 *   role in `ACCOUNT_ROLES` (claims and doc), written through `expandRoles` on every role write.
 *   `superAdmin` alone grants nothing: no check anywhere special-cases it.
 * - `admin`: a scoped Admin, managing only accounts inside its own module roles
 *   (see `account-scope.ts`).
 */

/** Feature modules an account can be given. */
export const MODULE_ROLES = ["officer", "inspector", "streetSweeper", "ccto"] as const;
export type ModuleRole = (typeof MODULE_ROLES)[number];

/** Account-administration tiers. */
export const TIER_ROLES = ["admin", "superAdmin"] as const;
export type TierRole = (typeof TIER_ROLES)[number];

export const ACCOUNT_ROLES = [...MODULE_ROLES, ...TIER_ROLES] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];

/** Roles a request may name in createAccount / updateAccount (scope is checked separately). */
export const GRANTABLE_ROLES = ACCOUNT_ROLES;
export type GrantableRole = AccountRole;

export function isAccountRole(value: unknown): value is AccountRole {
  return typeof value === "string" && (ACCOUNT_ROLES as readonly string[]).includes(value);
}

export function isGrantableRole(value: unknown): value is GrantableRole {
  return isAccountRole(value);
}

export function isModuleRole(value: unknown): value is ModuleRole {
  return typeof value === "string" && (MODULE_ROLES as readonly string[]).includes(value);
}

/** The staff roles set to `true` in a claims object, in `ACCOUNT_ROLES` order. Pure. */
export function rolesFromClaims(claims: Record<string, unknown> | null | undefined): AccountRole[] {
  if (!claims) return [];
  return ACCOUNT_ROLES.filter((role) => claims[role] === true);
}

/** Known roles from a stored `roles` array (unknown values dropped), in `ACCOUNT_ROLES` order. */
export function normalizeRoles(roles: readonly unknown[] | null | undefined): AccountRole[] {
  if (!roles) return [];
  return ACCOUNT_ROLES.filter((role) => roles.includes(role));
}

/**
 * The roles to store for an account: every role in `ACCOUNT_ROLES` when `superAdmin` is present,
 * otherwise `roles` normalized (known, deduplicated, `ACCOUNT_ROLES` order). Idempotent. Every role
 * write (callables, CLI, migration) goes through this.
 */
export function expandRoles(roles: readonly unknown[] | null | undefined): AccountRole[] {
  const normalized = normalizeRoles(roles);
  return normalized.includes("superAdmin") ? [...ACCOUNT_ROLES] : normalized;
}

/** The module roles of a role set. */
export function moduleRolesOf(roles: readonly AccountRole[]): ModuleRole[] {
  return MODULE_ROLES.filter((role) => roles.includes(role));
}

/** True when any tier role (`admin` / `superAdmin`) is in `roles`. */
export function hasTier(roles: readonly AccountRole[]): boolean {
  return TIER_ROLES.some((role) => roles.includes(role));
}

export type Claims = Record<string, unknown>;

/** Removes every staff role claim (deactivation); unrelated keys stay. Pure. */
export function withoutRoleClaims(existing: Claims | null | undefined): Claims {
  const next: Claims = { ...(existing ?? {}) };
  for (const role of ACCOUNT_ROLES) delete next[role];
  return next;
}

/**
 * Replaces every staff role claim with `roles` (pass `expandRoles(...)`), keeping unrelated keys of
 * `existing`. Pure.
 */
export function claimsForAccount(roles: readonly AccountRole[], existing: Claims | null | undefined): Claims {
  const next = withoutRoleClaims(existing);
  for (const role of roles) next[role] = true;
  return next;
}
