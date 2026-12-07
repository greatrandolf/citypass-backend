/** Request parsing for the account callables. Pure; field messages match the portal's form. */
import { HttpsError } from "firebase-functions/v2/https";
import { cleanText, isPlainObject } from "../lib/validation.js";
import { expandRoles, isGrantableRole, moduleRolesOf, type GrantableRole } from "../lib/roles.js";

export const ACCOUNT_MESSAGES = {
  nameRequired: "Enter the full name",
  nameLength: "Name must be 2 to 80 characters",
  emailRequired: "Enter the email address",
  emailFormat: "Enter a valid email address",
  emailTaken: "An account with this email already exists",
  rolesRequired: "Select at least one role",
  rolesInvalid: "Choose roles from the list",
  adminNeedsModule: "Select at least one module for this admin",
} as const;

export type AccountField = "name" | "email" | "roles";
export type AccountFieldErrors = Partial<Record<AccountField, string>>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL = 254;

export function invalidAccount(fieldErrors: AccountFieldErrors): HttpsError {
  return new HttpsError("invalid-argument", "Some account details are invalid.", { fieldErrors });
}

function checkName(value: unknown): { name?: string; error?: string } {
  if (typeof value !== "string" || !cleanText(value)) return { error: ACCOUNT_MESSAGES.nameRequired };
  const name = cleanText(value);
  if (name.length < 2 || name.length > 80) return { error: ACCOUNT_MESSAGES.nameLength };
  return { name };
}

/**
 * `roles` is the account's FULL role set (Amendment A): any grantable role, no duplicates. The
 * result is expanded (`superAdmin` → every role) and in stable order. Whether the caller may grant
 * it is checked separately (`canGrant`).
 */
function checkRoles(value: unknown): { roles?: GrantableRole[]; error?: string } {
  if (!Array.isArray(value) || value.length === 0) return { error: ACCOUNT_MESSAGES.rolesRequired };
  if (!value.every(isGrantableRole) || new Set(value).size !== value.length) {
    return { error: ACCOUNT_MESSAGES.rolesInvalid };
  }
  const roles = expandRoles(value);
  // A scoped Admin with no module would manage nothing (a Super Admin is expanded, so it has all).
  if (roles.includes("admin") && moduleRolesOf(roles).length === 0) return { error: ACCOUNT_MESSAGES.adminNeedsModule };
  return { roles };
}

export type CreateAccountInput = { name: string; email: string; roles: GrantableRole[] };

export function parseCreateAccount(data: unknown): CreateAccountInput {
  if (!isPlainObject(data)) throw new HttpsError("invalid-argument", "Account details are required.");
  const errors: AccountFieldErrors = {};
  const name = checkName(data.name);
  if (name.error) errors.name = name.error;
  const rawEmail = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
  if (!rawEmail) errors.email = ACCOUNT_MESSAGES.emailRequired;
  else if (rawEmail.length > MAX_EMAIL || !EMAIL.test(rawEmail)) errors.email = ACCOUNT_MESSAGES.emailFormat;
  const roles = checkRoles(data.roles);
  if (roles.error) errors.roles = roles.error;
  if (Object.keys(errors).length > 0) throw invalidAccount(errors);
  return { name: name.name as string, email: rawEmail, roles: roles.roles as GrantableRole[] };
}

export type UpdateAccountInput = { uid: string; name?: string; roles?: GrantableRole[] };

export function isUid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !value.includes("/");
}

export function parseUid(data: unknown): string {
  if (!isPlainObject(data) || !isUid(data.uid)) throw new HttpsError("invalid-argument", "uid is required.");
  return data.uid;
}

export function parseUpdateAccount(data: unknown): UpdateAccountInput {
  const uid = parseUid(data);
  const body = data as Record<string, unknown>;
  if (body.name === undefined && body.roles === undefined) {
    throw new HttpsError("invalid-argument", "Change the name or the roles.");
  }
  const errors: AccountFieldErrors = {};
  const out: UpdateAccountInput = { uid };
  if (body.name !== undefined) {
    const name = checkName(body.name);
    if (name.error) errors.name = name.error;
    else out.name = name.name;
  }
  if (body.roles !== undefined) {
    const roles = checkRoles(body.roles);
    if (roles.error) errors.roles = roles.error;
    else out.roles = roles.roles;
  }
  if (Object.keys(errors).length > 0) throw invalidAccount(errors);
  return out;
}

export function parseSetActive(data: unknown): { uid: string; active: boolean } {
  const uid = parseUid(data);
  const active = (data as Record<string, unknown>).active;
  if (typeof active !== "boolean") throw new HttpsError("invalid-argument", "active must be true or false.");
  return { uid, active };
}
