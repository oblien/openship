import { createHash } from "node:crypto";

// Kept solely to verify ownership when disconnecting an existing linked SMTP installation.
export function smtpInstallationId(
  org: string,
  serviceId: string,
  cloud: { apiUrl: string; organizationId: string },
) {
  return createHash("sha256")
    .update(JSON.stringify([org, serviceId, cloud.apiUrl, cloud.organizationId]))
    .digest("hex");
}
