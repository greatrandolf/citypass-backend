import { HttpsError } from "firebase-functions/v2/https";
import { requireOfficer } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS } from "../lib/config.js";
import { manilaDate } from "../lib/dates.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { QR_SIGNING_PRIVATE_KEY, signingKey } from "../lib/secrets.js";
import { toVendorDto, type AssociationDoc, type VendorDto } from "../lib/types.js";
import {
  hasErrors,
  issueLocationError,
  isPlainObject,
  prepareVendor,
  readVendorFields,
  validateVendorFields,
  VENDOR_FORM_MESSAGES,
  type FieldErrors,
} from "../lib/validation.js";
import { issueVendors } from "./store.js";

/**
 * The portal's `NewVendorInput`. Optional fields may be blank or null. `photoUri` is ignored:
 * photos go through Storage + `setVendorPhoto`.
 */
export type IssueVendorRequest = {
  fullName: string;
  associationCode: string;
  businessType: string;
  businessAddress: string;
  contactNumber?: string | null;
  sex?: "F" | "M" | null;
  birthDate?: string | null;
  civilStatus?: string | null;
  birthPlace?: string | null;
  residentialAddress?: string | null;
  registeredBarangay?: string | null;
  emergencyContactName?: string | null;
  emergencyContactAddress?: string | null;
  emergencyContactNumber?: string | null;
  expiryDate: string;
  /**
   * Accepted only blank or null; refused otherwise (ci-location-live-view): the pin is set with CI
   * Location in the inspector app, so a new vendor never has one.
   */
  businessLocation?: string | null;
  photoUri?: string | null;
};

function invalid(fieldErrors: FieldErrors): HttpsError {
  return new HttpsError("invalid-argument", "Some vendor details are invalid.", { fieldErrors });
}

export const issueVendor = callable<IssueVendorRequest, VendorDto>(
  "issueVendor",
  async (request) => {
    const caller = await requireOfficer(request.auth, loadOfficer);
    if (!isPlainObject(request.data)) throw new HttpsError("invalid-argument", "Vendor details are required.");

    const now = new Date();
    // The pin is never taken from the portal: a new vendor's `businessLocation` is always null.
    const fields = { ...readVendorFields(request.data), businessLocation: "" };
    // Checked before the association read and any write, so a refused pin uses no vendor ID.
    const errors: FieldErrors = { ...validateVendorFields(fields, manilaDate(now)), ...issueLocationError(request.data) };
    if (hasErrors(errors)) throw invalid(errors);

    const prepared = prepareVendor(fields);
    const association = await db().collection(COLLECTIONS.associations).doc(prepared.associationCode).get();
    if (!association.exists) throw invalid({ associationCode: VENDOR_FORM_MESSAGES.associationRequired });
    const associationName = (association.data() as AssociationDoc).name;

    const [outcome] = await issueVendors(db(), [{ ...prepared, associationName }], {
      uid: caller.uid,
      source: "manual",
      now,
      key: signingKey(),
    });
    if (outcome.kind === "duplicate") {
      throw new HttpsError("already-exists", "A vendor with the same details is already registered in this association.");
    }
    if (outcome.kind === "exhausted") {
      throw new HttpsError("resource-exhausted", "No more vendor IDs are available for this year.");
    }
    return toVendorDto(outcome.vendor);
  },
  // Worst case about 30 s (20 s contention budget + one SDK backoff <= 5.06 s + one attempt; see
  // `issueVendors`), so a contended create fails busy well before the timeout.
  { secrets: [QR_SIGNING_PRIVATE_KEY], limits: { timeoutSeconds: 60 } },
);
