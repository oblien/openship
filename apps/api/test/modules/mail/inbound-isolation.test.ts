import "./_setup-env";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { env } from "@repo/platform/engine/config/env";
import * as platformConfig from "@repo/platform/engine/lib/platform-config";
import { SYSTEM_JOB_BY_KEY } from "@repo/platform/engine/modules/jobs/job.registry";
import * as rules from "../../../src/modules/mail/inbound/inbound.controller";

describe("inbound notification administration stays separate from Webmail", () => {
  it("rejects every admin handler in Cloud before looking up a server or parsing a rule", async () => {
    const previous = env.CLOUD_MODE;
    env.CLOUD_MODE = true;
    try {
      for (const handler of [
        rules.listRulesHandler,
        rules.createRuleHandler,
        rules.updateRuleHandler,
        rules.deleteRuleHandler,
        rules.testRulesHandler,
      ]) {
        const app = new Hono().post("/admin/:serverId", handler);
        const response = await app.request("/admin/worker", { method: "POST" });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "Not available in cloud mode" });
      }
    } finally {
      env.CLOUD_MODE = previous;
    }
  });

  it("keeps domain-wide capture jobs on desktop and self-hosted instances", () => {
    const platform = vi.spyOn(platformConfig, "platform");
    const watch = SYSTEM_JOB_BY_KEY.get("mail:inbound-watch")!;
    try {
      for (const target of ["desktop", "selfhosted", "cloud"] as const) {
        platform.mockReturnValue({ target } as never);
        expect(watch.available?.()).toBe(target !== "cloud");
      }
    } finally {
      platform.mockRestore();
    }
  });
});
