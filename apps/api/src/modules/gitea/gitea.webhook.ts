import { createHmac, timingSafeEqual } from "node:crypto";
import { GITEA_PROVIDER } from "@repo/core";
import type { WebhookProvider } from "@repo/platform/engine/modules/webhooks/webhook.types";
import { dispatchRepositoryPush, pushRepository, verifyRepositoryPush } from "../git/instance-push";

interface Push {
  repository?: { full_name?: string; html_url?: string; default_branch?: string };
  ref?: string;
  before?: string;
  after?: string;
  commits?: Array<{ id: string; message: string }>;
}
function repository(push: Push | null) {
  return pushRepository(GITEA_PROVIDER, push?.repository?.full_name, push?.repository?.html_url);
}

export const giteaWebhookProvider: WebhookProvider = {
  name: GITEA_PROVIDER.id,
  async verify(raw, headers) {
    const signature = headers["x-gitea-signature"];
    if (!/^[a-f0-9]{64}$/.test(signature ?? "")) return { valid: false };
    let push: Push;
    try {
      push = JSON.parse(raw.toString());
    } catch {
      // diagnostics-ignore: malformed webhook body.
      return { valid: false };
    }
    const ref = repository(push);
    return ref
      ? verifyRepositoryPush(ref, (secret) =>
          timingSafeEqual(
            Buffer.from(signature, "hex"),
            createHmac("sha256", secret).update(raw).digest(),
          ),
        )
      : { valid: false };
  },
  async handle(payload, headers, verified) {
    const push = payload as Push;
    const ref = repository(push);
    if (!verified?.valid || !verified.organizationIds?.length || !ref)
      return { success: false, error: "Unverified Gitea delivery" };
    if (headers["x-gitea-event"] !== "push")
      return { success: true, message: "Ignored non-push event" };
    // Gitea signs the body only. A retry with a different delivery header is still the same push.
    return dispatchRepositoryPush(ref, verified.organizationIds, headers["x-gitea-signature"], {
      ...push,
      defaultBranch: push.repository?.default_branch,
    });
  },
};
