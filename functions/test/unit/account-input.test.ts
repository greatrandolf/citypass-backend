import { describe, expect, it } from "vitest";
import { ACCOUNT_MESSAGES, parseCreateAccount, parseSetActive, parseUpdateAccount } from "../../src/accounts/input.js";
import { ACCOUNT_ROLES } from "../../src/lib/roles.js";

function fieldErrorsOf(fn: () => unknown): Record<string, string> | string {
  try {
    fn();
    return "ok";
  } catch (error) {
    const e = error as { code?: string; details?: { fieldErrors?: Record<string, string> } };
    return e.details?.fieldErrors ?? String(e.code);
  }
}

describe("parseCreateAccount", () => {
  it("normalizes a valid request", () => {
    expect(
      parseCreateAccount({ name: "  QA   Inspector ", email: " QA.Inspector@Example.TEST ", roles: ["officer", "inspector"] }),
    ).toEqual({ name: "QA Inspector", email: "qa.inspector@example.test", roles: ["officer", "inspector"] });
  });

  it("reports every invalid field", () => {
    expect(fieldErrorsOf(() => parseCreateAccount({ name: "Q", email: "nope", roles: [] }))).toEqual({
      name: ACCOUNT_MESSAGES.nameLength,
      email: ACCOUNT_MESSAGES.emailFormat,
      roles: ACCOUNT_MESSAGES.rolesRequired,
    });
    expect(fieldErrorsOf(() => parseCreateAccount({ name: "", email: "", roles: ["officer", "officer"] }))).toEqual({
      name: ACCOUNT_MESSAGES.nameRequired,
      email: ACCOUNT_MESSAGES.emailRequired,
      roles: ACCOUNT_MESSAGES.rolesInvalid,
    });
  });

  it("accepts tier roles (Amendment A): admin needs a module, superAdmin is expanded", () => {
    expect(fieldErrorsOf(() => parseCreateAccount({ name: "QA Admin", email: "a@example.test", roles: ["admin"] }))).toEqual({
      roles: ACCOUNT_MESSAGES.adminNeedsModule,
    });
    expect(parseCreateAccount({ name: "QA Admin", email: "a@example.test", roles: ["streetSweeper", "admin"] }).roles).toEqual([
      "streetSweeper",
      "admin",
    ]);
    expect(parseCreateAccount({ name: "QA Super", email: "s@example.test", roles: ["superAdmin"] }).roles).toEqual([
      ...ACCOUNT_ROLES,
    ]);
    expect(parseUpdateAccount({ uid: "u1", roles: ["superAdmin", "ccto"] }).roles).toEqual([...ACCOUNT_ROLES]);
    expect(ACCOUNT_MESSAGES).not.toHaveProperty("adminRole");
  });

  it("never accepts unknown roles", () => {
    expect(fieldErrorsOf(() => parseCreateAccount({ name: "QA Admin", email: "a@example.test", roles: ["janitor"] }))).toEqual({
      roles: ACCOUNT_MESSAGES.rolesInvalid,
    });
    expect(fieldErrorsOf(() => parseCreateAccount({ name: "QA Admin", email: "a@example.test", roles: ["superadmin"] }))).toEqual({
      roles: ACCOUNT_MESSAGES.rolesInvalid,
    });
    expect(fieldErrorsOf(() => parseCreateAccount(null))).toBe("invalid-argument");
  });
});

describe("parseUpdateAccount / parseSetActive", () => {
  it("needs a uid and something to change", () => {
    expect(fieldErrorsOf(() => parseUpdateAccount({ uid: "u1" }))).toBe("invalid-argument");
    expect(fieldErrorsOf(() => parseUpdateAccount({ roles: ["ccto"] }))).toBe("invalid-argument");
    expect(fieldErrorsOf(() => parseUpdateAccount({ uid: "a/b", roles: ["ccto"] }))).toBe("invalid-argument");
    expect(fieldErrorsOf(() => parseUpdateAccount({ uid: "u1", roles: [] }))).toEqual({ roles: ACCOUNT_MESSAGES.rolesRequired });
    expect(parseUpdateAccount({ uid: "u1", roles: ["ccto", "streetSweeper"] })).toEqual({
      uid: "u1",
      roles: ["streetSweeper", "ccto"],
    });
  });

  it("requires a boolean active", () => {
    expect(parseSetActive({ uid: "u1", active: false })).toEqual({ uid: "u1", active: false });
    expect(fieldErrorsOf(() => parseSetActive({ uid: "u1", active: "no" }))).toBe("invalid-argument");
  });
});
