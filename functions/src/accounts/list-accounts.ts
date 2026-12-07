import { canManage } from "../lib/account-scope.js";
import { requireAccountManager } from "../lib/auth.js";
import { callable } from "../lib/callable.js";
import { COLLECTIONS, MAX_LIST_ACCOUNTS } from "../lib/config.js";
import { db, loadOfficer } from "../lib/firebase.js";
import { toAccountDto, type AccountDoc, type AccountDto } from "../lib/types.js";
import { currentDevicesByUid } from "./store.js";

/**
 * The `officers` docs the caller may manage (max 1000 read), sorted by name, with their derived
 * status and enrolled phone. A Super Admin gets every doc (including its own and legacy docs
 * without roles); a scoped Admin only the docs inside its modules (filtered here, on the server).
 */
export const listAccounts = callable<void, { accounts: AccountDto[] }>("listAccounts", async (request) => {
  const { scope } = await requireAccountManager(request.auth, loadOfficer);
  const [snap, devices] = await Promise.all([
    db().collection(COLLECTIONS.officers).limit(MAX_LIST_ACCOUNTS).get(),
    currentDevicesByUid(),
  ]);
  const now = new Date();
  const accounts = snap.docs
    .filter((d) => canManage(scope, (d.data() as AccountDoc).roles))
    .map((d) => toAccountDto(d.id, d.data() as AccountDoc, devices.get(d.id) ?? null, now));
  accounts.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.email.localeCompare(b.email));
  return { accounts };
});
