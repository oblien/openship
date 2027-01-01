import "./_setup-env";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { env } from "@repo/platform/engine/config/env";
import * as mail from "../../../src/modules/mail/mail.controller";
import * as webmail from "../../../src/modules/mail/webmail/webmail.controller";
import { onboardingTestConnection } from "../../../src/modules/system/server-check.controller";

const originalCloudMode = env.CLOUD_MODE;
afterEach(() => { env.CLOUD_MODE = originalCloudMode; });

describe("local controllers called without router middleware", () => {
  it("refuses Cloud requests before reading a body or looking up a host", async () => {
    env.CLOUD_MODE = true;
    for (const handler of [
      mail.getSteps, mail.getStatus, mail.scanMailInstall, mail.adoptMailServer,
      mail.startSetup, mail.cancelSetup, mail.acknowledgeDns, mail.acknowledgePtr,
      mail.resetSetup, mail.forgetMailServer, mail.getMailBackupPolicy, mail.saveMailBackupPolicy,
      mail.listMailBackupRuns, mail.setPostmasterPassword, mail.getHealth, webmail.getTargetsHandler,
      webmail.startDeployAsProjectHandler, webmail.startExternalDeployAsProjectHandler,
      onboardingTestConnection,
    ]) {
      const response = await new Hono().post("/", handler).request("/", { method: "POST" });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Not available" });
    }
  });

  it("keeps the Cloud server list empty while self-hosted setup remains available", async () => {
    env.CLOUD_MODE = true;
    const app = new Hono().get("/servers", mail.listMailServers).get("/steps", mail.getSteps);
    const servers = await app.request("/servers");
    expect(servers.status).toBe(200);
    expect(await servers.json()).toEqual({ servers: [] });
    env.CLOUD_MODE = false;
    const steps = await app.request("/steps");
    expect(steps.status).toBe(200);
    expect(await steps.json()).toMatchObject({ steps: expect.any(Array), total: expect.any(Number) });
  });
});
