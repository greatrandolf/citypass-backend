/** UA37 (logic): which officers docs the admin-tier migration changes. The emulator run is in the notes. */
import { describe, expect, it } from "vitest";
import { planFor } from "../../scripts/migrate-admin-tiers.js";
import { ACCOUNT_ROLES } from "../../src/lib/roles.js";

describe("migrate-admin-tiers planFor", () => {
  it("promotes legacy CLI admins (admin, no superAdmin, no adminGrantedBy), active or not", () => {
    expect(planFor("l1", { email: "l1@example.test", active: true, roles: ["officer", "admin"] })).toMatchObject({
      pass: "promote",
      active: true,
      current: ["officer", "admin"],
      planned: [...ACCOUNT_ROLES],
    });
    expect(planFor("l2", { active: false, roles: ["admin"] })).toMatchObject({ pass: "promote", active: false });
  });

  it("never promotes an Admin granted after the tiers (adminGrantedBy set)", () => {
    for (const by of ["sa-uid", "cli", "migration"]) {
      expect(planFor("p", { active: true, roles: ["admin", "inspector"], adminGrantedBy: by })).toBeNull();
    }
  });

  it("re-expands a Super Admin missing a role; a complete one is left alone", () => {
    const missing = ACCOUNT_ROLES.filter((r) => r !== "ccto");
    expect(planFor("s", { active: true, roles: missing, adminGrantedBy: "cli" })).toMatchObject({
      pass: "re-expand",
      planned: [...ACCOUNT_ROLES],
    });
    expect(planFor("s2", { active: true, roles: [...ACCOUNT_ROLES], adminGrantedBy: "migration" })).toBeNull();
  });

  it("AC2 (ci-location-role): a Super Admin lacking only ciLocation is re-expanded", () => {
    const before = ACCOUNT_ROLES.filter((r) => r !== "ciLocation");
    expect(planFor("s3", { active: true, roles: before, adminGrantedBy: "migration" })).toMatchObject({
      pass: "re-expand",
      planned: [...ACCOUNT_ROLES],
    });
  });

  it("ignores module-only and legacy no-roles docs", () => {
    expect(planFor("o", { active: true, roles: ["officer"] })).toBeNull();
    expect(planFor("legacy", { active: true })).toBeNull();
  });
});
