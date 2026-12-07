import type { CallableRequest } from "firebase-functions/v2/https";
import { describe, expect, it } from "vitest";
import { requireAccountManager, requireOfficer, requireStaff, type OfficerRecord } from "../../src/lib/auth.js";
import { ACCOUNT_ROLES } from "../../src/lib/roles.js";

type Auth = CallableRequest["auth"];

function auth(claims: Record<string, unknown>, uid = "u1"): Auth {
  // Only `uid` and `token` claims are read by the guard; the rest of DecodedIdToken is irrelevant here.
  return { uid, rawToken: "t", token: { uid, ...claims } as unknown as NonNullable<Auth>["token"] };
}

const active: OfficerRecord = { name: "Test Officer", email: "o@example.test", desk: "D", deskPrinter: "P", active: true };
const load = (record: OfficerRecord | null) => async () => record;

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("requireStaff", () => {
  it("rejects missing auth as unauthenticated", async () => {
    expect(await codeOf(requireOfficer(undefined, load(active)))).toBe("unauthenticated");
  });

  it("rejects users without the claim", async () => {
    expect(await codeOf(requireOfficer(auth({}), load(active)))).toBe("permission-denied");
    expect(await codeOf(requireOfficer(auth({ officer: "true" }), load(active)))).toBe("permission-denied");
    expect(await codeOf(requireOfficer(auth({ inspector: true }), load(active)))).toBe("permission-denied");
  });

  it("rejects officers without an active doc", async () => {
    expect(await codeOf(requireOfficer(auth({ officer: true }), load(null)))).toBe("permission-denied");
    expect(await codeOf(requireOfficer(auth({ officer: true }), load({ ...active, active: false })))).toBe(
      "permission-denied",
    );
  });

  it("accepts an active officer, and inspectors where allowed", async () => {
    await expect(requireOfficer(auth({ officer: true }), load(active))).resolves.toMatchObject({
      uid: "u1",
      roles: ["officer"],
    });
    await expect(requireStaff(auth({ inspector: true }), ["officer", "inspector"], load(active))).resolves.toMatchObject(
      { roles: ["inspector"] },
    );
  });
});

describe("requireStaff with doc roles (user accounts)", () => {
  it("uses claims ∩ doc roles when the doc has roles", async () => {
    const doc: OfficerRecord = { ...active, roles: ["streetSweeper", "admin"] };
    // The officer claim is stale (removed from the doc): denied before the token refreshes.
    expect(await codeOf(requireOfficer(auth({ officer: true, admin: true }), load(doc)))).toBe("permission-denied");
    await expect(requireAccountManager(auth({ officer: true, admin: true }), load(doc))).resolves.toMatchObject({
      roles: ["admin"],
      scope: { tier: "admin", modules: [] },
    });
  });

  it("falls back to claims only for docs without roles (legacy)", async () => {
    await expect(requireOfficer(auth({ officer: true }), load(active))).resolves.toMatchObject({ roles: ["officer"] });
  });

  it("requireAccountManager needs a tier claim, the doc role and an active doc", async () => {
    const admin: OfficerRecord = { ...active, roles: ["admin"] };
    expect(await codeOf(requireAccountManager(undefined, load(admin)))).toBe("unauthenticated");
    expect(await codeOf(requireAccountManager(auth({ officer: true }), load({ ...admin, roles: ["officer"] })))).toBe(
      "permission-denied",
    );
    expect(await codeOf(requireAccountManager(auth({ admin: true }), load({ ...admin, active: false })))).toBe(
      "permission-denied",
    );
    expect(await codeOf(requireAccountManager(auth({ admin: true }), load({ ...admin, roles: ["officer"] })))).toBe(
      "permission-denied",
    );
    await expect(requireAccountManager(auth({ admin: true }), load(admin))).resolves.toMatchObject({ roles: ["admin"] });
  });

  it("requireAccountManager returns the full effective roles and the scope (Amendment A)", async () => {
    const vendorAdmin: OfficerRecord = { ...active, roles: ["officer", "inspector", "admin"] };
    await expect(
      requireAccountManager(auth({ officer: true, inspector: true, admin: true, team: "x" }), load(vendorAdmin)),
    ).resolves.toMatchObject({ roles: ["officer", "inspector", "admin"], scope: { tier: "admin", modules: ["officer", "inspector"] } });

    const allClaims = Object.fromEntries(ACCOUNT_ROLES.map((r) => [r, true]));
    await expect(
      requireAccountManager(auth(allClaims), load({ ...active, roles: [...ACCOUNT_ROLES] })),
    ).resolves.toMatchObject({ roles: [...ACCOUNT_ROLES], scope: { tier: "super" } });

    // Stale tier claim: the doc no longer has admin → not a manager.
    expect(
      await codeOf(requireAccountManager(auth({ admin: true, streetSweeper: true }), load({ ...active, roles: ["streetSweeper"] }))),
    ).toBe("permission-denied");
    // Module roles only → not a manager.
    expect(
      await codeOf(requireAccountManager(auth({ officer: true, inspector: true }), load({ ...active, roles: ["officer", "inspector"] }))),
    ).toBe("permission-denied");
  });

  it("superAdmin alone passes no module check and is not an account manager (no implicit power)", async () => {
    const onlySuper: OfficerRecord = { ...active, roles: ["superAdmin"] };
    expect(await codeOf(requireAccountManager(auth({ superAdmin: true }), load(onlySuper)))).toBe("permission-denied");
    expect(await codeOf(requireOfficer(auth({ superAdmin: true }), load(onlySuper)))).toBe("permission-denied");
    expect(await codeOf(requireStaff(auth({ superAdmin: true }), ["officer", "inspector"], load(onlySuper)))).toBe(
      "permission-denied",
    );
  });

  it("new roles are recognized from claims", async () => {
    await expect(
      requireStaff(auth({ streetSweeper: true, ccto: true }), ["streetSweeper", "ccto"], load(active)),
    ).resolves.toMatchObject({ roles: ["streetSweeper", "ccto"] });
    expect(await codeOf(requireOfficer(auth({ streetSweeper: true, ccto: true, admin: true }), load(active)))).toBe(
      "permission-denied",
    );
  });
});
