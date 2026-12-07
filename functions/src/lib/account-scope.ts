/**
 * Who may manage which accounts (Amendment A). Pure; the account callables call these with the
 * caller's EFFECTIVE roles (claims ∩ doc roles, from `requireStaff`) and the target's doc roles.
 *
 * - A Super Admin (`superAdmin`) manages and grants everything.
 * - A scoped Admin (`admin` without `superAdmin`) manages a target only when the target has no tier
 *   role (`admin` / `superAdmin`), has at least one module role (legacy docs without roles are Super
 *   Admin only), and every module role of the target is one of the Admin's own modules. A request is
 *   grantable under the same rules.
 */
import { HttpsError } from "firebase-functions/v2/https";
import { hasTier, moduleRolesOf, normalizeRoles, type AccountRole, type ModuleRole } from "./roles.js";

export type AccountScope = { tier: "super" } | { tier: "admin"; modules: ModuleRole[] };

export const OUT_OF_SCOPE_MESSAGE = "You can't manage this account.";
export const OUT_OF_SCOPE_REASON = "out-of-scope";

/** The caller's scope, or null when it is not an account manager. */
export function scopeOf(effectiveRoles: readonly AccountRole[]): AccountScope | null {
  if (effectiveRoles.includes("superAdmin")) return { tier: "super" };
  if (effectiveRoles.includes("admin")) return { tier: "admin", modules: moduleRolesOf(effectiveRoles) };
  return null;
}

/** Whether `scope` may see and change an account whose stored roles are `targetRoles`. */
export function canManage(scope: AccountScope, targetRoles: readonly unknown[] | null | undefined): boolean {
  if (scope.tier === "super") return true;
  const roles = normalizeRoles(targetRoles);
  if (hasTier(roles)) return false;
  const modules = moduleRolesOf(roles);
  if (modules.length === 0) return false;
  return modules.every((role) => scope.modules.includes(role));
}

/** Whether `scope` may give an account exactly `requestedRoles`. Same rules as `canManage`. */
export function canGrant(scope: AccountScope, requestedRoles: readonly AccountRole[]): boolean {
  return canManage(scope, requestedRoles);
}

/** The one error for every scope denial (it does not say which rule failed). */
export function outOfScope(): HttpsError {
  return new HttpsError("permission-denied", OUT_OF_SCOPE_MESSAGE, { reason: OUT_OF_SCOPE_REASON });
}
