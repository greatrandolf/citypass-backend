import { requireStaff } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { ciVendorFrom, parseCiLocationRequest, toCiLocationDto } from "../lib/ci-location.js";
import { COLLECTIONS } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { keyRing, QR_SIGNING_PRIVATE_KEY } from "../lib/secrets.js";
import type { CiLocationDto, VendorDoc } from "../lib/types.js";
import { decidePass } from "./verify-pass.js";

/** Reads `vendors/{id}` (or null) for `decidePass`. */
export async function loadVendorDoc(id: string): Promise<VendorDoc | null> {
  const snap = await db().collection(COLLECTIONS.vendors).doc(id).get();
  return snap.exists ? (snap.data() as VendorDoc) : null;
}

/**
 * CI Location (ci-location-verification): the vendor of a scanned QR with its pin and where the pin
 * came from. `ciLocation` accounts only (ci-location-role D2; an expanded Super Admin has the role,
 * `inspector` alone does not pass). Same QR checks as `verifyPass`
 * without a printed card; a valid or expired card is accepted, any other result is an error with a
 * `reason`. Writes nothing (no scan doc: this is not a pass check).
 */
export const getVendorLocation = callable<{ token: string }, CiLocationDto>(
  "getVendorLocation",
  async (request) => {
    await requireStaff(request.auth, ["ciLocation"], loadOfficer);
    const { token } = parseCiLocationRequest(request.data);
    const { vendor, passStatus } = ciVendorFrom(await decidePass(token, keyRing(), loadVendorDoc, new Date()));
    return toCiLocationDto(vendor, passStatus);
  },
  { secrets: [QR_SIGNING_PRIVATE_KEY] },
);
