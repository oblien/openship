import { createHmac, timingSafeEqual } from "node:crypto";
import { GITLAB_PROVIDER } from "@repo/core";
import type { WebhookProvider } from "@repo/platform/engine/modules/webhooks/webhook.types";
import { pushRepository, verifyRepositoryPush, dispatchRepositoryPush } from "../git/instance-push";

interface Push {
  object_kind?: string;
  project?: { path_with_namespace?: string; web_url?: string; default_branch?: string };
  ref?: string;
  before?: string;
  after?: string;
  commits?: Array<{ id: string; message: string }>;
}

function repository(payload: Push | null) {
  return pushRepository(
    GITLAB_PROVIDER,
    payload?.project?.path_with_namespace,
    payload?.project?.web_url,
  );
}

export const gitlabWebhookProvider: WebhookProvider = {
  name: GITLAB_PROVIDER.id,
  async verify(raw, headers) {
    const id = headers["webhook-id"],
      stamp = headers["webhook-timestamp"],
      signature = headers["webhook-signature"];
    if (
      !id ||
      id.length > 200 ||
      !/^\d{1,12}$/.test(stamp ?? "") ||
      !signature ||
      Math.abs(Date.now() / 1000 - Number(stamp)) > 300
    )
      return { valid: false };
    let push: Push;
    try {
      push = JSON.parse(raw.toString());
    } catch {
      /* diagnostics-ignore: reject malformed delivery. */ return { valid: false };
    }
    const ref = repository(push);
    if (!ref) return { valid: false };
    const signatures = signature.split(" ").map((value) => Buffer.from(value));
    return verifyRepositoryPush(ref, (secret) => {
      const mac = createHmac("sha256", Buffer.from(secret, "base64"))
        .update(id + "." + stamp + ".")
        .update(raw)
        .digest("base64");
      const expected = Buffer.from("v1," + mac);
      return signatures.some(
        (actual) => expected.length === actual.length && timingSafeEqual(expected, actual),
      );
    });
  },
  async handle(payload, headers, verified) {
    const push = payload as Push;
    const ref = repository(push);
    if (!verified?.valid || !verified.organizationIds?.length || !ref)
      return { success: false, error: "Unverified GitLab delivery" };
    if (push.object_kind !== "push") return { success: true, message: "Ignored non-push event" };
    return dispatchRepositoryPush(ref, verified.organizationIds, headers["webhook-id"], {
      ...push,
      defaultBranch: push.project?.default_branch,
    });
  },
};
