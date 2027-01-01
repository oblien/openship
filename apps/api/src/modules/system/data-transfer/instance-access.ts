import { env } from "@repo/platform/engine/config/env";
import { CloudInstanceNotTransferableError } from "./errors";

/** Check every entry point, including previews and prepared operations called without HTTP. */
export function assertInstanceTransferAllowed(): void {
  if (env.CLOUD_MODE) throw new CloudInstanceNotTransferableError();
}
