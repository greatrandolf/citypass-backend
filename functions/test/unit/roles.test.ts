import { describe, expect, it } from "vitest";
import {
  ACCOUNT_ROLES,
  claimsForAccount,
  expandRoles,
  GRANTABLE_ROLES,
  isGrantableRole,
  MODULE_ROLES,
  normalizeRoles,
  rolesFromClaims,
  TIER_ROLES,
  withoutRoleClaims,
} from "../../src/lib/roles.js";

describe("roles vocabulary (UA34)", () => {
  it("ACCOUNT_ROLES = modules + tiers, including superAdmin; every role is grantable", () => {
    expect(ACCOUNT_ROLES).toContain("superAdmin");
    expect(ACCOUNT_ROLES).toEqual([...MODULE_ROLES, ...TIER_ROLES]);
    expect(GRANTABLE_ROLES).toEqual(ACCOUNT_ROLES);
    for (const role of ACCOUNT_ROLES) expect(isGrantableRole(role)).toBe(true);
    expect(isGrantableRole("Officer")).toBe(false);
    expect(isGrantableRole("superadmin")).toBe(false);
  });

  it("rolesFromClaims reads only boolean true claims, in a stable order", () => {
    expect(rolesFromClaims({ admin: true, officer: true, ccto: "true", streetSweeper: false, other: true })).toEqual([
      "officer",
      "admin",
    ]);
    expect(rolesFromClaims({ superAdmin: true })).toEqual(["superAdmin"]);
    expect(rolesFromClaims(null)).toEqual([]);
  });

  it("normalizeRoles drops unknown values", () => {
    expect(normalizeRoles(["admin", "janitor", "officer", 3])).toEqual(["officer", "admin"]);
    expect(normalizeRoles(undefined)).toEqual([]);
  });
});

describe("expandRoles (UA34)", () => {
  it("superAdmin expands to every role in ACCOUNT_ROLES", () => {
    expect(expandRoles(["superAdmin"])).toEqual([...ACCOUNT_ROLES]);
    expect(expandRoles(["superAdmin", "ccto"])).toEqual([...ACCOUNT_ROLES]);
    // Iterates ACCOUNT_ROLES: a newly added role is covered without editing this test.
    for (const role of ACCOUNT_ROLES) expect(expandRoles(["superAdmin"])).toContain(role);
  });

  it("is idempotent and leaves sets without superAdmin normalized (deduplicated, stable order)", () => {
    for (const roles of [["superAdmin"], ["ccto", "officer", "officer"], ["admin", "inspector"], []]) {
      expect(expandRoles(expandRoles(roles))).toEqual(expandRoles(roles));
    }
    expect(expandRoles(["ccto", "officer", "officer", "janitor"])).toEqual(["officer", "ccto"]);
    expect(expandRoles(["admin", "streetSweeper"])).toEqual(["streetSweeper", "admin"]);
    expect(expandRoles(undefined)).toEqual([]);
  });
});

describe("claims", () => {
  it("claimsForAccount(expandRoles([superAdmin])) sets every role true and keeps unrelated keys (UA34)", () => {
    const claims = claimsForAccount(expandRoles(["superAdmin"]), { team: "x", officer: false });
    for (const role of ACCOUNT_ROLES) expect(claims[role]).toBe(true);
    expect(claims.team).toBe("x");
    expect(Object.keys(claims).sort()).toEqual([...ACCOUNT_ROLES, "team"].sort());
  });

  it("claimsForAccount replaces every staff role claim (tiers included)", () => {
    const existing = { officer: true, admin: true, superAdmin: true, team: "north" };
    expect(claimsForAccount(["streetSweeper"], existing)).toEqual({ team: "north", streetSweeper: true });
    expect(existing).toEqual({ officer: true, admin: true, superAdmin: true, team: "north" });
    expect(claimsForAccount(["inspector", "officer"], undefined)).toEqual({ inspector: true, officer: true });
  });

  it("withoutRoleClaims strips every staff claim, superAdmin included", () => {
    expect(withoutRoleClaims({ officer: true, admin: true, superAdmin: true, ccto: true, team: "north" })).toEqual({
      team: "north",
    });
  });
});
