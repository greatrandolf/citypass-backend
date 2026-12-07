/**
 * Activation tokens: 32 random bytes, base64url (43 chars), stored only as sha256 hex. The link
 * and the QR payload are both `<portal origin>/activate#token=<token>` (the token is in the
 * fragment, so it never reaches a hosting server or a Referer header).
 */
import { createHash, randomBytes } from "node:crypto";
import type { AccountDoc, AccountStatus, ActivationTokenDoc } from "./types.js";

export const TOKEN_BYTES = 32;
/** base64url of 32 bytes without padding. */
export const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

/** The one message for unknown, used, revoked and expired tokens (never says which). */
export const ACTIVATION_INVALID_MESSAGE =
  "This activation link has expired or was already used. Ask your administrator for a new one.";
export const ACTIVATION_INVALID_REASON = "activation-invalid";

export function newActivationToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** sha256 hex. Plain SHA-256 is enough: the token has 256 bits of entropy. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isTokenFormat(value: unknown): value is string {
  return typeof value === "string" && TOKEN_FORMAT.test(value);
}

type TokenLike = Pick<ActivationTokenDoc, "uid" | "usedAt" | "revokedAt"> & { expiresAt: { toMillis(): number } };
type AccountLike = Pick<AccountDoc, "active"> & {
  activation?: { tokenHash: string; expiresAt: { toMillis(): number } } | null;
};

/**
 * Whether a token may be redeemed now. Requires: the token doc exists, is unused, not revoked and
 * not expired (`expiresAt > now`); the account exists, is active and its live `activation` has the
 * same hash. Pure.
 */
export function activationState(
  token: TokenLike | null,
  account: AccountLike | null,
  tokenHash: string,
  now: Date,
): "ok" | "invalid" {
  if (!token || !account) return "invalid";
  if (token.usedAt != null || token.revokedAt != null) return "invalid";
  if (token.expiresAt.toMillis() <= now.getTime()) return "invalid";
  if (account.active !== true) return "invalid";
  if (!account.activation || account.activation.tokenHash !== tokenHash) return "invalid";
  return "ok";
}

type StatusInput = Pick<AccountDoc, "active" | "createdVia"> & {
  activatedAt?: unknown;
  activation?: { expiresAt: { toMillis(): number } } | null;
};

/**
 * Derived account status. Deactivated wins; admin-created accounts that were never activated are
 * pending (live token) or activation-expired; everything else (including legacy CLI accounts) is
 * active. Pure.
 */
export function accountStatus(doc: StatusInput, now: Date): AccountStatus {
  if (doc.active === false) return "deactivated";
  if (doc.createdVia === "admin" && doc.activatedAt == null) {
    const live = doc.activation != null && doc.activation.expiresAt.toMillis() > now.getTime();
    return live ? "pending" : "activation-expired";
  }
  return "active";
}

/** "j***@example.test" — first character of the local part, then the domain. Pure. */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  return `${email[0]}***${email.slice(at)}`;
}
