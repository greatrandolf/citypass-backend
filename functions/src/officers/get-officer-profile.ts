import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { loadOfficer } from "../lib/firebase.js";
import { ACCOUNT_ROLES } from "../lib/roles.js";
import type { OfficerProfileDto } from "../lib/types.js";

/**
 * The caller's `officers/{uid}` profile and effective roles (portal sign-in routing, footer and
 * printer badge). Any active staff role may call it; `permission-denied` for everyone else.
 */
export const getOfficerProfile = callable<void, OfficerProfileDto>("getOfficerProfile", async (request) => {
  const { uid, officer, roles } = await requireStaff(request.auth, ACCOUNT_ROLES, loadOfficer);
  return {
    uid,
    name: officer.name,
    email: officer.email,
    desk: officer.desk,
    deskPrinter: officer.deskPrinter,
    active: officer.active,
    createdAt: officer.createdAt ? officer.createdAt.toDate().toISOString() : null,
    roles,
  };
});
