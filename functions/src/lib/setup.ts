/** Side-effect module imported first by index.ts: Admin SDK init and global function options. */
import { initializeApp } from "firebase-admin/app";
import { setGlobalOptions } from "firebase-functions/v2";
import { MAX_INSTANCES, REGION } from "./config.js";

initializeApp();

// Region for every function; cap concurrent instances per function to control cost.
setGlobalOptions({ region: REGION, maxInstances: MAX_INSTANCES });
