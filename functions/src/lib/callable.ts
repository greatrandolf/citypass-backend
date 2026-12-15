/** `onCall` wrapper: region, App Check off, secrets, optional limits, and unexpected errors mapped to `internal`. */
import { HttpsError, onCall, type CallableOptions, type CallableRequest } from "firebase-functions/v2/https";
import type { SecretParam } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import { REGION } from "./config.js";

/** Per-function limits; an omitted one keeps the global default (`setup.ts`). */
export type CallableLimits = Pick<CallableOptions, "maxInstances" | "concurrency" | "memory" | "timeoutSeconds">;

export function callable<Req, Res>(
  name: string,
  handler: (request: CallableRequest<Req>) => Promise<Res>,
  options: { secrets?: SecretParam[]; limits?: CallableLimits } = {},
) {
  return onCall<Req, Promise<Res>>(
    // Omit `secrets` entirely when unused: firebase-functions rejects `secrets: undefined`.
    {
      region: REGION,
      enforceAppCheck: false,
      ...options.limits,
      ...(options.secrets ? { secrets: options.secrets } : {}),
    },
    async (request) => {
      try {
        return await handler(request);
      } catch (error) {
        if (error instanceof HttpsError) throw error;
        logger.error(`${name} failed`, { error: error instanceof Error ? error.stack : String(error) });
        throw new HttpsError("internal", "Something went wrong. Please try again.");
      }
    },
  );
}
