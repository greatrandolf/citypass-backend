import { requireOfficer } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { manilaDate } from "../lib/dates.js";
import { db, loadOfficer } from "../lib/firebase.js";
import type { NextVendorIdDto } from "../lib/types.js";
import { peekId } from "../lib/vendor-id.js";
import { readLastSequence } from "./store.js";

/** Informational only: the real ID is assigned inside `issueVendor`'s transaction. */
export const peekNextVendorId = callable<void, NextVendorIdDto>("peekNextVendorId", async (request) => {
  await requireOfficer(request.auth, loadOfficer);
  const year = manilaDate(new Date()).year;
  const last = await readLastSequence(db(), null, year);
  return { id: peekId(year, last) };
});
