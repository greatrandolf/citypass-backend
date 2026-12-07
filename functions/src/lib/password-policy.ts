/**
 * Web activation password policy. Same rules and messages as the portal's
 * `utils/password-policy.ts`, duplicated on purpose (no cross-folder imports).
 */
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

export const PASSWORD_MESSAGES = {
  length: `Use ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`,
  mix: "Include at least one letter and one number",
  email: "Don't use your email address as your password",
} as const;

/** The first rule `password` breaks, or null. Pure. */
export function validatePassword(password: unknown, email: string): string | null {
  if (typeof password !== "string" || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    return PASSWORD_MESSAGES.length;
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return PASSWORD_MESSAGES.mix;
  const lower = password.toLowerCase();
  const mail = email.trim().toLowerCase();
  const local = mail.split("@")[0];
  if (lower === mail || (local.length > 0 && lower === local)) return PASSWORD_MESSAGES.email;
  return null;
}
