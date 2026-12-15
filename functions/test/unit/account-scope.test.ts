/** UA35: the account-management scope truth table. */
import { describe, expect, it } from "vitest";
import { canGrant, canManage, outOfScope, scopeOf, type AccountScope } from "../../src/lib/account-scope.js";
import { ACCOUNT_ROLES, type AccountRole } from "../../src/lib/roles.js";

const SUPER: AccountScope = { tier: "super" };
const ADMIN_VENDOR: AccountScope = { tier: "admin", modules: ["officer", "inspector"] };
const ADMIN_SWEEPER: AccountScope = { tier: "admin", modules: ["streetSweeper"] };

// [target / request roles, super, adminVendor, adminSweeper]
const TABLE: [string, AccountRole[], boolean, boolean, boolean][] = [
  ["[inspector]", ["inspector"], true, true, false],
  ["[officer, inspector]", ["officer", "inspector"], true, true, false],
  ["[streetSweeper]", ["streetSweeper"], true, false, true],
  ["[ccto]", ["ccto"], true, false, false],
  ["[ciLocation] (ci-location-role Q4)", ["ciLocation"], true, false, false],
  ["[inspector, ciLocation]", ["inspector", "ciLocation"], true, false, false],
  ["[inspector, streetSweeper]", ["inspector", "streetSweeper"], true, false, false],
  ["[admin, inspector]", ["admin", "inspector"], true, false, false],
  ["ACCOUNT_ROLES (super admin)", [...ACCOUNT_ROLES], true, false, false],
  ["[] (legacy, no roles)", [], true, false, false],
];

describe("canManage / canGrant (UA35)", () => {
  it.each(TABLE)("%s", (_label, roles, sup, vendor, sweeper) => {
    expect([canManage(SUPER, roles), canManage(ADMIN_VENDOR, roles), canManage(ADMIN_SWEEPER, roles)]).toEqual([
      sup,
      vendor,
      sweeper,
    ]);
    expect([canGrant(SUPER, roles), canGrant(ADMIN_VENDOR, roles), canGrant(ADMIN_SWEEPER, roles)]).toEqual([
      sup,
      vendor,
      sweeper,
    ]);
  });

  it("Q4: an Admin with ciLocation in its modules may manage and grant CI accounts", () => {
    const ci: AccountScope = { tier: "admin", modules: ["inspector", "ciLocation"] };
    expect(canManage(ci, ["ciLocation"])).toBe(true);
    expect(canGrant(ci, ["inspector", "ciLocation"])).toBe(true);
    expect(canGrant(ci, ["officer", "ciLocation"])).toBe(false);
  });

  it("a legacy doc without a roles field is Super Admin only", () => {
    expect(canManage(SUPER, undefined)).toBe(true);
    expect(canManage(ADMIN_VENDOR, undefined)).toBe(false);
    expect(canManage(ADMIN_VENDOR, null)).toBe(false);
  });

  it("an unexpanded superAdmin target is still out of an Admin's scope", () => {
    expect(canManage(ADMIN_VENDOR, ["superAdmin", "inspector"])).toBe(false);
  });
});

describe("scopeOf (UA35)", () => {
  it("null for module-only roles; admin + modules; super whenever superAdmin is present", () => {
    expect(scopeOf([])).toBeNull();
    expect(scopeOf(["officer", "inspector", "streetSweeper", "ccto", "ciLocation"])).toBeNull();
    expect(scopeOf(["officer", "inspector", "admin"])).toEqual({ tier: "admin", modules: ["officer", "inspector"] });
    expect(scopeOf(["streetSweeper", "admin"])).toEqual({ tier: "admin", modules: ["streetSweeper"] });
    expect(scopeOf(["admin"])).toEqual({ tier: "admin", modules: [] });
    expect(scopeOf([...ACCOUNT_ROLES])).toEqual({ tier: "super" });
    expect(scopeOf(["superAdmin"])).toEqual({ tier: "super" });
  });

  it("an Admin with no modules manages nothing", () => {
    const empty = scopeOf(["admin"]) as AccountScope;
    for (const [, roles] of TABLE) expect(canManage(empty, roles)).toBe(false);
  });
});

describe("outOfScope", () => {
  it("is permission-denied with one message and reason out-of-scope", () => {
    const error = outOfScope();
    expect(error.code).toBe("permission-denied");
    expect(error.message).toBe("You can't manage this account.");
    expect(error.details).toEqual({ reason: "out-of-scope" });
  });
});
