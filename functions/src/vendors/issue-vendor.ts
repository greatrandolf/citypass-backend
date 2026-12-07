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
    const fields = readVendorFields(request.data);
    const errors: FieldErrors = validateVendorFields(fields, manilaDate(now));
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
      throw new HttpsError("already-exists", "A vendor with this name is already registered in this association.");
    }
    if (outcome.kind === "exhausted") {
      throw new HttpsError("resource-exhausted", "No more vendor IDs are available for this year.");
    }
    return toVendorDto(outcome.vendor);
  },
  { secrets: [QR_SIGNING_PRIVATE_KEY] },
);
