/** Who may call the Street Sweepers callables (feature plan D1, D2). */
import type { CallableRequest } from "firebase-functions/v2/https";
import { requireStaff, type CallerContext } from "../lib/auth.js";
import { loadOfficer } from "../lib/firebase.js";

/**
 * An active `officers/{uid}` doc whose roles include `streetSweeper`, plus the claim. Covers Super
 * Admins (every role) and `admin + streetSweeper`; vendor roles, CCTO and plain admins are denied.
 */
export function requireSweeperStaff(auth: CallableRequest["auth"]): Promise<CallerContext> {
  return requireStaff(auth, ["streetSweeper"], loadOfficer);
}
