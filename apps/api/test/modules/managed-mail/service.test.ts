import "../mail/_setup-env";
import { Hono } from "hono";
import { createHmac } from "node:crypto";
import { ensureMarketingWebhook as ensureHook, setNewsletterAccess } from "@repo/platform/engine/modules/managed-mail/marketing-subscription";
import { replayDomain } from "@repo/platform/engine/modules/managed-mail/sending-access";
import { reconcileSending } from "@repo/platform/engine/modules/managed-mail/sending";
import { withKeyedMutex } from "@repo/core";
import { AsyncLocalStorage } from "node:async_hooks";
import { cloudRuntimeTarget } from "@repo/platform/engine/config/env";
import { encrypt } from "@repo/platform/engine/lib/encryption";
import { cacheStore } from "@repo/platform/engine/lib/cache-store/index";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db, repos, schema } from "@repo/db";
import { initPlatform, resetPlatform, Oblien, OblienError } from "@repo/adapters";
import { hashPatToken, PAT_PREFIX } from "@repo/platform/engine/lib/pat";
import { eq } from "drizzle-orm";
import { presentCloudPlans, subscriptionOffer, subscriptionMetadata } from "@repo/platform/engine/modules/billing/billing-catalog";
import { seedOwner } from "../jobs/_harness";
import { reconcileSendingReceipts } from "@repo/platform/engine/modules/managed-mail/sending-quota";
import { managedMailRoutes } from "../../../src/modules/managed-mail/managed-mail.routes";
import { mailAccountRoutes } from "../../../src/modules/mail/accounts.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import {
  paidEmailPlan,
  mailServiceOffer,
  sendingNamespace,
} from "@repo/platform/engine/modules/managed-mail/billing";

vi.hoisted(() => { vi.stubEnv("OPENSHIP_CACHE_STORE", "memory"); });
const h = vi.hoisted(() => ({
  cloud: true,
  runtime: undefined as AsyncLocalStorage<boolean> | undefined,
  billingEnabled: true,
  hostedEnrollmentEnabled: true,
  dedicatedPilotOrgs: "",
  sharedPilotOrgs: "",
  forward: vi.fn(),
  grants: "{}",
  engines: "[]",
  fleet: undefined as string | undefined,
  namespaces: { get: vi.fn(), update: vi.fn() },
  vmCreate: vi.fn(),
  vmRead: vi.fn(),
  resize: vi.fn(),
  vmHandle: vi.fn(),
  dnsWrite: vi.fn(),
  dnsPlan: vi.fn(),
  dnsApply: vi.fn(),
  prepare: vi.fn(),
  proof: vi.fn(),
  ipv6: vi.fn(),
  discoveryTxt: vi.fn(),
  discoveryMx: vi.fn(),
  webhooks: { list: vi.fn(), create: vi.fn(), update: vi.fn() },
  mail: {
    queue: { get: vi.fn() },
    usage: { get: vi.fn() },
    tenants: { get: vi.fn(), ensure: vi.fn(), getPolicy: vi.fn(), updatePolicy: vi.fn(), resume: vi.fn(), pause: vi.fn() },
    senders: { listUsage: vi.fn(), setCap: vi.fn(), clearCap: vi.fn() },
    domains: { getDeliverability: vi.fn(), enableReturnPath: vi.fn(), listUsage: vi.fn(), setCap: vi.fn(), clearCap: vi.fn(), add: vi.fn(), list: vi.fn(), verify: vi.fn(), remove: vi.fn(), get: vi.fn() },
    keys: { list: vi.fn(), create: vi.fn(), revoke: vi.fn() },
    messages: { send: vi.fn(), get: vi.fn(), list: vi.fn() },
  },
  provider: {
    assertMonthlyCapacitySupport: vi.fn(),
    previewPlanChange: vi.fn(),
    changePlan: vi.fn(),
    getPlanChange: vi.fn(),
    cancelPlanChange: vi.fn(),
    getCatalog: vi.fn(),
    createCheckout: vi.fn(),
    getCheckout: vi.fn(),
    cancelCheckout: vi.fn(),
    getSubscription: vi.fn(),
    getEntitlement: vi.fn(),
  },
}));
vi.mock("@repo/platform/engine/config/env", async (original) => {
  const actual = await original<typeof import("@repo/platform/engine/config/env")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      OBLIEN_WEBHOOK_SECRET: "test-billing-webhook-secret",
      OBLIEN_WEBHOOK_URL: "https://api.example.test/api/billing/oblien-webhook",
      get CLOUD_MODE() {
        return h.runtime?.getStore() ?? h.cloud;
      },
      get OPENSHIP_MAIL_HOSTED_ENROLLMENT_ENABLED() {
        return h.hostedEnrollmentEnabled;
      },
      get OPENSHIP_MAIL_SHARED_PILOT_ORGS() { return h.sharedPilotOrgs; },
      get OPENSHIP_MAIL_DEDICATED_PILOT_ORGS() { return h.dedicatedPilotOrgs; },
      get BILLING_ENABLED() {
        return h.billingEnabled;
      },
      get OPENSHIP_MAIL_PLAN_GRANTS() {
        return h.grants;
      },
      get OPENSHIP_MAIL_DEDICATED_FLEET() {
        return h.fleet;
      },
      get OPENSHIP_MAIL_ENGINES() {
        return h.engines;
      },
    },
  };
});
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({
  getOblienBillingApi: () => h.provider,
  getOblienClient: () => ({
    mail: h.mail,
    webhooks: h.webhooks,
    namespaces: h.namespaces,
    vms: { create: h.vmCreate, get: h.vmRead },
    vm: h.vmHandle,
  }),
}));
vi.mock("@repo/platform/engine/lib/cloud-docker-workspace", async (original) => ({
  ...(await original<object>()),
  resizeDockerWorkspace: h.resize,
}));
vi.mock("@repo/platform/engine/lib/oblien-namespace", () => ({ ensureCloudNamespace: h.prepare }));

vi.mock("@repo/platform/engine/lib/cloud/server-link", async (original) => {
  const actual = await original<typeof import("@repo/platform/engine/lib/cloud/server-link")>();
  return { ...actual,
    linkedCloudIdentity: (org: string) => h.runtime ? actual.linkedCloudIdentity(org) : Promise.resolve({ organizationId: org }),
    remoteCloudRequest: (...args: Parameters<typeof actual.remoteCloudRequest>) => h.runtime ? actual.remoteCloudRequest(...args) : h.forward(...args),
  };
});

vi.mock("@repo/platform/engine/modules/dns/registry", async (original) => ({
  ...(await original<object>()),
  resolveDnsProvider: () => ({ upsertRecord: h.dnsWrite }),
}));
vi.mock("@repo/platform/engine/modules/dns/dns-credential.service", async original => ({
  ...(await original<object>()),
  planRecords: h.dnsPlan,
  applyReviewedRecords: h.dnsApply,
}));
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  resolveTxt: h.proof,
  resolve6: h.ipv6,
  Resolver: class extends (await original<typeof import("node:dns/promises")>()).Resolver {
    resolveTxt = h.discoveryTxt;
    resolveMx = h.discoveryMx;
    resolve6 = h.ipv6;
  },
}));

const app = new Hono<{ Variables: { clientIp: string } }>()
  .use("/api/mail/*", async (c, next) => {
    c.set("clientIp", "127.0.0.1");
    await next();
  })
  .onError(handleApiError)
  .route("/api/mail", managedMailRoutes)
  .route("/api/mail", mailAccountRoutes);
type Owner = Awaited<ReturnType<typeof seedOwner>>;
function call(owner: Owner, path: string, body?: object, method = body ? "POST" : "GET") {
  return app.request("/api/mail" + path, {
    headers: {
      ...owner.auth,
      "content-type": "application/json",
      "X-Organization-Id": owner.orgId,
    },
    method,
    body: body ? JSON.stringify(body) : undefined,
  });
}
beforeEach(() => {
  h.cloud = true;
  h.runtime = undefined;
  h.webhooks.create.mockImplementation(async ({ url, namespace, events }) => ({
    success: true, webhook: { url, namespace, active: 1, events: JSON.stringify(events) },
  }));
  h.webhooks.update.mockImplementation(async (_id, config) => ({ success: true, webhook: config }));
  h.mail.keys.list.mockResolvedValue({ success: true, data: [], nextCursor: null });
  h.mail.usage.get.mockResolvedValue({ usedPeriod: 0, reservedPeriod: 0, used24h: 0, reserved24h: 0 });
  h.billingEnabled = true;
  h.hostedEnrollmentEnabled = true;
  h.dedicatedPilotOrgs = "";
  h.sharedPilotOrgs = "";
  h.engines = "[]";
  h.fleet = undefined;
  h.grants = "{}";
  h.provider.getCatalog.mockResolvedValue({ reseller: { serviceOffers: true } });
  h.provider.getSubscription.mockResolvedValue({ subscription: null });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const bounceHost = "bounce.sender.test";
const senderGuidance = {
  id: "sender", domain: "sender.test",
  dmarc: { name: "_dmarc.sender.test", status: "published", suggestedValue: null },
  returnPath: { host: bounceHost, required: false, status: "pending_dns", records: [
    { type: "MX", name: bounceHost, value: "15 feedback.provider.test.", status: "pending" },
    { type: "TXT", name: bounceHost, value: "v=spf1 include:provider.test ~all", status: "verified" },
  ] },
};

it.each([true, false])("keeps optional return-path DNS separate from receiving mail and activation, cloud=%s", async cloud => {
  h.cloud = cloud;
  const owner = await seedOwner({ instanceAdmin: true });
  const org = owner.orgId;
  const namespace = sendingNamespace(org);
  await repos.managedMail.ensureAccount(org, namespace);
  await repos.managedMail.updateAccount(org, { sendingEnabled: true, namespaceReady: true });
  const path = "/sending/domains/sender";
  const { domain, id, dmarc, returnPath } = senderGuidance;
  const identity = { id, domain, state: "ready", ownership: "verified", records: [] };
  h.mail.domains.get.mockResolvedValue(identity);
  h.mail.domains.getDeliverability.mockResolvedValue({ dmarc, returnPath });
  h.forward.mockResolvedValue(senderGuidance);
  if (cloud) {
    await call(owner, path);
    expect(h.mail.domains.getDeliverability).not.toHaveBeenCalled();
    h.mail.domains.get.mockResolvedValueOnce({ ...identity, state: "pending_dns" });
    expect((await call(owner, path + "/deliverability")).status).toBe(409);
    expect(h.mail.domains.getDeliverability).not.toHaveBeenCalled();
  }
  const read = await call(owner, path + "/deliverability");
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual(senderGuidance);
  expect(read.headers.get("cache-control")).toBe("no-store");
  if (cloud) expect(h.mail.domains.getDeliverability).toHaveBeenCalledExactlyOnceWith(namespace, id);
  else expect(h.forward).toHaveBeenCalledWith(org, "/api/mail" + path + "/deliverability", { method: "GET" }, { organizationId: org });
  const dns = path + "/return-path/dns";
  const plan = () => call(owner, dns + "/plan?credentialId=cred_1", undefined, "POST");
  const apply = () => call(owner, dns + "/apply", { planId: "review_1" });
  h.dnsPlan.mockResolvedValue({ status: "matched", records: [] });
  h.dnsApply.mockResolvedValue({ provisioned: true, records: [] });
  expect((await plan()).status).toBe(200);
  const scope = { domainId: JSON.stringify(["mail", "return-path", id, domain]), userId: owner.userId };
  const expected = [
    { type: "MX", name: bounceHost, content: "feedback.provider.test", priority: 15, createOnly: true },
    { type: "TXT", name: bounceHost, content: "v=spf1 include:provider.test ~all", createOnly: true },
  ];
  expect(h.dnsPlan).toHaveBeenCalledExactlyOnceWith(org, domain, expected, expect.objectContaining(scope), "cred_1");
  expect(h.dnsApply).not.toHaveBeenCalled();
  expect((await apply()).status).toBe(200);
  expect(h.dnsApply).toHaveBeenCalledExactlyOnceWith(org, domain, expected, expect.objectContaining(scope), "review_1");
  for (const change of [
    { status: "conflict" }, { required: true }, { status: "active" }, { host: domain },
    { records: [{ type: "MX", name: domain, value: "10 attacker.test" }, returnPath.records[1]] },
    { records: [{ type: "TXT", name: "unrelated.test", value: "verify=outside" }, returnPath.records[0]] },
  ]) {
    const bad = { ...senderGuidance, returnPath: { ...returnPath, ...change } };
    if (cloud) h.mail.domains.getDeliverability.mockResolvedValueOnce(bad);
    else h.forward.mockResolvedValueOnce(bad);
    expect((await apply()).ok).toBe(false);
  }
  expect(h.dnsApply).toHaveBeenCalledTimes(1);
  expect(h.mail.domains.enableReturnPath).not.toHaveBeenCalled();
  const active = { ...returnPath, status: "verifying" };
  h.mail.domains.enableReturnPath.mockResolvedValue(active);
  h.forward.mockResolvedValue(active);
  const activate = () => call(owner, path + "/return-path", {});
  if (cloud) {
    h.mail.domains.get.mockResolvedValueOnce({ ...identity, state: "disabled" });
    expect((await activate()).status).toBe(409);
    h.mail.domains.get.mockResolvedValueOnce({ ...identity, records: returnPath.records });
    expect((await activate()).status).toBe(409);
    expect(h.mail.domains.enableReturnPath).not.toHaveBeenCalled();
    h.grants = JSON.stringify({ [org]: { plan: "solo", until: new Date(Date.now() + 3600000).toISOString() } });
  }
  const enabled = await activate();
  expect(enabled.status, await enabled.clone().text()).toBe(200);
  expect(await enabled.json()).toEqual(active);
  if (cloud) expect(h.mail.domains.enableReturnPath).toHaveBeenCalledExactlyOnceWith(namespace, id);
  else {
    expect(h.forward).toHaveBeenLastCalledWith(org, "/api/mail" + path + "/return-path", { method: "POST" }, { organizationId: org });
    expect(h.mail.domains.enableReturnPath).not.toHaveBeenCalled();
  }
});

it.each([true, false])("uses the workspace DNS provider for authoritative sender records, cloud=%s", async cloud => {
  h.cloud = cloud;
  const owner = await seedOwner({ instanceAdmin: true });
  const path = "/sending/domains/sender/dns";
  const domain = "sender.test";
  const sender = { id: "sender", domain, state: "pending_dns", records: [
    { type: "TXT", name: domain, value: "verify=sending" },
    { type: "CNAME", name: "key._domainkey." + domain, value: "dkim.provider.test" },
    { type: "MX", name: "openship-bounce." + domain, value: "15 feedback.provider.test." },
    { type: "TXT", name: "openship-bounce." + domain, value: "v=spf1 include:provider.test ~all" },
  ] };
  const source = cloud ? h.mail.domains.get : h.forward;
  source.mockResolvedValue(sender);
  h.dnsPlan.mockResolvedValue({ status: "matched", records: [] });
  h.dnsApply.mockResolvedValue({ provisioned: true, records: [] });
  const records = [
    { type: "TXT", name: domain, content: "verify=sending", append: true },
    { type: "CNAME", name: "key._domainkey." + domain, content: "dkim.provider.test", proxied: false },
    { type: "MX", name: "openship-bounce." + domain, content: "feedback.provider.test", priority: 15, createOnly: true },
    { type: "TXT", name: "openship-bounce." + domain, content: "v=spf1 include:provider.test ~all", createOnly: true },
  ];
  expect((await call(owner, path + "/plan?credentialId=cred_1", undefined, "POST")).status).toBe(200);
  if (cloud) expect(source).toHaveBeenCalledWith(sendingNamespace(owner.orgId), "sender");
  else expect(source).toHaveBeenCalledWith(owner.orgId, "/api/mail/sending/domains/sender", undefined, { organizationId: owner.orgId });
  expect(h.dnsPlan).toHaveBeenCalledExactlyOnceWith(owner.orgId, domain, records, expect.objectContaining({ userId: owner.userId }), "cred_1");
  expect(h.dnsApply).not.toHaveBeenCalled();
  expect((await call(owner, path + "/apply", {})).status).toBe(400);
  expect(h.dnsApply).not.toHaveBeenCalled();
  expect((await call(owner, path + "/apply", { planId: "review_1" })).status).toBe(200);
  expect(h.dnsApply.mock.calls[0][3]).toEqual(h.dnsPlan.mock.calls[0][3]);
  expect(h.dnsApply).toHaveBeenCalledExactlyOnceWith(owner.orgId, domain, records, expect.objectContaining({ userId: owner.userId }), "review_1");

  for (const [record, status] of [
    [{ type: "MX", name: domain, value: "10 other.test" }, 409],
    [{ type: "TXT", name: "other.test", value: "outside" }, 502],
  ] as const) {
    source.mockResolvedValue({ ...sender, records: [record] });
    expect((await call(owner, path + "/apply", { planId: "review_1" })).status).toBe(status);
  }
  expect(h.dnsApply).toHaveBeenCalledTimes(1);
});

it("applies a saved mailbox domain through the linked console's DNS provider after Cloud authorizes the records", async () => {
  h.cloud = false;
  const owner = await seedOwner({ instanceAdmin: true });
  await repos.settings.setCloudSession(owner.userId, "linked-session-fixture");
  const dns = "/admin/managed-mail-linked/domains/example.test/dns";
  const record = { type: "MX", name: "example.test", value: "mx.example.test", priority: 10 };
  const inputs = [{ type: "MX", name: record.name, content: record.value, priority: 10 }];
  h.forward.mockResolvedValue({ records: { mx: record } });
  h.dnsApply.mockResolvedValue({ provisioned: true, records: [] });
  h.dnsPlan.mockResolvedValue({ status: "matched", records: [] });
  expect((await call(owner, dns + "/plan")).status).toBe(200);
  expect(h.forward.mock.calls[0]?.[1]).toBe("/api/mail" + dns);
  expect(h.dnsPlan).toHaveBeenCalledExactlyOnceWith(owner.orgId, record.name, inputs, expect.objectContaining({ userId: owner.userId }), undefined);
  expect(h.dnsApply).not.toHaveBeenCalled();
  h.forward.mockRejectedValueOnce(new Error("Cloud denied the record source"));
  expect((await call(owner, dns + "/apply", { planId: "review_1" })).ok).toBe(false);
  expect(h.forward.mock.calls[1]?.[1]).toBe("/api/mail" + dns + "/records");
  expect(h.dnsApply).not.toHaveBeenCalled();
  expect((await call(owner, dns + "/apply", { planId: "review_1" })).status).toBe(200);
  expect(h.dnsApply).toHaveBeenCalledExactlyOnceWith(owner.orgId, record.name, inputs, expect.objectContaining({ userId: owner.userId }), "review_1");
  expect(h.forward.mock.calls.at(-1)?.slice(1, 3)).toEqual(["/api/mail" + dns + "/acknowledge", { method: "POST" }]);
});

it("forwards only declared Cloud operations from an unrestricted linked instance", async () => {
  h.cloud = false;
  const owner = await seedOwner({ instanceAdmin: true });
  const scoped = await seedOwner();
  h.forward.mockResolvedValue({ accepted: true });
  const path = "/sending/domains?ignored=private";
  const domain = { domain: "sender.example" };
  const response = await call(owner, path, domain);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ accepted: true });
  expect(h.forward).toHaveBeenCalledExactlyOnceWith(
    owner.orgId,
    "/api/mail/sending/domains",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(domain),
    },
    { organizationId: owner.orgId },
  );
  expect((await call(owner, "/sending/domains/invalid!")).status).toBe(400);
  expect((await call(owner, path, { domain: "!" })).status).toBe(400);
  expect((await call(scoped, path, domain)).status).toBe(409);
  expect(h.forward).toHaveBeenCalledTimes(1);
});

it.each([true, false])("discovers active hosted domains through the public route (shared=%s)", async shared => {
  const owner = await seedOwner();
  const id = "managed-mail-" + crypto.randomUUID();
  const engine = {
    serverId: "worker-" + id, origin: "https://worker.example.test", token: "private-worker-token",
    ...(shared && { publicHostname: "mx." + id + ".test" }),
    hostname: "mail." + id + ".test", webmailUrl: "https://webmail." + id + ".test",
    placement: shared ? "standard" as const : "dedicated" as const, prepare: false, shared,
  };
  const { engineIdentity } = await import("@repo/platform/engine/modules/managed-mail/service");
  await repos.managedMail.claim({ id, organizationId: owner.orgId, hostname: engine.hostname,
    engine: engineIdentity(engine), shared, placement: engine.placement });
  h.engines = JSON.stringify([engine]);
  const lookup = (domain = "inbox.example.test") => app.request("/api/mail/discovery?domain=" + encodeURIComponent(domain));
  h.discoveryTxt.mockResolvedValue([["openship-mail=", id]]);
  const customUrl = "https://inbox.example.test";
  let verifiedUrl: string | null = customUrl;
  const worker = vi.fn(async (url: URL) => url.pathname.endsWith("/webmail/login-route")
    ? Response.json({ url: customUrl, verifiedUrl })
    : Response.json({ domain: { domain: "inbox.example.test", active: true } }));
  vi.stubGlobal("fetch", worker);
  const res = await lookup();
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await res.json()).toEqual({ webmailUrl: shared ? engine.webmailUrl : customUrl });
  expect(worker).toHaveBeenCalledWith(new URL("/api/mail/admin/" + engine.serverId + "/domains/inbox.example.test", engine.origin),
    expect.objectContaining({ method: "GET", redirect: "error" }));
  expect(h.discoveryMx).not.toHaveBeenCalled();

  h.discoveryTxt.mockResolvedValue([]);
  if (shared) {
    h.discoveryMx.mockResolvedValue([{ priority: 10, exchange: engine.publicHostname + "." }]);
    expect(await (await lookup()).json()).toEqual({ webmailUrl: engine.webmailUrl });
  }
  h.discoveryMx.mockResolvedValue([{ priority: 10, exchange: engine.hostname + "." }]);
  expect((await lookup()).status).toBe(200);
  worker.mockResolvedValueOnce(Response.json({ domain: { domain: "inbox.example.test", active: false } }));
  expect((await lookup()).status).toBe(404);
  worker.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect((await lookup()).status).toBe(404);
  h.discoveryMx.mockResolvedValue([{ priority: 0, exchange: "unassigned.test" }]);
  expect((await lookup()).status).toBe(404);
  expect((await lookup("alex@inbox.example.test")).status).toBe(400);
  expect(worker).toHaveBeenCalledTimes(shared ? 5 : 6);
  if (!shared) {
    h.discoveryMx.mockResolvedValue([{ priority: 10, exchange: engine.hostname }]);
    verifiedUrl = null;
    expect((await lookup()).status).toBe(404);
    verifiedUrl = "http://inbox.example.test";
    expect((await lookup()).status).toBe(404);
  }
  h.discoveryTxt.mockRejectedValue(Object.assign(new Error("DNS unavailable"), { code: "ETIMEOUT" }));
  expect((await lookup()).status).toBe(503);
  h.cloud = false;
  expect((await lookup()).status).toBe(404);
});

it("activates one private engine through the Cloud router and isolates its account API", async () => {
  const owner = await seedOwner(),
    other = await seedOwner();
  const grant = { plan: "team", until: new Date(Date.now() + 60_000).toISOString() };
  h.grants = JSON.stringify({ [owner.orgId]: grant, [other.orgId]: grant });
  const engine = {
    serverId: "worker-1",
    origin: "https://worker.example.test",
    token: "worker-test",
    hostname: "mail.slot.example.test",
    placement: "standard",
    webmailUrl: "https://mail.slot.example.test",
  };
  h.engines = JSON.stringify([engine]);
  const requests: string[] = [];
  const domains = [{ domain: "slot.example.test" }];
  const mailboxes: object[] = [];
  let settings: Record<string, string> | null = null;
  let relaySupported = false;
  const { cloudRuntimeTarget } = await import("@repo/core");
  let relayOrigin = "https://other-cloud.example.test";
  let relayKeyId: string | undefined;
  let nativeFailures = 2;
  let loseInstallReply = true;
  const fakeWorker = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe(engine.origin);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer worker-test");
    requests.push(init.method + " " + url.pathname);
    if (url.pathname.endsWith("/status"))
      return Response.json({
        serverId: engine.serverId,
        domain: "slot.example.test",
        finishedAt: Date.now(),
        engine: { running: true, flavor: "container" },
        webmail: { installed: true, projectId: "webmail", url: engine.webmailUrl },
      });
    if (url.pathname.endsWith("/webmail/hosting")) {
      expect(JSON.parse(String(init.body))).toEqual({
        namespace: sendingNamespace(owner.orgId),
        imapHost: engine.hostname,
      });
      return Response.json({ bound: true, apiRelay: true });
    }
    if (url.pathname.endsWith("/domains") && init.method === "POST") {
      const body = JSON.parse(String(init.body));
      expect(body).toEqual({ domain: "customer.test", createPostmaster: false });
      domains.push({ domain: body.domain });
      return Response.json({ domain: { domain: body.domain } });
    }
    if (url.pathname.endsWith("/domains")) return Response.json({ domains });
    if (url.pathname.endsWith("/domains/customer.test"))
      return Response.json({ domain: { ...domains[1], active: true } });
    if (url.pathname.endsWith("/mailboxes")) {
      if (init.method !== "POST") return Response.json({ mailboxes });
      const body = JSON.parse(String(init.body));
      const mailbox = { username: body.localPart + "@" + body.domain, quotaMB: body.quotaMB };
      mailboxes.push(mailbox);
      return Response.json({ mailbox });
    }
    if (url.pathname.endsWith("/webmail/sending/customer.test")) {
      if (init.method === "PUT") {
        const input = JSON.parse(String(init.body));
        expect(input.apiOrigin).toBe(relayOrigin);
        settings = input;
        if (nativeFailures > 0) {
          nativeFailures--;
          return new Response(null, { status: 503 });
        }
        relayKeyId = input.keyId;
        if (loseInstallReply) {
          loseInstallReply = false;
          return new Response(null, { status: 503 });
        }
      }
      return Response.json({
        apiRelay: relaySupported, relayOrigin,
        sending: settings && { namespace: settings.namespace, keyId: settings.keyId,
          apiOrigin: relayOrigin, relayKeyId },
      });
    }
    throw new Error("Unexpected engine operation");
  });
  vi.stubGlobal("fetch", fakeWorker);
  expect((await call(owner, "/managed", { placement: "dedicated" })).status).toBe(402);
  const activate = () => call(owner, "/managed", { placement: "standard" });
  const responses = await Promise.all([activate(), activate()]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  const [first, second] = await Promise.all(responses.map((r) => r.json()));
  expect(first).toEqual(second);
  expect(requests.filter((p) => p.endsWith("/relay"))).toHaveLength(0);
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    plan: "team",
    service: { id: first.id },
  });
  expect(await (await call(owner, "/admin/" + first.id + "/domains")).json()).toEqual({
    domains: [],
  });
  const count = fakeWorker.mock.calls.length;
  expect([403, 404]).toContain((await call(other, "/admin/" + first.id + "/domains")).status);
  expect((await call(other, "/managed", { placement: "standard" })).status).toBe(503);
  expect(fakeWorker).toHaveBeenCalledTimes(count);

  const admin = "/admin/" + first.id;
  expect((await call(owner, admin + "/domains", { domain: "invalid" })).status).toBe(400);
  expect(h.proof).not.toHaveBeenCalled();
  expect((await call(owner, admin + "/domains", { domain: "customer.test", senderId: 42 })).status).toBe(400);
  h.proof.mockResolvedValueOnce([]).mockResolvedValueOnce([["openship-mail=" + first.id]]);
  expect((await call(owner, admin + "/domains", { domain: "customer.test" })).status).toBe(409);
  expect((await call(owner, admin + "/domains", {
    domain: "customer.test", createPostmaster: true, postmasterAlias: "admin@customer.test",
  })).status).toBe(201);
  const created = await call(owner, admin + "/mailboxes", {
    domain: "customer.test",
    localPart: "person",
    password: "test-mailbox-password",
  });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({
    mailbox: { username: "person@customer.test", quotaMB: 5120 },
  });

  const namespace = sendingNamespace(owner.orgId);
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  h.mail.domains.get.mockResolvedValue({ domain: "customer.test", id: "verified", state: "ready" });
  const connect = () => call(owner, "/managed/" + first.id + "/sending/verified", {});
  expect((await connect()).status).toBe(409);
  expect(await repos.personalAccessToken.listMailSendKeys(owner.orgId)).toHaveLength(0);
  relaySupported = true;
  expect((await connect()).status).toBe(409);
  expect(await repos.personalAccessToken.listMailSendKeys(owner.orgId)).toHaveLength(0);
  relayOrigin = new URL(cloudRuntimeTarget.api).origin;
  const status = () => call(owner, "/managed/" + first.id + "/sending/verified");
  expect(await (await status()).json()).toEqual({ configured: false });
  // Webmail completed first. Its installed key stays usable during a Postfix failure.
  for (let i = 0; i < 2; i++) {
    expect((await connect()).status).toBe(502);
    expect(await repos.personalAccessToken.listMailSendKeys(owner.orgId)).toHaveLength(1);
  }
  expect(await (await status()).json()).toEqual({ configured: false });
  // On retry, both transports committed the new credential before the response was lost.
  expect(await (await connect()).json()).toEqual({ configured: true });
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledWith(
    namespace,
    expect.objectContaining({ period: 40000, daily: 2500, domains: 50, revision: 1 }),
  );
  expect(await (await connect()).json()).toEqual({ configured: true });
  expect(await repos.personalAccessToken.listMailSendKeys(owner.orgId)).toEqual([
    expect.objectContaining({ domainId: "verified", prefix: expect.stringMatching(/^opsh_pat_/) }),
  ]);
  expect(await (await status()).json()).toEqual({ configured: true });
  expect(h.mail.keys.create).not.toHaveBeenCalled();
  expect(h.mail.keys.revoke).not.toHaveBeenCalled();
});

it("keeps the mail allowance window during processing and requires settlement to lift a billing hold", async ({ onTestFinished }) => {
  const owner = await seedOwner();
  const org = owner.orgId;
  const namespace = sendingNamespace(org);
  await repos.managedMail.ensureAccount(org, namespace);
  await repos.managedMail.updateAccount(org, { namespaceReady: true, sendingEnabled: true, newsletterSetup: "configured" });
  const periodStart = "2028-02-04T15:00:00.000Z";
  const periodEnd = "2028-03-04T15:00:00.000Z";
  const deadline = "2028-02-06T21:15:00.000Z";
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(periodStart) });
  onTestFinished(() => { vi.useRealTimers(); });
  h.provider.getSubscription.mockResolvedValue({ subscription: {
    status: "active", billingInterval: "monthly", periodStart, periodEnd,
    offer: mailServiceOffer("team", "mailboxes"),
    metadata: {
      openship_organization: org, openship_namespace: namespace, openship_product: "mail",
      openship_mail_plan: "team", openship_mail_product: "mailboxes",
    },
  } });
  const entitlement = {
    namespace, billingMode: "service", periodStart, periodEnd, status: "active", serviceCovered: true, computeCovered: false,
  };
  h.provider.getEntitlement.mockResolvedValue({
    ...entitlement, servicePaidThrough: periodStart,
    renewalGrace: { version: 1, namespace, eligible: true, state: "grace", phase: "processing", startsAt: periodStart, deadline },
  });
  const grace = { phase: "processing", paidThrough: periodStart, deadline };
  expect(await paidEmailPlan(org)).toMatchObject({ plan: "team", until: new Date(deadline), renewalGrace: grace });
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    hasBillingAccount: true, subscriptionPlan: { plan: "team", renewalGrace: grace },
  });
  const admin = await signIn({ bound: false });
  await db.insert(schema.member).values({
    id: crypto.randomUUID(), organizationId: org, userId: admin.userId, role: "admin", createdAt: new Date(),
  });
  const limited = await (await call({ ...admin, orgId: org }, "/managed")).json();
  expect(limited).toMatchObject({ canManageMailBilling: false, subscriptionPlan: { plan: "team" } });
  expect(limited.subscriptionPlan).not.toHaveProperty("renewalGrace");
  const preview = await call(owner, "/managed/plans/account/change/preview", { plan: "business", idempotencyKey: crypto.randomUUID() });
  expect(preview.status).toBe(409);
  expect(h.provider.previewPlanChange).not.toHaveBeenCalled();
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: ["billing"], reason: "Openship Mail subscription expired" });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 3 });
  await reconcileSending(org);
  const allowance = { periodStart: "2028-02-01T00:00:00.000Z", period: 40000, daily: 2500 };
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledWith(namespace, expect.objectContaining({ ...allowance, periodEnd: deadline }));
  expect(h.mail.tenants.resume).not.toHaveBeenCalled();
  vi.setSystemTime(new Date(deadline));
  expect(await paidEmailPlan(org)).toBeNull();
  h.provider.getEntitlement.mockResolvedValue({ ...entitlement, servicePaidThrough: periodEnd });
  await reconcileSending(org);
  expect(h.mail.tenants.updatePolicy).toHaveBeenLastCalledWith(namespace, expect.objectContaining({
    ...allowance, periodEnd: "2028-03-01T00:00:00.000Z",
  }));
  expect(h.mail.tenants.resume).toHaveBeenCalledOnce();
});

it("recovers a lost checkout with its original key and grants only the verified owner and price", async () => {
  const owner = await seedOwner();
  const org = owner.orgId;
  const namespace = sendingNamespace(org);
  h.provider.createCheckout
    .mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValue({ checkoutId: "checkout", url: "https://checkout.example.test/pay" });
  h.provider.getCheckout.mockResolvedValue({ checkout: { status: "open" } });
  const purchase = () => call(owner, "/managed/checkout", { plan: "team" });
  expect((await purchase()).status).toBeGreaterThanOrEqual(500);
  const saved = await repos.managedMail.account(org);
  expect(saved?.checkout).toMatchObject({ plan: "team" });
  expect((await purchase()).status).toBe(200);
  const request = h.provider.createCheckout.mock.calls[0][0];
  expect(
    h.provider.createCheckout.mock.calls.every(
      ([next]) => next.idempotencyKey === saved?.checkout?.key,
    ),
  ).toBe(true);
  expect(request).toMatchObject({ namespace, offer: { billingMode: "service", unitAmount: 900 } });
  for (const value of [request.successUrl, request.cancelUrl]) {
    const back = new URL(value);
    expect(back.pathname).toBe("/emails");
    expect(back.searchParams.get("organizationId")).toBe(org);
    expect(back.searchParams.get("mailProduct")).toBe("mailboxes");
  }
  const periodStart = new Date(Date.now() - 10000).toISOString(),
    periodEnd = new Date(Date.now() + 86400000).toISOString();
  const subscription = { ...request, status: "active", periodStart, periodEnd };
  h.provider.getSubscription.mockResolvedValue({ subscription });
  h.provider.getEntitlement.mockResolvedValue({
    namespace,
    billingMode: "service",
    status: "active",
    periodStart,
    periodEnd,
    computeCovered: false,
    serviceCovered: true,
    servicePaidThrough: periodEnd,
  });
  expect(await paidEmailPlan(org)).toMatchObject({ plan: "team" });
  expect((await purchase()).status).toBe(409);
  h.provider.getSubscription.mockResolvedValue({
    subscription: { ...subscription, offer: { ...request.offer, unitAmount: 1 } },
  });
  await expect(paidEmailPlan(org)).rejects.toThrow("does not match");
  h.provider.getSubscription.mockResolvedValue({
    subscription: {
      ...subscription,
      metadata: { ...request.metadata, openship_organization: "other" },
    },
  });
  await expect(paidEmailPlan(org)).rejects.toThrow("does not match");
  h.provider.getSubscription.mockResolvedValue({
    subscription: { ...subscription, status: "canceled" },
  });
  h.provider.getEntitlement.mockRejectedValue(
    new Error("Expired mail no longer has a service entitlement"),
  );
  expect(await paidEmailPlan(org)).toBeNull();
});

it.each(["senders", "domains"] as const)(
  "reads and changes only this organization's %s caps",
  async (kind) => {
    const owner = await seedOwner(),
      other = await seedOwner();
    const namespace = sendingNamespace(owner.orgId);
    await repos.managedMail.ensureAccount(owner.orgId, namespace);
    await repos.managedMail.updateAccount(owner.orgId, { sendingEnabled: true });
    h.grants = JSON.stringify({ [owner.orgId]: { plan: "solo", until: new Date(Date.now() + 60_000).toISOString() } });
    const collection = h.mail[kind];
    const identity = kind === "senders" ? "alex@example.test" : "example.test";
    const row = { identity, monthlyCap: 100, accepted: 17, pending: 2 };
    const meta = {
      monthStart: "2026-11-01T00:00:00Z",
      resetAt: "2026-12-01T00:00:00Z",
      unattributed: { accepted: 220, pending: 1 },
    };
    collection.listUsage
      .mockResolvedValueOnce({ ...meta, data: [], nextCursor: "page2" })
      .mockResolvedValueOnce({ ...meta, data: [row], nextCursor: null });
    const response = await call(owner, "/sending/usage/" + kind);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ canEdit: true, usage: { ...meta, data: [row] } });
    expect(collection.listUsage).toHaveBeenLastCalledWith(namespace, {
      limit: 100,
      cursor: "page2",
    });
    expect(await (await call(other, "/sending/usage/" + kind)).json()).toMatchObject({
      usage: null,
    });
    const update = (cap: number | null) =>
      call(
        owner,
        "/sending/caps/" + kind,
        { identity: identity.toUpperCase(), monthlyCap: cap },
        "PUT",
      );
    collection.setCap.mockResolvedValue({ success: true });
    collection.clearCap.mockResolvedValue({ success: true });
    expect((await update(-1)).status).toBe(400);
    expect((await update(0)).status).toBe(200);
    expect(collection.setCap).toHaveBeenCalledExactlyOnceWith(namespace, identity, 0);
    expect((await update(null)).status).toBe(200);
    expect(collection.clearCap).toHaveBeenCalledExactlyOnceWith(namespace, identity);
  },
);

it("submits a managed test from a ready domain in its paid namespace and reads its receipt", async () => {
  const owner = await seedOwner();
  const namespace = sendingNamespace(owner.orgId);
  const path = "/sending/domains/sender1/test-email";
  const input = { to: "person@example.test", idempotencyKey: "attempt-1234567890" };
  expect((await call(owner, path, input)).status).toBe(402);
  h.grants = JSON.stringify({ [owner.orgId]: { plan: "team", until: new Date(Date.now() + 60_000).toISOString() } });
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  h.mail.domains.get.mockResolvedValueOnce({ id: "sender1", domain: "team.test", state: "verifying" });
  expect((await call(owner, path, input)).status).toBe(409);
  expect((await call(owner, path, { ...input, to: "one@example.test,two@example.test" })).status).toBe(400);
  expect(h.mail.messages.send).not.toHaveBeenCalled();
  h.mail.domains.get.mockResolvedValue({ id: "sender1", domain: "team.test", state: "ready" });
  const receipt = { id: "msg1", state: "queued", reason: null };
  h.mail.messages.send.mockResolvedValue({ ...receipt, credits: { amount: 1, state: "held" } });
  const result = await call(owner, path, input);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ to: input.to, from: "openship@team.test", receipt });
  expect(h.mail.domains.get).toHaveBeenCalledWith(namespace, "sender1");
  expect(h.mail.messages.send).toHaveBeenCalledExactlyOnceWith(namespace,
    expect.objectContaining({ from: "openship@team.test", to: [input.to] }),
    { idempotencyKey: "openship-test-" + input.idempotencyKey });
  h.mail.messages.get.mockResolvedValue({ ...receipt, state: "delivered" });
  expect(await (await call(owner, "/sending/messages/msg1")).json()).toEqual({ ...receipt, state: "delivered" });
  expect(h.mail.messages.get).toHaveBeenCalledExactlyOnceWith(namespace, "msg1");
  h.mail.domains.get.mockResolvedValue({ id: "sender1", domain: "team.test", state: "verifying" });
  expect(await (await call(owner, path, input)).json()).toMatchObject({ receipt: { id: "msg1", state: "delivered" } });
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
});

it("blocks direct SMTP issuance and still permits retiring a linked installation", async () => {
  const owner = await seedOwner();
  const token = crypto.randomUUID();
  await db.insert(schema.session).values({
    id: crypto.randomUUID(), token, userId: owner.userId, activeOrganizationId: owner.orgId,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const linked = { ...owner, auth: { Authorization: "Bearer " + token } };
  const namespace = sendingNamespace(owner.orgId);
  const installation = "a".repeat(64);
  const name = "OpenShip SMTP · " + installation;
  const path = "/sending/domains/sender/smtp-key";
  h.grants = JSON.stringify({ [owner.orgId]: { plan: "team", until: new Date(Date.now() + 60_000).toISOString() } });
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  h.mail.domains.get.mockResolvedValue({ id: "sender", domain: "example.test", state: "ready" });
  h.mail.keys.list.mockResolvedValue({ success: true, data: [], nextCursor: null });
  h.mail.keys.create.mockResolvedValue({ id: "cred", secret: "fixture" });
  expect((await call(owner, path, { installation })).status).toBe(403);
  const blocked = await call(linked, path, { installation });
  expect(blocked.status).toBe(409);
  expect(blocked.headers.get("cache-control")).toBe("no-store");
  const saved = { id: "cred", domainId: null, name };
  h.mail.keys.list.mockResolvedValue({ data: [saved, { ...saved, id: "unrelated", name: "Hosted SMTP" }], nextCursor: null });
  expect((await call(linked, path, { installation, installedId: "cred" })).status).toBe(409);
  expect(h.mail.keys.create).not.toHaveBeenCalled();
  expect(h.mail.keys.revoke).not.toHaveBeenCalled();
  expect((await call(linked, "/sending/keys/cred", undefined, "DELETE")).status).toBe(200);
  expect(h.mail.keys.revoke).toHaveBeenCalledExactlyOnceWith(namespace, "cred");
  h.cloud = false;
  expect((await call(linked, path, { installation })).status).toBe(404);
});

it("scopes an OpenShip application key to submission, its workspace and one verified domain", async () => {
  const owner = await seedOwner();
  const other = await seedOwner();
  const namespace = sendingNamespace(owner.orgId);
  h.grants = JSON.stringify({ [owner.orgId]: { plan: "team", until: new Date(Date.now() + 60000).toISOString() } });
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  const domain = { id: "sender1", domain: "team.test", state: "ready" };
  h.mail.domains.get.mockResolvedValue(domain);
  const receipt = { id: "msg1", state: "queued", reason: null };
  h.mail.messages.send.mockResolvedValue({ ...receipt, credits: { amount: 1 } });
  const path = "/sending/domains/sender1/key";
  const issued = await (await call(owner, path, {})).json();
  expect(issued.key).toMatch(/^opsh_pat_[A-Za-z0-9_-]{43}$/);
  expect(await repos.patGrant.listByToken(issued.id)).toEqual([
    expect.objectContaining({ resourceType: "mail_sender", resourceId: domain.id, permissions: ["write"] }),
  ]);
  const auth = { Authorization: "Bearer " + issued.key };
  const input = { from: "hello@team.test", fromName: "Zoë from Support", to: ["client@example.test"], subject: "Welcome", text: "Hello", idempotencyKey: "welcome-01" };
  function submit(body: object, headers = auth) {
    return app.request("/api/mail/send", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  }
  expect((await call(owner, "/send", input)).status).toBe(401);
  expect((await call({ ...owner, auth }, "/sending/keys")).status).toBe(401);
  expect((await call({ ...owner, auth }, path, {})).status).toBe(401);
  expect((await call({ ...owner, auth }, "/sending/domains/sender1/deliverability")).status).toBe(401);
  expect((await call({ ...owner, auth }, "/sending/domains/sender1/return-path", {})).status).toBe(401);
  expect(h.mail.domains.getDeliverability).not.toHaveBeenCalled();
  expect(h.mail.domains.enableReturnPath).not.toHaveBeenCalled();
  expect((await call({ ...other, auth }, "/send", input)).status).toBe(403);
  expect((await call(other, "/sending/keys/" + issued.id, undefined, "DELETE")).status).toBe(404);
  expect((await submit({ ...input, from: "hello@sub.team.test" })).status).toBe(403);
  expect((await submit({ ...input, namespace: "external" })).status).toBe(400);
  for (const fromName of ["", "   ", "Support\nTeam", "Support Team\r", "x".repeat(129)]) {
    expect((await submit({ ...input, fromName })).status).toBe(400);
  }
  expect((await submit({ ...input, text: undefined })).status).toBe(400);
  expect((await submit({ ...input, bcc: Array(50).fill(input.to[0]) })).status).toBe(400);
  expect((await submit({ ...input, to: [] })).status).toBe(400);
  expect((await submit({ ...input, subject: "Subject\n" })).status).toBe(400);
  h.cloud = false;
  expect((await submit(input)).status).toBe(401);
  h.cloud = true;
  h.mail.domains.get.mockResolvedValueOnce({ ...domain, state: "verifying" });
  expect((await submit(input)).status).toBe(409);
  h.mail.domains.get.mockResolvedValueOnce({ ...domain, state: "disabled" });
  expect((await submit(input)).status).toBe(409);
  expect(h.mail.messages.send).not.toHaveBeenCalled();
  const result = await submit(input);
  expect(result.status).toBe(202);
  expect(await result.json()).toEqual(receipt);
  const { idempotencyKey, ...message } = input;
  expect(h.mail.messages.send).toHaveBeenCalledExactlyOnceWith(namespace, message, { idempotencyKey: expect.stringMatching(/^openship-api-/) });
  const retryOptions = h.mail.messages.send.mock.calls[0]![2];
  const replacement = await (await call(owner, path, {})).json();
  expect((await submit(input, { Authorization: "Bearer " + replacement.key })).status).toBe(202);
  expect(h.mail.messages.send).toHaveBeenLastCalledWith(namespace, message, retryOptions);
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("limit", 429, "mail_quota_exhausted"));
  expect((await submit({ ...input, idempotencyKey: idempotencyKey + "2" })).status).toBe(429);
  expect((await call(owner, "/sending/keys/" + issued.id, undefined, "DELETE")).status).toBe(200);
  expect((await submit(input)).status).toBe(401);
  await db.update(schema.member).set({ role: "restricted" }).where(eq(schema.member.userId, owner.userId));
  expect((await submit(input, { Authorization: "Bearer " + replacement.key })).status).toBe(403);
  await db.update(schema.member).set({ role: "owner" }).where(eq(schema.member.userId, owner.userId));
  h.mail.domains.remove.mockResolvedValue({ released: true });
  expect((await call(owner, "/sending/domains/sender1", undefined, "DELETE")).status).toBe(200);
  expect((await submit(input, { Authorization: "Bearer " + replacement.key })).status).toBe(401);
});

async function fileSender() {
  const owner = await seedOwner();
  const namespace = sendingNamespace(owner.orgId);
  h.grants = JSON.stringify({ [owner.orgId]: { plan: "solo", until: new Date(Date.now() + 60000).toISOString() } });
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  h.mail.domains.get.mockResolvedValue({ id: "files", domain: "team.test", state: "ready" });
  const { key, id } = await (await call(owner, "/sending/domains/files/key", {})).json();
  const submit = (body: object) => call({ ...owner, auth: { Authorization: "Bearer " + key } }, "/send", body);
  const usage = async () => (await call(owner, "/sending/usage")).json();
  return { owner, namespace, submit, usage, id, key };
}

it("restricts queue counters to the authenticated workspace, without exposing provider fields to sending keys", async () => {
  const { owner, namespace, key } = await fileSender();
  const other = await seedOwner();
  const counters = { pendingRecipients: 7, unknownMessages: 2, complaints: 1, private: "private" };
  h.mail.queue.get.mockResolvedValue({
    total: counters, transactional: counters, marketing: counters,
    marketingLimit: { paused: true, hold: "complaint_rate", private: "private" },
  });
  const path = "/sending/queue";
  expect((await call({ ...owner, auth: { Authorization: "Bearer " + key } }, path)).status).toBe(401);
  expect((await call(other, path + "?serviceId=unknown")).status).toBe(404);
  expect(await (await call(other, path)).json()).toEqual({ queue: null });
  const result = await (await call(owner, path + "?namespace=another")).json();
  expect(result).toMatchObject({ queue: { total: { pendingRecipients: 7, unknownMessages: 2 },
    marketingLimit: { paused: true, hold: "complaint_rate" } } });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(h.mail.queue.get).toHaveBeenCalledExactlyOnceWith(namespace);
});

const ensureMarketingWebhook = (namespace: string) => ensureHook(namespace, repos.managedMail, withKeyedMutex);

it("scopes and repairs a signed marketing subscription without touching unrelated hooks or overriding holds", async () => {
  const { orgId } = await seedOwner();
  const namespace = sendingNamespace(orgId);
  await expect(ensureMarketingWebhook(namespace)).rejects.toThrow(/Unknown sending account/);
  await repos.managedMail.ensureAccount(orgId, namespace);
  const url = "https://api.example.test/api/mail/marketing-webhook/" + namespace;
  const other = { id: 1, url, namespace: "different" };
  h.mail.queue.get.mockResolvedValue({ marketingLimit: { hold: "operator" } });
  await expect(ensureMarketingWebhook(namespace)).rejects.toThrow(/hold/);
  expect(h.webhooks.list).not.toHaveBeenCalled();
  h.mail.queue.get.mockResolvedValue({ marketingLimit: { hold: null } });
  h.webhooks.list.mockResolvedValueOnce({ webhooks: [other] }).mockResolvedValueOnce({
    webhooks: [other, { namespace, url: "https://old.test/paused", id: 2, active: false, description: "OpenShip Mail marketing holds" }],
  });
  await ensureMarketingWebhook(namespace);
  expect(h.webhooks.list).toHaveBeenCalledWith({ namespace });
  const config = h.webhooks.create.mock.calls[0]![0];
  expect(config).toMatchObject({ namespace, url, events: ["mail.marketing.paused"], secret: expect.stringMatching(/^[a-f0-9]{64}$/) });
  await ensureMarketingWebhook(namespace);
  expect(h.webhooks.create).toHaveBeenCalledTimes(1);
  expect(h.webhooks.update).toHaveBeenCalledExactlyOnceWith(2, expect.objectContaining({ namespace, active: true, secret: config.secret }));
  h.webhooks.list.mockResolvedValueOnce({ webhooks: [] });
  h.webhooks.create.mockResolvedValueOnce({ success: true, webhook: { ...other, active: 1 } });
  await expect(ensureMarketingWebhook(namespace)).rejects.toThrow(/confirm/);
});

it("keeps one marketing webhook across simultaneous approvals and refuses ambiguous subscriptions", async () => {
  const { orgId } = await seedOwner();
  const namespace = sendingNamespace(orgId);
  await repos.managedMail.ensureAccount(orgId, namespace);
  h.mail.queue.get.mockResolvedValue({ marketingLimit: { hold: null } });
  const webhooks: object[] = [];
  h.webhooks.list.mockImplementation(async () => ({ webhooks: [...webhooks] }));
  h.webhooks.create.mockImplementation(async config => {
    const webhook = { ...config, id: 1, active: true };
    webhooks.push(webhook);
    return { success: true, webhook };
  });
  await Promise.all([ensureMarketingWebhook(namespace), ensureMarketingWebhook(namespace)]);
  expect(h.webhooks.create).toHaveBeenCalledTimes(1);
  expect(h.webhooks.update).toHaveBeenCalledTimes(1);
  webhooks.push({ ...webhooks[0], id: 2 });
  await expect(ensureMarketingWebhook(namespace)).rejects.toThrow(/conflicting/);
  expect(h.webhooks.create).toHaveBeenCalledTimes(1);
  expect(h.webhooks.update).toHaveBeenCalledTimes(1);
});

it("authenticates pause events before database access and records replays only once without changing the tenant", async () => {
  const owner = await seedOwner();
  const namespace = sendingNamespace(owner.orgId);
  await repos.managedMail.ensureAccount(owner.orgId, namespace);
  h.webhooks.list.mockResolvedValue({ webhooks: [] });
  h.mail.queue.get.mockResolvedValue({ marketingLimit: { hold: null } });
  await ensureMarketingWebhook(namespace);
  const { url, secret } = h.webhooks.create.mock.calls[0]![0];
  const envelope = { event: "mail.marketing.paused", id: crypto.randomUUID(),
    data: { reason: "hard_bounce_rate", namespace, tenantId: "tenant1" } };
  const deliver = (event = envelope, key = secret, id = envelope.id) => {
    const body = JSON.stringify(event);
    return app.request(new URL(url).pathname, {
      method: "POST", body,
      headers: { "content-type": "application/json", "X-Webhook-Signature": createHmac("sha256", key).update(body).digest("hex"), "X-Webhook-Id": id },
    });
  };
  const forged = await deliver(envelope, "test-billing-webhook-secret");
  expect(forged.status, await forged.text()).toBe(401);
  expect((await deliver(envelope, secret, "changed")).status).toBe(400);
  expect((await deliver({ ...envelope, event: "mail.tenant.paused" })).status).toBe(400);
  expect((await deliver({ ...envelope, data: { ...envelope.data, namespace: sendingNamespace("org_other") } })).status).toBe(400);
  expect(h.mail.tenants.get).not.toHaveBeenCalled();
  h.mail.tenants.get.mockResolvedValueOnce({ id: "wrong" }).mockResolvedValue({ id: "tenant1", marketingHold: null });
  expect((await deliver()).status).toBe(400);
  expect((await deliver()).status).toBe(200);
  expect((await deliver()).status).toBe(200);
  expect(h.mail.tenants.get).toHaveBeenCalledTimes(2);
  expect(h.mail.tenants.get).toHaveBeenCalledWith(namespace);
  expect(h.mail.tenants.updatePolicy).not.toHaveBeenCalled();
  const events = await db.select().from(schema.auditEvent).where(eq(schema.auditEvent.organizationId, owner.orgId));
  expect(events.filter(e => e.eventType === envelope.event)).toHaveLength(1);
});

const newsletter = {
  from: "news@team.test", to: ["reader@example.test"], subject: "New releases",
  text: "Unsubscribe at https://team.test/preferences/abc",
  category: "marketing", listId: "news.team.test",
  unsubscribeUrl: "https://team.test/u/abc?sig=YZ%2b3%3D&v=1",
  metadata: { campaign: "releases-7", subscriber: "r_123" },
  idempotencyKey: "releases-7-r123",
};

async function newsletterWorkspace() {
  const sender = await fileSender();
  const { owner: { orgId }, namespace } = sender;
  const tenant = { namespace, state: "active", capabilities: { send: true }, marketingHold: null, holds: [] };
  const domain = { id: "files", domain: "team.test", ownership: "verified", disabled: false };
  const marketing = { paused: true, maxPerSecond: 0, reservedPercent: 20, queueSeconds: 36 };
  const policy = { ...h.mail.tenants.updatePolicy.mock.calls.at(-1)![1], revision: 4, marketing };
  const queue = { marketingLimit: { hold: null, enabled: false, paused: true },
    marketing: { pendingRecipients: 0, unknownMessages: 0 } };
  h.mail.tenants.ensure.mockResolvedValue(tenant);
  h.mail.tenants.getPolicy.mockImplementation(async () => ({ ...policy }));
  h.mail.tenants.updatePolicy.mockClear().mockImplementation(async (ns, input) => {
    if (ns !== namespace || input.revision !== policy.revision) throw new Error("stale revision");
    Object.assign(policy, input, { revision: policy.revision + 1 });
    return { ...policy };
  });
  h.mail.domains.list.mockResolvedValue({ data: [domain], nextCursor: null, success: true });
  h.mail.domains.get.mockResolvedValue({ ...domain, state: "ready" });
  h.mail.domains.verify.mockResolvedValue({ ...domain, state: "ready" });
  h.webhooks.list.mockResolvedValue({ webhooks: [] });
  h.mail.queue.get.mockResolvedValue(queue);
  const setup = async () => (await repos.managedMail.account(orgId))!.newsletterSetup;
  const renew = () => reconcileSending(orgId);
  const operator = (action: "pause" | "enable") => setNewsletterAccess(orgId,
    action === "pause" ? { action } : { action, rate: 2 }, repos.managedMail, withKeyedMutex);
  return { ...sender, tenant, domain, policy, marketing, queue, setup, renew, operator };
}

it("sets up newsletters once on verification and renewal, preserving the workspace's plan and reserve", async () => {
  const { owner, namespace, policy, marketing, setup, renew } = await newsletterWorkspace();
  const before = { ...policy };
  const [verified] = await Promise.all([call(owner, "/sending/domains/files/verify", {}), renew(), renew()]);
  expect(verified.status).toBe(200);
  expect(await setup()).toBe("configured");
  expect(h.webhooks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ namespace, events: ["mail.marketing.paused"] }));
  expect(h.webhooks.create).toHaveBeenCalledBefore(h.mail.tenants.updatePolicy);
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledExactlyOnceWith(namespace, {
    ...before, marketing: { ...marketing, paused: false, maxPerSecond: 1 },
  });
  // A later provider disable, even if reset to the zero-rate default, stays disabled.
  policy.marketing = marketing;
  await renew();
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledTimes(1);
  expect(h.mail.messages.send).not.toHaveBeenCalled();
});

it("keeps an explicit pause through initial setup and renewal until the operator enables the workspace", async () => {
  const { namespace, policy, operator, setup, renew } = await newsletterWorkspace();
  await operator("pause");
  await renew();
  expect(await setup()).toBe("paused");
  expect(h.webhooks.create).not.toHaveBeenCalled();
  expect(h.mail.tenants.updatePolicy).not.toHaveBeenCalled();
  await operator("enable");
  expect(await setup()).toBe("configured");
  expect(policy.marketing).toMatchObject({ paused: false, maxPerSecond: 2 });
  await operator("pause");
  policy.period = 123;
  await renew();
  expect(h.mail.tenants.updatePolicy).toHaveBeenLastCalledWith(namespace,
    expect.objectContaining({ marketing: expect.objectContaining({ paused: true, maxPerSecond: 2 }) }));
  expect(policy.marketing).toMatchObject({ paused: true, maxPerSecond: 2 });
  expect(await setup()).toBe("paused");
});

it("requires a funded assignment for dedicated senders even when another mail plan is active", async () => {
  const { owner: { orgId }, domain, renew, setup } = await newsletterWorkspace();
  const serviceId = "dedicated-" + crypto.randomUUID();
  await repos.managedMail.claim({ id: serviceId, organizationId: orgId, placement: "dedicated",
    sendingEnabled: true, hostname: serviceId + ".test", engine: serviceId });
  await repos.managedMail.reserveSender({ organizationId: orgId, domain: domain.domain, providerId: domain.id, serviceId });
  await renew();
  expect(await setup()).toBe("pending");
  expect(h.webhooks.create).not.toHaveBeenCalled();
  h.grants = JSON.stringify({ [orgId]: { plan: "business", dedicated: true, until: new Date(Date.now() + 3600000).toISOString() } });
  await repos.managedMail.releaseSender(orgId, domain.id);
  await renew();
  expect(await setup()).toBe("pending");
  await repos.managedMail.bindSender(orgId, domain.domain, domain.id);
  await renew();
  expect(await setup()).toBe("configured");
  expect(h.webhooks.create).toHaveBeenCalledTimes(1);
});

it("never creates a newsletter grant from an expired plan or a mismatched namespace", async () => {
  const { tenant, setup, renew } = await newsletterWorkspace();
  const grants = h.grants;
  h.grants = "{}";
  h.mail.tenants.get.mockResolvedValue({ ...tenant, holds: ["billing"] });
  expect(await renew()).toBeNull();
  h.grants = grants;
  h.mail.tenants.ensure.mockResolvedValue({ ...tenant, namespace: "wrong" });
  h.namespaces.get.mockResolvedValue({ data: { slug: tenant.namespace, id: "different" } });
  await expect(renew()).rejects.toThrow("Unexpected mail namespace");
  await expect(setNewsletterAccess("org_unknown", { action: "pause" }, repos.managedMail, withKeyedMutex))
    .rejects.toThrow("Unknown sending account");
  expect(await setup()).toBe("pending");
  expect(h.webhooks.create).not.toHaveBeenCalled();
  expect(h.mail.tenants.updatePolicy).not.toHaveBeenCalled();
});

it("stops list mail immediately if a remote pause fails and retries without blocking transactional mail", async () => {
  const { operator, submit, renew, setup, policy } = await newsletterWorkspace();
  await renew();
  h.mail.tenants.updatePolicy.mockRejectedValueOnce(new Error("offline"));
  await expect(operator("pause")).rejects.toThrow("offline");
  expect(await setup()).toBe("paused");
  expect(await (await submit(newsletter)).json()).toMatchObject({ code: "mail_marketing_paused" });
  expect((await submit({ ...newsletter, category: undefined })).status).toBe(403);
  h.mail.messages.send.mockResolvedValue({ id: "receipt", state: "queued", reason: null });
  expect((await submit({ from: newsletter.from, to: newsletter.to, subject: "Invoice", text: "Receipt", idempotencyKey: "receipt" })).status).toBe(202);
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
  await renew();
  expect(policy.marketing.paused).toBe(true);
});

it("retries incomplete registration without interfering with domain verification or overriding a newer pause", async () => {
  const { owner, renew, setup, policy } = await newsletterWorkspace();
  h.webhooks.create.mockRejectedValueOnce(new Error("unavailable"));
  expect((await call(owner, "/sending/domains/files/verify", {})).status).toBe(200);
  expect(h.webhooks.create).toHaveBeenCalledTimes(1);
  expect(await setup()).toBe("pending");
  expect(h.mail.tenants.updatePolicy).not.toHaveBeenCalled();
  h.mail.tenants.updatePolicy.mockRejectedValueOnce(new Error("stale revision"));
  await renew();
  expect(await setup()).toBe("pending");
  policy.marketing = { ...policy.marketing, maxPerSecond: 4, paused: true };
  await renew();
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledTimes(1);
  expect(await setup()).toBe("configured");
});

it("never opts in a held tenant, unverified domain, direct key, or nonempty marketing queue", async () => {
  const { domain, tenant, queue, setup, renew } = await newsletterWorkspace();
  for (const condition of [{ marketingHold: "operator" }, { marketingHold: "complaint_rate" },
    { holds: ["abuse"] }, { capabilities: { send: false } }, { state: "provisioning" }]) {
    h.mail.tenants.ensure.mockResolvedValueOnce({ ...tenant, ...condition });
    await renew();
  }
  for (const condition of [{ ownership: "pending" }, { disabled: true }]) {
    h.mail.domains.list.mockResolvedValueOnce({ data: [{ ...domain, ...condition }], nextCursor: null });
    await renew();
  }
  h.mail.domains.get.mockResolvedValueOnce({ ...domain, state: "pending_dns" });
  await renew();
  h.mail.keys.list.mockResolvedValueOnce({ success: true, data: [{ id: "legacy" }], nextCursor: null });
  await renew();
  h.mail.queue.get.mockResolvedValueOnce({ ...queue, marketingLimit: { ...queue.marketingLimit, hold: "hard_bounce_rate" } });
  await renew();
  h.mail.queue.get.mockResolvedValueOnce({ ...queue, marketing: { ...queue.marketing, pendingRecipients: 1 } });
  await renew();
  h.webhooks.create.mockImplementationOnce(async config => ({ success: true, webhook: { ...config, active: 1, events: ["mail.delivery"] } }));
  await renew();
  expect(await setup()).toBe("pending");
  expect(h.mail.tenants.updatePolicy).not.toHaveBeenCalled();
  expect(h.webhooks.create).toHaveBeenCalledTimes(1);
  await renew();
  expect(await setup()).toBe("configured");
});

it("isolates the minute window by organization and independent mail service", async () => {
  const { admitPlanSend } = await import("@repo/platform/engine/modules/managed-mail/sending-rate");
  const org = (await seedOwner()).orgId;
  const other = (await seedOwner()).orgId;
  const send = (id: string, serviceId?: string, request = "initial") => admitPlanSend({
    org: id, serviceId, namespace: sendingNamespace(id), enabled: true,
  }, 50, 50, request, "hash");
  await send(org);
  await expect(send(org, undefined, "overflow")).rejects.toMatchObject({ code: "mail_throttled" });
  await send(org, "dedicated", "overflow");
  await send(other, undefined, "overflow");
  await expect(send(org, "dedicated", "next")).rejects.toMatchObject({ code: "mail_throttled" });
  await send(other, "dedicated", "next");
});

it("shares one rolling recipient rate across domains and newsletters without double counting a retry", async () => {
  const { owner, submit, usage } = await fileSender();
  h.grants = JSON.stringify({ [owner.orgId]: { plan: "solo", until: new Date(Date.now() + 3600000).toISOString() } });
  h.mail.domains.get.mockResolvedValue({ id: "updates", domain: "updates.test", state: "ready" });
  const { key } = await (await call(owner, "/sending/domains/updates/key", {})).json();
  h.mail.domains.get.mockImplementation(async (_namespace, id) =>
    ({ id, domain: id === "updates" ? "updates.test" : "team.test", state: "ready" }));
  h.mail.messages.send.mockResolvedValue({ id: "msg", state: "queued", reason: null });
  const other = (idempotencyKey: string, count: number) => call({ ...owner, auth: { Authorization: "Bearer " + key } },
    "/send", { from: "info@updates.test", to: Array.from({ length: count }, (_, i) => "user" + i + "@mail.test"),
      subject: "Hello", text: "Welcome", idempotencyKey });
  expect(await usage()).toMatchObject({ policy: { recipientsPerMinute: 120 } });

  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    expect((await other("batch-01", 50)).status).toBe(202);
    clock.mockReturnValue(start + 10500);
    expect((await other("batch-02", 50)).status).toBe(202);
    expect((await other("batch-03", 19)).status).toBe(202);
    const responses = await Promise.all([submit(newsletter), submit({ ...newsletter, idempotencyKey: "second-campaign" })]);
    expect(responses.map(r => r.status).sort()).toEqual([202, 429]);
    const blocked = responses.find(r => r.status === 429)!;
    expect(blocked.headers.get("Retry-After")).toBe("50");
    expect(await blocked.json()).toMatchObject({ code: "mail_throttled" });
    expect(h.mail.messages.send).toHaveBeenCalledTimes(4);
    expect((await other("batch-01", 50)).status).toBe(202);
    expect((await other("batch-01", 49)).status).toBe(429);
    clock.mockReturnValue(start + 60000);
    expect((await other("batch-04", 50)).status).toBe(202);
    expect((await other("batch-05", 1)).headers.get("Retry-After")).toBe("11");
  } finally {
    clock.mockRestore();
  }
});

it("counts To, Cc and Bcc once on locally accounted plans and throttles before a quota reservation", async () => {
  const { submit, usage } = await fileSender();
  let id = 0;
  h.mail.messages.send.mockImplementation(async () => ({
    id: "receipt" + ++id, state: "queued", createdAt: new Date().toISOString(), credits: { state: "held" },
  }));
  const message = {
    from: "info@team.test", subject: "Update", text: "Welcome", to: ["reader@example.test"],
    cc: ["customer@example.test"], bcc: Array.from({ length: 48 }, (_, i) => "blind" + i + "@example.test"),
  };
  const single = { ...message, idempotencyKey: "with-file", cc: [], bcc: [],
    attachments: [{ filename: "note.pdf", contentType: "application/pdf", content: "AAEC" }] };
  expect((await submit(single)).status).toBe(202);
  expect((await submit({ ...message, idempotencyKey: "group-1" })).status).toBe(202);
  expect((await submit({ ...message, idempotencyKey: "group-2" })).status).toBe(202);
  expect((await submit({ ...message, idempotencyKey: "group-3", bcc: message.bcc.slice(0, 17) })).status).toBe(202);
  const before = await usage();
  expect(before).toMatchObject({ reserved24h: 120, policy: { recipientsPerMinute: 120 } });
  const blocked = await submit(newsletter);
  expect(blocked.status).toBe(429);
  expect(await blocked.json()).toMatchObject({ code: "mail_throttled" });
  expect(h.mail.messages.send).toHaveBeenCalledTimes(4);
  expect(await usage()).toMatchObject({ reserved24h: 120, reservedPeriod: before.reservedPeriod });
});

it("preserves signed list links on retry and exposes the same safe receipt to the sender and owner", async () => {
  const { owner, submit, namespace } = await fileSender();
  const receipt = { id: "list1", state: "queued", reason: null, category: "marketing", metadata: newsletter.metadata };
  const providerReceipt = { ...receipt, credits: { amount: 1 }, namespace, unsubscribeUrl: newsletter.unsubscribeUrl };
  h.mail.messages.send.mockResolvedValue(providerReceipt);
  h.mail.messages.get.mockResolvedValue(providerReceipt);
  const { idempotencyKey, ...message } = newsletter;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await submit(newsletter);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(receipt);
  }
  expect(h.mail.messages.send.mock.calls[0]).toEqual([namespace, message, { idempotencyKey: expect.stringMatching(/^openship-api-/) }]);
  expect(h.mail.messages.send.mock.calls[1]).toEqual(h.mail.messages.send.mock.calls[0]);
  expect(await (await call(owner, "/sending/messages/list1")).json()).toEqual(receipt);
  expect(h.mail.tenants.updatePolicy).not.toHaveBeenCalledWith(namespace, expect.objectContaining({ marketing: expect.anything() }));
});

it.each([
  ["mail_throttled", 1, "1"], ["rate_limit", 5, "5"], ["OBLIEN_RATE_LIMITED", 8, "8"],
  ["mail_throttled", -1, null], ["mail_throttled", 86401, null], ["mail_quota_exhausted", 5, null],
] as const)("preserves throttling timing and keeps quota exhaustion distinct (%s, %i)", async (code, seconds, expected) => {
  const { submit } = await fileSender();
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("private", 429, code, {
    retryAfterSeconds: seconds, scope: "private",
  }));
  const response = await submit(newsletter);
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe(expected);
  const body = await response.json();
  expect(body.code).toBe(code === "mail_quota_exhausted" ? code : "mail_throttled");
  expect(JSON.stringify(body)).not.toContain("private");
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
});

it.each([false, true])("repairs an expired allowance before the renewal sweep and reuses the admitted key (attachment %s)", async (attachment) => {
  const { owner, namespace, submit } = await fileSender();
  const periodStart = new Date(Date.now() - 5_000).toISOString();
  const periodEnd = new Date(Date.now() + 30 * 86400000).toISOString();
  const deadline = new Date(Date.now() + 36 * 3600000).toISOString();
  const current = { ...h.mail.tenants.updatePolicy.mock.calls.at(-1)![1], revision: 12, periodEnd: periodStart,
    period: 250, daily: 100,
    marketing: { paused: false, maxPerSecond: 1, reservedPercent: 20, queueSeconds: 35 } };
  h.grants = "{}";
  h.provider.getSubscription.mockResolvedValue({ subscription: {
    status: "active", billingInterval: "monthly", periodStart, periodEnd, offer: mailServiceOffer("solo", "mailboxes"),
    metadata: { openship_organization: owner.orgId, openship_namespace: namespace, openship_product: "mail", openship_mail_plan: "solo" },
  } });
  h.provider.getEntitlement.mockResolvedValue({
    namespace, billingMode: "service", status: "active", serviceCovered: true, computeCovered: false,
    periodStart, periodEnd, servicePaidThrough: periodStart,
    renewalGrace: { version: 1, namespace, eligible: true, state: "grace", phase: "processing", startsAt: periodStart, deadline },
  });
  h.mail.tenants.getPolicy.mockResolvedValue(current);
  h.mail.tenants.updatePolicy.mockClear().mockImplementation(async (_, input) => ({ ...input, revision: 13 }));
  // Exercise the application's provider error filtering and the SDK's idempotency header.
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ success: false, code: "mail_quota_exhausted", details: { resetAt: periodStart } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ success: true, data: {
      id: "renewed", state: "queued", createdAt: new Date().toISOString(), recipients: 1,
    } }));
  vi.stubGlobal("fetch", fetcher);
  h.mail.messages.send.mockImplementation(new Oblien({ token: "test" }).mail.messages.send);
  const message = attachment ? { ...newsletter, attachments: [{ filename: "issue.pdf", contentType: "application/pdf", content: "AAEC" }] } : newsletter;
  const response = await submit(message);
  expect(response.status).toBe(202);
  const now = new Date();
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledExactlyOnceWith(namespace, {
    ...current, periodEnd: new Date(Math.min(nextMonth, Date.parse(deadline))).toISOString(),
  });
  expect(h.mail.tenants.resume).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [first, retry] = fetcher.mock.calls;
  const key = (init?: RequestInit) => new Headers(init?.headers).get("Idempotency-Key");
  expect(key(first![1])).toBeTruthy();
  expect(key(retry![1])).toEqual(key(first![1]));
  expect(retry![1]?.body).toEqual(first![1]?.body);
});

it("never retries a real sending limit even if its suggested reset time passed", async () => {
  const { submit } = await fileSender();
  h.mail.tenants.getPolicy.mockResolvedValue({ periodEnd: new Date(Date.now() + 60000).toISOString() });
  h.mail.tenants.updatePolicy.mockClear();
  h.mail.messages.send.mockRejectedValue(new OblienError("Limit", 429, "mail_quota_exhausted", {
    resetAt: new Date(Date.now() - 1000).toISOString(),
  }));
  expect((await submit(newsletter)).status).toBe(429);
  expect(h.mail.tenants.updatePolicy).not.toHaveBeenCalled();
  expect(h.mail.messages.send).toHaveBeenCalledOnce();
});

it.each(["lost coverage", "revision conflict", "second refusal"])("stops a renewal retry on %s", async scenario => {
  const { submit } = await fileSender();
  const resetAt = new Date(Date.now() - 1000).toISOString();
  const failure = new OblienError("Expired", 429, "mail_quota_exhausted", { resetAt });
  const policy = { ...h.mail.tenants.updatePolicy.mock.calls.at(-1)![1], periodEnd: resetAt, revision: 4 };
  h.mail.tenants.getPolicy.mockResolvedValue(policy);
  h.mail.tenants.updatePolicy.mockClear();
  if (scenario === "revision conflict")
    h.mail.tenants.updatePolicy.mockRejectedValueOnce(new OblienError("Conflict", 409, "mail_revision_conflict"));
  h.mail.messages.send.mockImplementation(async () => {
    if (scenario === "lost coverage") h.grants = "{}";
    throw failure;
  });
  const request = { ...newsletter, attachments: [{ filename: "issue.pdf", contentType: "application/pdf", content: "AAEC" }] };
  expect((await submit(request)).status).toBe(429);
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledTimes(scenario === "lost coverage" ? 0 : 1);
  expect(h.mail.messages.send).toHaveBeenCalledTimes(scenario === "second refusal" ? 2 : 1);
  expect(h.mail.tenants.resume).not.toHaveBeenCalled();
});

it("returns a full queue to the worker, releases the reservation and preserves the original request on retry", async () => {
  const { submit, usage } = await fileSender();
  const message = { ...newsletter, attachments: [{ filename: "issue.pdf", contentType: "application/pdf", content: "AAEC" }] };
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("private", 429, "mail_marketing_queue_full", { retryAfterSeconds: 13 }))
    .mockResolvedValueOnce({ id: "retry1", state: "queued", createdAt: new Date().toISOString(), recipients: 1 });
  const full = await submit(message);
  expect(full.status).toBe(429);
  expect(full.headers.get("Retry-After")).toBe("13");
  expect(await full.json()).toMatchObject({ code: "mail_marketing_queue_full" });
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
  expect(await usage()).toMatchObject({ reservedPeriod: 0, reserved24h: 0 });
  expect((await submit(message)).status).toBe(202);
  expect(h.mail.messages.send.mock.calls[1]).toEqual(h.mail.messages.send.mock.calls[0]);
  expect(await usage()).toMatchObject({ reserved24h: 1 });
});

it("rejects unsafe list mail before submission and never permits arbitrary headers or policy changes", async () => {
  const { submit } = await fileSender();
  for (const invalid of [
    { cc: ["another@example.test"] }, { bcc: ["another@example.test"] }, { to: [] },
    { category: "transactional" }, { unsubscribeUrl: undefined }, { category: undefined, unsubscribeUrl: undefined },
    { listId: "team.test" }, { listId: "news.otherteam.test" }, { listId: "a..team.test" },
    { headers: { "List-Unsubscribe": "<https://other.test/u>" } }, { marketing: { paused: false } },
    { metadata: { constructor: "bad" } }, { metadata: { prototype: "bad" } },
    { metadata: JSON.parse('{"__proto__":"bad"}') }, { metadata: { email: "email@example.test" } },
    { metadata: {} }, { metadata: Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["k" + i, "a"])) },
  ]) expect((await submit({ ...newsletter, ...invalid })).status).toBe(400);
  for (const unsubscribeUrl of [
    "http://team.test/u", "https://team.test/", "https://user@team.test/u",
    "https://team.test:8080/u", "https://team.test/u#fragment", "https://team.test/u\r\nX: bad",
    "https://team.test/u%0d%0a", "https://team.test/u>", "https://team.test/" + "x".repeat(868),
  ]) expect((await submit({ ...newsletter, unsubscribeUrl })).status).toBe(400);
  expect(h.mail.messages.send).not.toHaveBeenCalled();
});

it.each([
  [403, "mail_marketing_disabled"], [403, "mail_marketing_paused"],
  [400, "mail_invalid_list"], [400, "mail_invalid_unsubscribe_url"],
] as const)("reports a provider list refusal (%i %s) without resending as transactional", async (status, code) => {
  const { submit, usage } = await fileSender();
  h.mail.usage.get.mockResolvedValue({ usedPeriod: 0, reservedPeriod: 0, used24h: 0, reserved24h: 0 });
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("Declined", status, code));
  const result = await submit({
    ...newsletter, listId: undefined, category: undefined,
    attachments: [{ filename: "update.pdf", contentType: "application/pdf", content: "AAEC" }],
  });
  expect(result.status).toBe(status);
  const body = await result.json();
  expect(body).toMatchObject({ code });
  if (code === "mail_invalid_list") expect(body.error).toMatch(/separate unsubscribe URL/);
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
  expect(await usage()).toMatchObject({ usedPeriod: 0, reservedPeriod: 0, reserved24h: 0 });
});

it("charges decoded attachment bytes per recipient without inflating daily counts or double-charging retries", async () => {
  const { owner, namespace, submit, usage } = await fileSender();
  const file = { filename: "notes.pdf", contentType: "application/pdf", content: "AAEC" };
  const input = { from: "hello@team.test", to: ["a@mail.test"], cc: ["b@mail.test"], bcc: ["c@mail.test"],
    subject: "Re: Notes", html: '<img src="cid:logo">', inReplyTo: "<parent@mail.test>", references: ["<parent@mail.test>"],
    idempotencyKey: "thread-notes-01" };
  for (const bad of [{ content: "AAA!" }, { content: "AAEB=" }, { content: "f0VMRg==" }, { filename: "../private" }, { filename: "test.exe" },
    { filename: "a\\file" }, { contentType: "text/plain\\r\\n" }, { path: "file.txt" }, { disposition: "inline" }]) {
    expect((await submit({ ...input, attachments: [{ ...file, ...bad }] })).status).toBe(400);
  }
  expect((await submit({ ...input, inReplyTo: "<parent@mail.test>\r\nBcc: x" })).status).toBe(400);
  expect((await submit({ ...input, attachments: Array(11).fill(file) })).status).toBe(400);
  expect((await submit({ ...input, text: "x".repeat(8 * 1024 * 1024) })).status).toBe(413);
  const logo = { filename: "logo.png", contentType: "image/png", contentId: "logo", disposition: "inline",
    content: Buffer.alloc(1024 * 1024 - 3).toString("base64") };
  const submission = { ...input, attachments: [file, logo] };
  expect((await submit({ ...input, attachments: [logo, logo] })).status).toBe(400);
  expect((await submit({ ...submission, from: "hello@other.test" })).status).toBe(403);
  expect(h.mail.messages.send).not.toHaveBeenCalled();

  // A failed inventory cannot establish that the provider has no keys.
  h.mail.keys.list.mockResolvedValueOnce({ success: false, data: [], nextCursor: null });
  expect((await submit(submission)).status).toBe(503);
  // Leave room for exactly one submission. A direct key would bypass this budget.
  h.mail.usage.get.mockResolvedValue({ usedPeriod: 4967, reservedPeriod: 0, used24h: 0, reserved24h: 0 });
  h.mail.keys.list.mockResolvedValueOnce({ success: true, data: [{ id: "legacy" }], nextCursor: null });
  expect((await submit(submission)).status).toBe(409);
  expect(h.mail.messages.send).not.toHaveBeenCalled();
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("Too large", 413, "mail_attachment_too_large"));
  expect((await submit(submission)).status).toBe(413);
  expect(await usage()).toMatchObject({ usedPeriod: 4967, reservedPeriod: 0, reserved24h: 0 });
  const held = { id: "file-receipt", createdAt: new Date().toISOString(), state: "queued", reason: null, credits: { state: "held" } };
  h.mail.messages.send.mockResolvedValue(held);
  h.mail.messages.get.mockResolvedValue(held);
  const attempts = await Promise.all([submit(submission), submit(submission)]);
  expect(attempts.map(r => r.status)).toEqual([202, 202]);
  expect(h.mail.messages.send).toHaveBeenCalledTimes(2);
  expect(h.mail.messages.send).toHaveBeenLastCalledWith(namespace,
    expect.objectContaining({ attachments: [file, logo], inReplyTo: input.inReplyTo, references: input.references }),
    expect.objectContaining({ idempotencyKey: expect.stringMatching(/^openship-api-/) }));
  expect(await usage()).toMatchObject({ usedPeriod: 4967, reservedPeriod: 33, reserved: 33, reserved24h: 3 });
  expect((await submit({ ...input, attachments: [{ ...file, content: "AAED" }, logo] })).status).toBe(409);
  expect((await submit({ ...input, idempotencyKey: "another" })).status).toBe(429);
  h.mail.messages.get.mockResolvedValue({ ...held, state: "accepted", credits: { state: "charged" } });
  expect((await call(owner, "/sending/messages/file-receipt")).status).toBe(200);
  expect(await usage()).toMatchObject({ usedPeriod: 5000, reservedPeriod: 0, used24h: 3, reserved24h: 0 });
});

const recoverableMessage = {
  from: "hello@team.test", to: ["a@mail.test"], cc: ["b@mail.test"], bcc: ["c@mail.test"],
  subject: "Private attachment", text: "Private message body", idempotencyKey: "recover-1",
  attachments: [{ filename: "report.pdf", contentType: "application/pdf", content: Buffer.alloc(1024 * 1024).toString("base64") }],
};
const acceptedFile = () => ({
  id: "accepted-file", createdAt: new Date().toISOString(), state: "accepted", recipients: 3, reason: null, credits: { state: "charged" },
});
it("returns a recorded receipt while DNS is pending without sending or charging again", async () => {
  const { submit, usage, namespace } = await fileSender();
  const receipt = acceptedFile();
  h.mail.messages.send.mockResolvedValue(receipt);
  h.mail.messages.get.mockResolvedValue(receipt);
  const message = { ...recoverableMessage, attachments: [{ ...recoverableMessage.attachments[0], content: "AAEC" }] };
  expect((await submit(message)).status).toBe(202);
  const before = await usage();

  const domain = { id: "files", domain: "team.test", state: "pending_dns" };
  h.mail.domains.get.mockResolvedValue(domain);
  const retry = await submit(message);
  expect(retry.status).toBe(202);
  expect(await retry.json()).toEqual({ id: receipt.id, state: receipt.state, reason: null });
  expect(await (await submit({ ...message, text: "Changed" })).json()).toMatchObject({ code: "mail_idempotency_conflict" });
  expect((await submit({ ...message, from: "me@other.test" })).status).toBe(403);
  const fresh = await submit({ ...message, idempotencyKey: "another" });
  expect(fresh.status).toBe(409);
  expect(await fresh.json()).toMatchObject({ code: "MAIL_DOMAIN_PENDING" });
  h.mail.domains.get.mockResolvedValue({ ...domain, state: "disabled" });
  expect((await submit(message)).status).toBe(409);
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
  expect(h.mail.messages.get).toHaveBeenCalledExactlyOnceWith(namespace, receipt.id);
  expect(await usage()).toMatchObject({ usedPeriod: before.usedPeriod, reservedPeriod: before.reservedPeriod });
});

it("reads an exact provider-accounted retry during verification, scoped to the original workspace and payload", async () => {
  const { submit, namespace, owner } = await fileSender();
  const other = await fileSender();
  const grant = { plan: "solo", until: new Date(Date.now() + 60_000).toISOString() };
  h.grants = JSON.stringify({ [owner.orgId]: grant, [other.owner.orgId]: grant });
  const { attachments, ...message } = recoverableMessage;
  const receipt = acceptedFile();
  h.mail.messages.send.mockResolvedValue(receipt);
  h.mail.messages.get.mockResolvedValue(receipt);
  expect((await submit(message)).status).toBe(202);
  h.mail.domains.get.mockResolvedValue({ id: "files", domain: "team.test", state: "verifying" });
  const retry = await submit(message);
  expect(retry.status).toBe(202);
  expect(await retry.json()).toEqual({ id: receipt.id, state: receipt.state, reason: null });
  for (const result of [
    await other.submit(message),
    await submit({ ...message, idempotencyKey: "new" }),
    await submit({ ...message, attachments }),
  ]) {
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ code: "MAIL_DOMAIN_PENDING" });
  }
  h.mail.domains.get.mockResolvedValue({ id: "files", domain: "team.test", state: "verification_failed" });
  expect((await submit(message)).status).toBe(409);
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
  expect(h.mail.messages.get).toHaveBeenCalledExactlyOnceWith(namespace, receipt.id);
  expect(h.mail.domains.verify).not.toHaveBeenCalled();
});

it("keeps the acceptance when the receipt cache fails and never dispatches on a cache miss during verification", async () => {
  const { submit } = await fileSender();
  const { attachments: _, ...message } = recoverableMessage;
  const receipts = await cacheStore<string>("managed-mail:receipt");
  const write = vi.spyOn(receipts, "set").mockRejectedValueOnce(new Error("Unavailable"));
  try {
    const receipt = acceptedFile();
    h.mail.messages.send.mockResolvedValue(receipt);
    expect((await submit(message)).status).toBe(202);
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^[a-f0-9]{64}$/), receipt.id, 900);
    h.mail.domains.get.mockResolvedValue({ id: "files", domain: "team.test", state: "verifying" });
    const result = await submit(message);
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ code: "MAIL_DOMAIN_PENDING" });
    expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
    expect(h.mail.messages.get).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
  }
});

async function dueReplay(org: string) {
  const [row] = await db.update(schema.managedMailSubmission).set({ checkedAt: new Date(Date.now() - 120_000) })
    .where(eq(schema.managedMailSubmission.organizationId, org)).returning();
  return row!;
}

it.each([
  [402, "mail_insufficient_credits", 503],
  [402, "mail_credit_quota_exhausted", 503],
  [409, "mail_idempotency_conflict", 409],
] as const)("returns the full hold on a confirmed %i %s refusal", async (status, code, expected) => {
  const { owner, submit, usage } = await fileSender();
  h.mail.usage.get.mockResolvedValue({ usedPeriod: 4967, reservedPeriod: 0, used24h: 0, reserved24h: 0 });
  h.mail.messages.send.mockRejectedValue(new OblienError("Rejected", status, code));
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await submit(recoverableMessage)).status).toBe(expected);
    expect(await usage()).toMatchObject({ usedPeriod: 4967, reservedPeriod: 0, reserved24h: 0 });
  }
  expect(await dueReplay(owner.orgId)).toMatchObject({ status: "released", replayEncrypted: null });
  h.mail.messages.send.mockResolvedValue({ ...acceptedFile(), recipients: 1 });
  expect((await submit({ ...recoverableMessage, attachments: undefined, cc: [], bcc: [], idempotencyKey: "ordinary" })).status).toBe(202);
  expect(await usage()).toMatchObject({ usedPeriod: 4968, used24h: 1 });
});

it("recovers a lost provider acknowledgment once, even across concurrent reconciliation and client retries", async () => {
  const { owner, submit, usage, key, namespace } = await fileSender();
  const receipt = acceptedFile();
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("lost response", 503, "unavailable")).mockResolvedValue(receipt);
  h.mail.messages.get.mockResolvedValue(receipt);
  expect((await submit(recoverableMessage)).status).toBe(503);
  expect(await usage()).toMatchObject({ reservedPeriod: 33, reserved24h: 3 });
  const row = await dueReplay(owner.orgId);
  expect(row.receiptId).toBeNull();
  expect(row.replayEncrypted).toBeTruthy();
  for (const value of [key, recoverableMessage.text, recoverableMessage.attachments[0]!.content.slice(0, 120)])
    expect(row.replayEncrypted).not.toContain(value);
  await Promise.all([reconcileSendingReceipts(), reconcileSendingReceipts()]);
  const settled = await repos.managedMail.submission(owner.orgId, row.requestId);
  expect(settled).toMatchObject({ replayEncrypted: null, status: "accepted", receiptId: receipt.id });
  expect((await submit(recoverableMessage)).status).toBe(202);
  expect(h.mail.messages.send).toHaveBeenCalledTimes(2);
  expect(h.mail.messages.send.mock.calls[1]).toEqual(h.mail.messages.send.mock.calls[0]);
  expect(h.mail.messages.send.mock.calls[1]![0]).toBe(namespace);
  expect(await usage()).toMatchObject({ usedPeriod: 33, reservedPeriod: 0, used24h: 3, reserved24h: 0 });
});

it("recovers when the provider accepted a message but saving its receipt failed", async () => {
  const { owner, submit, usage } = await fileSender();
  const receipt = acceptedFile();
  h.mail.messages.send.mockResolvedValue(receipt);
  const write = vi.spyOn(repos.managedMail, "updateSubmission").mockRejectedValueOnce(new Error("Lost DB connection"));
  try {
    expect((await submit(recoverableMessage)).status).toBe(500);
  } finally {
    write.mockRestore();
  }
  const row = await dueReplay(owner.orgId);
  expect(row.status).toBe("pending");
  expect(row.receiptId).toBeNull();
  await reconcileSendingReceipts();
  expect(h.mail.messages.send.mock.calls[1]).toEqual(h.mail.messages.send.mock.calls[0]);
  expect(await repos.managedMail.submission(owner.orgId, row.requestId)).toMatchObject({
    receiptId: receipt.id, replayEncrypted: null, status: "accepted",
  });
  expect(await usage()).toMatchObject({ reservedPeriod: 0, usedPeriod: 33, used24h: 3 });
});

it("keeps uncertain sends charged against capacity even after a retry refusal, then purges expired content", async () => {
  const { owner, submit, usage } = await fileSender();
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("unknown", 409, "mail_busy"))
    .mockRejectedValueOnce(new OblienError("refused", 402, "mail_insufficient_credits"));
  expect((await submit(recoverableMessage)).status).toBe(503);
  expect((await submit(recoverableMessage)).status).toBe(503);
  expect(await usage()).toMatchObject({ reservedPeriod: 33, reserved24h: 3 });
  const row = await dueReplay(owner.orgId);
  expect(row.replayEncrypted).toBeTruthy();
  await repos.managedMail.updateSubmission(owner.orgId, row.requestId, { replayExpiresAt: new Date(Date.now() - 1) });
  await reconcileSendingReceipts();
  expect(h.mail.messages.send).toHaveBeenCalledTimes(2);
  expect(await repos.managedMail.submission(owner.orgId, row.requestId)).toMatchObject({ status: "pending", replayEncrypted: null });
});

it.each(["revoke", "tamper", "reassign"] as const)("fails closed when recovery authority changes (%s)", async change => {
  const { owner, submit, usage, id } = await fileSender();
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("timeout", 503, "unavailable"));
  expect((await submit(recoverableMessage)).status).toBe(503);
  const row = await dueReplay(owner.orgId);
  if (change === "revoke") expect((await call(owner, "/sending/keys/" + id, undefined, "DELETE")).status).toBe(200);
  if (change === "tamper") await repos.managedMail.updateSubmission(owner.orgId, row.requestId, { replayEncrypted: "tampered" });
  if (change === "reassign") h.mail.domains.get.mockResolvedValue({ id: "files", domain: "another.test", state: "ready" });
  await expect(reconcileSendingReceipts()).rejects.toThrow("Could not reconcile");
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
  expect(await usage()).toMatchObject({ reservedPeriod: 33, reserved24h: 3 });
});

it("honors existing email PATs only on submission and only with their stored grant", async () => {
  const owner = await seedOwner();
  const key = "opsh_send_existing_installation_fixture";
  const row = await repos.personalAccessToken.createWithGrants({
    userId: owner.userId, organizationId: owner.orgId, name: "Existing mail installation",
    tokenHash: hashPatToken(key), tokenPrefix: key.slice(0, 16), scoped: true, readOnly: false, expiresAt: null,
  }, [{ resourceType: "mail_sender", resourceId: "existing", permissions: ["write"] }]);
  const installation = { ...owner, auth: { Authorization: "Bearer " + key } };
  const message = { from: "hello@team.test", to: ["reader@example.test"], subject: "Hello", text: "Hi", idempotencyKey: "existing-01" };
  h.mail.domains.get.mockResolvedValue({ id: "existing", domain: "team.test", state: "ready" });
  h.mail.messages.send.mockResolvedValue({ id: "msg", state: "queued", reason: null });
  expect((await call(installation, "/sending/keys")).status).toBe(401);
  expect((await call(installation, "/send", message)).status).toBe(403);
  expect(h.mail.messages.send).not.toHaveBeenCalled();
  h.grants = JSON.stringify({ [owner.orgId]: { plan: "solo", until: new Date(Date.now() + 60_000).toISOString() } });
  expect((await call(installation, "/send", message)).status).toBe(202);
  await repos.patGrant.createMany(row.id, [{ resourceType: "billing", resourceId: "*", permissions: ["admin"] }]);
  expect((await call(installation, "/send", message)).status).toBe(403);
  await repos.patGrant.deleteByToken(row.id);
  expect((await call(installation, "/send", message)).status).toBe(401);
  expect((await call(installation, "/sending/keys")).status).toBe(401);
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
});

it("enables sending on the first cap only with an active grant and denies read-only writes", async () => {
  const owner = await seedOwner();
  const namespace = sendingNamespace(owner.orgId);
  const path = "/sending/caps/senders";
  const identity = "hello@example.test";
  const write = (monthlyCap: number | null) => call(owner, path, { identity, monthlyCap }, "PUT");
  expect((await write(null)).status).toBe(200);
  expect((await write(10)).status).toBe(402);
  expect(h.mail.tenants.ensure).not.toHaveBeenCalled();

  h.grants = JSON.stringify({
    [owner.orgId]: { plan: "team", until: new Date(Date.now() + 60_000).toISOString() },
  });
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 2 });
  h.mail.senders.setCap.mockResolvedValue({ success: true });
  expect((await write(10)).status).toBe(200);
  expect(h.mail.senders.setCap).toHaveBeenCalledExactlyOnceWith(namespace, identity, 10);
  expect((await repos.managedMail.account(owner.orgId))?.sendingEnabled).toBe(true);

  h.mail.senders.setCap.mockRejectedValueOnce(new OblienError("Unknown identity", 404, "mail_not_found"));
  const missingIdentity = await write(10);
  expect(missingIdentity.status).toBe(409);
  expect(await missingIdentity.json()).toMatchObject({ code: "MAIL_SENDING_IDENTITY_MISSING" });

  await db
    .update(schema.personalAccessToken)
    .set({ readOnly: true })
    .where(eq(schema.personalAccessToken.userId, owner.userId));
  h.mail.senders.listUsage.mockResolvedValue({ data: [], nextCursor: null });
  expect(await (await call(owner, "/sending/usage/senders")).json()).toMatchObject({
    canEdit: false,
  });
  expect((await write(null)).status).toBe(403);
  expect(h.mail.senders.clearCap).not.toHaveBeenCalled();
});

it("returns empty sender lists before first use of included mail", async () => {
  const owner = await seedOwner();
  await coverCompute(owner.orgId, "hobby");
  const missing = new OblienError("Namespace not found", 404, "namespace_not_found");
  h.mail.domains.list.mockRejectedValue(missing);
  h.mail.keys.list.mockRejectedValue(missing);

  const domains = await call(owner, "/sending/domains");
  const keys = await call(owner, "/sending/keys");
  expect([domains.status, keys.status]).toEqual([200, 200]);
  expect(await domains.json()).toEqual({ data: [], nextCursor: null });
  expect(await keys.json()).toEqual({ data: [] });
  expect(h.mail.domains.list).not.toHaveBeenCalled();
  expect(h.mail.keys.list).not.toHaveBeenCalled();
  expect(await repos.managedMail.account(owner.orgId)).toBeFalsy();
});

it("lists every page of the organization's sending domains", async () => {
  const owner = await seedOwner();
  const namespace = sendingNamespace(owner.orgId);
  await repos.managedMail.ensureAccount(owner.orgId, namespace);
  await repos.managedMail.updateAccount(owner.orgId, { sendingEnabled: true, namespaceReady: true });
  h.mail.domains.list
    .mockResolvedValueOnce({ data: [{ id: "first" }], nextCursor: "next" })
    .mockResolvedValueOnce({ data: [{ id: "last" }], nextCursor: null });
  const response = await call(owner, "/sending/domains");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    data: [{ id: "first" }, { id: "last" }],
    nextCursor: null,
  });
  expect(h.mail.domains.list).toHaveBeenLastCalledWith(namespace, { limit: 100, cursor: "next" });
});

it("routes two Cloud organizations to one shared worker with different sending and mailbox scopes", async () => {
  const owners = await Promise.all([seedOwner(), seedOwner()]);
  const grant = { plan: "team", until: new Date(Date.now() + 60000).toISOString() };
  h.grants = JSON.stringify(Object.fromEntries(owners.map((o) => [o.orgId, grant])));
  const engine = {
    serverId: "shared",
    origin: "https://worker.pool.test",
    token: "worker",
    hostname: "mail.pool.test",
    webmailUrl: "https://webmail.pool.test",
    placement: "standard",
    shared: true,
  };
  h.engines = JSON.stringify([engine]);
  const tenants = owners.map((o) => sendingNamespace(o.orgId));
  let inboxCount = 1;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith("/status"))
        return Response.json({
          serverId: "shared",
          domain: "pool.test",
          finishedAt: 1,
          engine: { running: true, flavor: "container" },
          webmail: { installed: true, projectId: "mail", url: engine.webmailUrl },
        });
      if (url.pathname.endsWith("/webmail/hosting")) {
        expect(JSON.parse(String(init.body))).toEqual({ shared: true, imapHost: engine.hostname });
        return Response.json({ bound: true, apiRelay: true });
      }
      if (url.pathname.endsWith("/tenant-access")) {
        const { namespace, serviceId } = JSON.parse(String(init.body));
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer worker");
        expect(tenants).toContain(namespace);
        return Response.json({ token: "opsh_mail_" + serviceId });
      }
      if (url.pathname.includes("/tenant-access/")) {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer worker");
        expect(url.pathname).toMatch("/admin/shared/tenant-access/" + tenants[0] + "/managed-mail-");
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({ domain: "second-domain.test", createPostmaster: false });
        return Response.json({ domain: body });
      }
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe("Bearer opsh_mail_" + headers.get("x-openship-mail-service"));
      const i = tenants.indexOf(url.pathname.split("/")[4]!);
      expect(i).toBeGreaterThanOrEqual(0);
      const root = `/api/mail/tenants/${tenants[i]}/admin/shared`;
      if (url.pathname === root + `/domains/tenant-${i}.test`)
        return Response.json({ domain: { domain: `tenant-${i}.test`, active: true, mailboxes: inboxCount } });
      if (url.pathname === root + `/domains/tenant-${i}.test/dns`) {
        return Response.json({ domain: `tenant-${i}.test`, records: {
          spf: { type: "TXT", name: `tenant-${i}.test`, value: "v=spf1 mx -all" },
          dkim: { type: "TXT", name: `dkim._domainkey.tenant-${i}.test`, value: "worker-key" },
        }, createdAt: 1, acknowledgedAt: null });
      }
      if (url.pathname === root + `/mailboxes/sam%40tenant-${i}.test`) {
        if (init.method === "PATCH") {
          expect(JSON.parse(String(init.body))).toEqual({ password: "replacement-password" });
          return Response.json({ mailbox: { username: `sam@tenant-${i}.test` } });
        }
        expect(init.method).toBe("DELETE");
        return Response.json({ ok: true, mode: url.searchParams.get("hard") === "true" ? "hard" : "soft" });
      }
      expect(url.pathname).toBe(root + "/domains");
      return Response.json({ domains: [{ domain: `tenant-${i}.test` }] });
    }),
  );
  h.hostedEnrollmentEnabled = false;
  h.sharedPilotOrgs = owners[0].orgId;
  expect(await (await call(owners[0], "/managed")).json()).toMatchObject({ hostedEnrollmentEnabled: false, hostingAvailable: true, reservedHostingAvailable: false });
  expect(await (await call(owners[1], "/managed")).json()).toMatchObject({ hostingAvailable: false });
  expect((await call(owners[1], "/managed", { placement: "standard" })).status).toBe(503);
  expect((await call(owners[0], "/managed", { placement: "dedicated" })).status).toBe(503);
  expect((await call(owners[0], "/managed/checkout", { plan: "team" })).status).toBe(503);
  h.sharedPilotOrgs += ", " + owners[1].orgId;
  const results = await Promise.all(
    owners.map((o) => call(o, "/managed", { placement: "standard" })),
  );
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  const services = await Promise.all(results.map((r) => r.json()));
  expect(services[0].id).not.toBe(services[1].id);
  const proofPath = "/managed/services/" + services[0].id + "/inbox-domain/dns/";
  const proofRequest = { domain: "tenant-0.test", stage: "ownership" };
  const proofRecords = [{ type: "TXT", name: "_openship-mail.tenant-0.test", content: "openship-mail=" + services[0].id, append: true }];
  h.dnsPlan.mockResolvedValue({ status: "none", records: [] });
  h.dnsApply.mockResolvedValue({ provisioned: true, records: [] });
  expect((await call(owners[1], proofPath + "apply", { ...proofRequest, planId: "review_1" })).status).toBe(404);
  expect((await call(owners[0], proofPath + "plan", proofRequest)).status).toBe(200);
  expect(h.dnsPlan).toHaveBeenCalledExactlyOnceWith(owners[0].orgId, proofRequest.domain, proofRecords, expect.objectContaining({ userId: owners[0].userId }), undefined);
  expect(h.dnsApply).not.toHaveBeenCalled();
  expect((await call(owners[0], proofPath + "apply", { ...proofRequest, planId: "review_1" })).status).toBe(200);
  expect(h.dnsApply).toHaveBeenCalledExactlyOnceWith(owners[0].orgId, proofRequest.domain, proofRecords, expect.objectContaining({ userId: owners[0].userId }), "review_1");
  const sender = { id: "sender", domain: proofRequest.domain, state: "pending_dns",
    records: [{ type: "TXT", name: "_oblien-mail." + proofRequest.domain, value: "verify=fixture" }] };
  h.mail.domains.get.mockResolvedValue(sender);
  const combined = { ...proofRequest, senderId: sender.id };
  expect((await call(owners[0], proofPath + "plan", combined)).status).toBe(200);
  expect(h.mail.domains.get).toHaveBeenCalledWith(tenants[0], sender.id);
  expect(h.dnsPlan).toHaveBeenLastCalledWith(owners[0].orgId, proofRequest.domain,
    [{ type: "TXT", name: sender.records[0].name, content: "verify=fixture", append: true }], expect.objectContaining({ userId: owners[0].userId }), undefined);
  h.mail.domains.get.mockResolvedValueOnce({ ...sender, domain: "other.test" });
  expect((await call(owners[0], proofPath + "apply", { ...combined, planId: "review_1" })).status).toBe(404);
  expect(h.dnsApply).toHaveBeenCalledTimes(1);

  // One reviewed change covers the tenant MX plus the provider's sender records.
  const saved = { ...combined, stage: "receiving" };
  const apply = { ...saved, planId: "review_both" };
  const desired = [
    { type: "MX", name: saved.domain, content: engine.hostname, priority: 10 },
    { type: "TXT", name: sender.records[0].name, content: "verify=fixture", append: true },
  ];
  expect((await call(owners[0], proofPath + "plan?credentialId=cred_1", saved)).status).toBe(200);
  const scope = h.dnsPlan.mock.calls.at(-1)![3];
  expect(scope).toMatchObject({ serverId: services[0].id, userId: owners[0].userId });
  expect(h.dnsPlan).toHaveBeenLastCalledWith(owners[0].orgId, saved.domain, desired, scope, "cred_1");
  expect((await call(owners[1], proofPath + "apply", apply)).status).toBe(404);
  h.mail.domains.get.mockResolvedValueOnce({ ...sender, domain: "other.test" });
  expect((await call(owners[0], proofPath + "apply", apply)).status).toBe(404);
  inboxCount = 0;
  expect((await call(owners[0], proofPath + "apply", apply)).status).toBe(409);
  expect(h.dnsApply).toHaveBeenCalledTimes(1);
  inboxCount = 1;
  expect((await call(owners[0], proofPath + "apply", apply)).status).toBe(200);
  expect(h.dnsApply).toHaveBeenLastCalledWith(owners[0].orgId, saved.domain, desired, scope, apply.planId);

  const addInbox = "/admin/" + services[0].id + "/domains";
  const input = { domain: "second-domain.test", senderId: sender.id };
  const claim = { domain: input.domain, id: sender.id, disabled: false, ownership: "pending" };
  const claims = (item: typeof claim) => ({ data: [item], nextCursor: null });
  h.mail.domains.list.mockResolvedValue(claims(claim));
  const pending = await call(owners[0], addInbox, input);
  expect(pending.status).toBe(409);
  expect(await pending.json()).toMatchObject({
    code: "MAIL_DNS_PROOF_REQUIRED", error: expect.stringContaining("sending provider has not confirmed"),
  });
  expect(h.mail.domains.verify).toHaveBeenCalledWith(tenants[0], sender.id);
  h.mail.domains.list.mockResolvedValueOnce(claims({ ...claim, domain: "different.test", ownership: "verified" }));
  expect((await call(owners[0], addInbox, input)).status).toBe(404);
  h.mail.domains.list.mockResolvedValueOnce(claims({ ...claim, disabled: true, ownership: "verified" }));
  expect((await call(owners[0], addInbox, input)).status).toBe(404);
  h.mail.domains.list.mockResolvedValueOnce(claims(claim)).mockResolvedValueOnce(claims({ ...claim, ownership: "verified" }));
  expect((await call(owners[0], addInbox, input)).status).toBe(201);
  expect(h.proof).not.toHaveBeenCalled();
  h.mail.domains.list.mockResolvedValueOnce(claims({ ...claim, domain: proofRequest.domain, ownership: "verified" }));
  expect(await (await call(owners[0], addInbox, { ...input, domain: proofRequest.domain })).json())
    .toMatchObject({ domain: { domain: proofRequest.domain } });
  for (const [i, owner] of owners.entries()) {
    const savedDns = `/admin/${services[i].id}/domains/tenant-${i}.test/dns/records`;
    const domain = `tenant-${i}.test`;
    const mx = { type: "MX", name: domain, value: engine.hostname, priority: 10 };
    expect((await (await call(owner, savedDns)).json()).records).toEqual({ mx });
    expect((await call(owner, savedDns.replace("/records", "/plan"))).status).toBe(200);
    expect(h.dnsPlan).toHaveBeenLastCalledWith(owner.orgId, domain,
      [{ type: "MX", name: domain, content: mx.value, priority: 10 }], expect.objectContaining({ userId: owner.userId }), undefined);
    h.discoveryMx.mockResolvedValue([{ exchange: mx.value, priority: 10 }]);
    const scan = await call(owner, `/admin/${services[i].id}/dns-scan?domain=${domain}`);
    expect((await scan.json()).checks).toMatchObject([{ key: "mx", status: "pass" }]);
    h.discoveryMx.mockResolvedValue([{ exchange: mx.value, priority: 20 }, { exchange: "old.test", priority: 10 }]);
    const backup = await call(owner, `/admin/${services[i].id}/dns-scan?domain=${domain}`);
    expect((await backup.json()).checks).toMatchObject([{ key: "mx", status: "warn" }]);
    expect([403, 404]).toContain((await call(owners[1 - i]!, savedDns)).status);
    expect(await (await call(owner, "/admin/" + services[i].id + "/domains")).json()).toEqual({
      domains: [{ domain: `tenant-${i}.test` }],
    });
    expect([403, 404]).toContain(
      (await call(owner, "/admin/" + services[1 - i].id + "/domains")).status,
    );
    const path = `/admin/${services[i].id}/mailboxes/sam%40tenant-${i}.test`;
    const password = await call(owner, path, { password: "replacement-password" }, "PATCH");
    expect(password.status).toBe(200);
    expect(await password.json()).toEqual({ mailbox: { username: `sam@tenant-${i}.test` } });
    expect(await (await call(owner, path, undefined, "DELETE")).json()).toMatchObject({ mode: "soft" });
    expect(await (await call(owner, path + "?hard=true", undefined, "DELETE")).json()).toMatchObject({ mode: "hard" });
    expect([403, 404]).toContain((await call(owners[1 - i]!, path, undefined, "DELETE")).status);
  }
});

async function coverCompute(
  org: string, tier: "hobby" | "starter" | "pro" | "team", interval: "monthly" | "annual" = "monthly",
) {
  const compute = "compute-" + org;
  await db.update(schema.organization).set({ oblienNamespace: compute }).where(eq(schema.organization.id, org));
  const periodStart = new Date(Date.now() - 60000).toISOString(), periodEnd = new Date(Date.now() + 86400000).toISOString();
  const offer = subscriptionOffer(tier, interval);
  const subscription = { tierId: "reseller", status: "active", billingInterval: interval === "annual" ? "yearly" : "monthly",
    periodStart, periodEnd, offer, metadata: subscriptionMetadata(tier, org, compute) } as const;
  const entitlement = { namespace: compute, tierId: "capacity", status: "active", billingMode: "monthly", computeCovered: true,
    periodStart, periodEnd, capacity: { namespace: compute, provider: "stripe", billingMode: "monthly", computeCovered: true,
      periodStart, periodEnd, capacity: offer.capacity } };
  h.provider.getSubscription.mockImplementation(async ns => ({ namespace: ns, subscription: ns === compute ? subscription : null }));
  h.provider.getEntitlement.mockResolvedValue(entitlement);
  return { entitlement, subscription };
}

it.each(["monthly", "annual"] as const)("separates Mail from new %s Compute purchases and preserves existing terms", async interval => {
  const { mailEntitlement } = await import("@repo/platform/engine/modules/managed-mail/billing");
  const { orgId } = await seedOwner();
  const { subscription, entitlement } = await coverCompute(orgId, "starter", interval);
  const change = () => subscriptionMetadata("pro", orgId, entitlement.namespace, undefined, subscription);
  expect(subscription.metadata.openship_compute_mail).toBe("separate");
  expect(change().openship_compute_mail).toBe("separate");
  await expect(mailEntitlement(orgId)).resolves.toBeNull();
  await expect(mailEntitlement(orgId, "mailboxes")).resolves.toBeNull();

  // Some purchases included Mail after Manage had already been unbundled.
  delete subscription.metadata.openship_compute_mail;
  expect(change()).toMatchObject({ openship_manage_basic: "separate", openship_compute_mail: "included" });
  await expect(mailEntitlement(orgId)).resolves.toMatchObject({ allowance: { recipients: 10000 } });
  subscription.metadata.openship_compute_mail = "included";
  await expect(mailEntitlement(orgId, "mailboxes")).resolves.toMatchObject({ allowance: { mailboxes: 10 } });
  subscription.metadata.openship_compute_mail = "unknown";
  await expect(mailEntitlement(orgId)).rejects.toMatchObject({ code: "OBLIEN_RESELLER_CONTRACT_INVALID" });
});

it.each([
  ["hobby", 3000, 500, 3, 60],
  ["starter", 10000, 1500, 10, 120],
  ["pro", 50000, 5000, 25, 240],
  ["team", 100000, 10000, 50, 360],
] as const)("honors the original mail allowance on existing %s Compute subscriptions", async (tier, recipients, dailyRecipients, mailboxes, recipientsPerMinute) => {
  const owner = await seedOwner(), other = await seedOwner();
  const org = owner.orgId;
  const { entitlement, subscription } = await coverCompute(org, tier);
  delete subscription.metadata.openship_compute_mail;
  const limits = { recipients, dailyRecipients, recipientsPerMinute, mailboxes, storageMB: mailboxes * 1024, domains: 1 };
  const offer = presentCloudPlans().plans.find(plan => plan.id === tier);
  expect(offer).toBeDefined();
  expect(offer).not.toHaveProperty("includedMail");
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    plan: "included", sendingDomainLimit: 1, limits: { recipients, recipientsPerMinute, mailboxes, storageMB: limits.storageMB, domains: 1 },
  });
  expect(await (await call(other, "/managed")).json()).toMatchObject({ plan: null });
  const ns = sendingNamespace(org);
  h.mail.tenants.ensure.mockResolvedValue({ namespace: ns, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  h.mail.domains.list.mockResolvedValue({ data: [], nextCursor: null });
  h.mail.domains.add.mockResolvedValue({ id: "sender", domain: "customer.example" });
  expect((await call(owner, "/sending/domains", { domain: "customer.example" })).status).toBe(200);
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledWith(ns, expect.objectContaining({ period: recipients, daily: dailyRecipients, domains: 1 }));
  expect(await (await call(owner, "/sending/usage")).json()).toMatchObject({ policy: { recipientsPerMinute } });
  h.mail.domains.list.mockResolvedValue({ data: [{ id: "sender", domain: "customer.example" }], nextCursor: null });
  const refused = await call(owner, "/sending/domains", { domain: "second.example" });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "MAIL_SENDING_DOMAIN_LIMIT" });
  expect(h.mail.domains.add).toHaveBeenCalledTimes(1);
  expect(await repos.managedMail.senderByDomain(org, "second.example")).toBeUndefined();
  h.provider.getEntitlement.mockResolvedValue({ ...entitlement, computeCovered: false });
  expect(await (await call(owner, "/managed")).json()).toMatchObject({ plan: null });
});

it("does not raise or extend an existing mail allowance when a larger Compute space is added", async () => {
  const { mailEntitlement } = await import("@repo/platform/engine/modules/managed-mail/billing");
  const { orgId } = await seedOwner();
  const { subscription, entitlement } = await coverCompute(orgId, "team");
  const workspace = await repos.cloudWorkspace.create({ organizationId: orgId, name: "Existing space" });
  const namespace = "existing-" + orgId;
  await repos.cloudWorkspace.setNamespace(workspace.id, orgId, namespace);
  const until = new Date(Date.now() + 3600000);
  const existing = { tierId: "hobby", status: "active", periodStart: entitlement.periodStart, periodEnd: until.toISOString() };
  h.provider.getEntitlement.mockImplementation(async ns => ns === namespace ? { namespace, ...existing } : entitlement);
  h.provider.getSubscription.mockImplementation(async ns => ({ namespace: ns, subscription: ns === namespace ? existing : subscription }));
  await expect(mailEntitlement(orgId)).resolves.toMatchObject({
    until, allowance: { recipients: 10000, mailboxes: 10 },
  });
  existing.periodEnd = new Date(Date.now() - 1000).toISOString();
  await expect(mailEntitlement(orgId)).resolves.toBeNull();
});

it("uses the strongest funded compute workspace once and falls back when its coverage ends", async () => {
  const { mailEntitlement } = await import("@repo/platform/engine/modules/managed-mail/billing");
  const { orgId } = await seedOwner();
  const main = "main-" + orgId, extra = "extra-" + orgId;
  await db.update(schema.organization).set({ oblienNamespace: main }).where(eq(schema.organization.id, orgId));
  const workspace = await repos.cloudWorkspace.create({ organizationId: orgId, name: "Second paid workspace" });
  await repos.cloudWorkspace.setNamespace(workspace.id, orgId, extra);
  const start = new Date(Date.now() - 86400000).toISOString();
  const mainEnd = new Date(Date.now() + 86400000 * 7);
  let extraEnd = new Date(Date.now() + 86400000);
  const contract = (ns: string) => ({
    tierId: ns === main ? "hobby" : "scale", status: "active", periodStart: start,
    periodEnd: (ns === main ? mainEnd : extraEnd).toISOString(),
  });
  h.provider.getEntitlement.mockImplementation(async ns => ({ namespace: ns, ...contract(ns) }));
  h.provider.getSubscription.mockImplementation(async ns => ({ namespace: ns, subscription: contract(ns) }));
  expect(await mailEntitlement(orgId)).toMatchObject({
    until: extraEnd, allowance: { recipients: 100000, mailboxes: 50 },
  });
  extraEnd = new Date(Date.now() - 60000);
  expect(await mailEntitlement(orgId)).toMatchObject({
    until: mainEnd, allowance: { recipients: 10000, mailboxes: 10 },
  });
  h.provider.getSubscription.mockResolvedValue({ namespace: main, subscription: null });
  await expect(mailEntitlement(orgId)).rejects.toMatchObject({ code: "OBLIEN_ENTITLEMENT_MISMATCH" });
});

it("keeps a dedicated grant separate from compute mail through activation, retries and expiry", async () => {
  const { engineIdentity, requireMailEntitlement } = await import("@repo/platform/engine/modules/managed-mail/service");
  const owner = await seedOwner(), other = await seedOwner();
  const org = owner.orgId;
  const until = new Date(Date.now() + 86_400_000).toISOString();
  await db.update(schema.organization).set({ oblienNamespace: "compute-" + org }).where(eq(schema.organization.id, org));
  const period = { periodStart: new Date(Date.now() - 60000).toISOString(), periodEnd: until };
  h.provider.getSubscription.mockImplementation(async ns => ({ namespace: ns,
    subscription: ns === "compute-" + org ? { tierId: "enterprise", status: "active", ...period } : null }));
  h.provider.getEntitlement.mockResolvedValue({ namespace: "compute-" + org, tierId: "enterprise", status: "active", ...period });
  const shared = {
    serverId: "shared-host", shared: true, placement: "standard" as const, origin: "https://pool.test",
    token: "test-token", hostname: "mail.grant-pool.test", webmailUrl: "https://mail.grant-pool.test", prepare: false,
  };
  const privateHost = { ...shared, serverId: "private-host", shared: false, placement: "dedicated" as const,
    origin: "https://private.test", hostname: "mail.private.test", webmailUrl: "https://mail.private.test", mailboxStorageMB: 102400 };
  const sharedId = "managed-mail-" + crypto.randomUUID();
  await repos.managedMail.claim({ id: sharedId, organizationId: org, placement: "standard", shared: true,
    engine: engineIdentity(shared), hostname: shared.hostname });
  h.engines = JSON.stringify([shared]);
  h.grants = JSON.stringify({ [org]: { plan: "business", dedicated: true, until } });
  const read = async (id?: string) => (await call(owner, "/managed" + (id ? "/services/" + id : ""))).json();
  expect(await read()).toMatchObject({ plan: "included", service: { id: sharedId }, reservedGrant: { plan: "business" },
    accountPlans: { mailboxes: "included", mailboxServiceId: sharedId },
    reservedHostingAvailable: false, limits: { mailboxes: 1, domains: 1, storageMB: 1024, recipients: 500 } });
  const activate = () => call(owner, "/managed", { placement: "dedicated" });
  expect((await activate()).status).toBe(503);
  expect((await requireMailEntitlement(org, sharedId)).plan).toBe("included");

  h.engines = JSON.stringify([shared, privateHost]);
  vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
    expect(url.origin).toBe(privateHost.origin);
    if (url.pathname.endsWith("/status")) return Response.json({ serverId: privateHost.serverId,
      domain: "private.test", finishedAt: 1, engine: { running: true, flavor: "container" },
      webmail: { projectId: "app", installed: true, serverId: privateHost.serverId, url: privateHost.webmailUrl } });
    if (url.pathname.endsWith("/domains")) return Response.json({ domains: [{ domain: "private.test" }] });
    if (url.pathname.endsWith("/webmail/hosting")) return Response.json({ bound: true, apiRelay: true });
    if (url.pathname.endsWith("/webmail/login-route")) return Response.json({ url: privateHost.webmailUrl });
    throw Error("Unexpected worker request");
  }));
  expect(await read()).toMatchObject({ reservedHostingAvailable: true });
  const activated = await Promise.all([activate(), activate()]);
  expect(activated.map(r => r.status)).toEqual([200, 200]);
  const [a, b] = await Promise.all(activated.map(r => r.json()));
  expect(a.id).toBe(b.id);
  expect(a.id).not.toBe(sharedId);
  expect(await read(a.id)).toMatchObject({ plan: "business", product: "dedicated",
    accountPlans: { mailboxes: "included", mailboxServiceId: sharedId }, reservedGrant: { plan: "business", serviceId: a.id },
    service: { id: a.id, hostname: privateHost.hostname }, limits: { storageMB: 102400, mailboxes: null } });
  expect(await read(sharedId)).toMatchObject({ plan: "included", service: { id: sharedId, hostname: shared.hostname },
    limits: { domains: 1, mailboxes: 1, storageMB: 1024 } });
  expect((await read()).services).toHaveLength(2);
  // Listing plans must still work when the default inbox worker is offline.
  h.engines = JSON.stringify([privateHost]);
  const plans = await (await call(owner, "/managed/plans")).json();
  expect(plans).toMatchObject({ service: null, accountPlans: { mailboxes: "included", mailboxServiceId: sharedId },
    services: [{ id: sharedId }, { id: a.id }], reservedGrant: { plan: "business", serviceId: a.id } });
  h.engines = JSON.stringify([shared, privateHost]);
  h.grants = JSON.stringify({ [org]: [{ plan: "solo", until }, { plan: "business", dedicated: true, until }] });
  expect((await read(sharedId)).mailboxPlan).toBe("solo");
  expect((await read(a.id)).mailboxPlan).toBe("business");
  expect((await call(other, "/managed/services/" + a.id)).status).toBe(404);
  h.grants = "{}";
  expect(await read(a.id)).toMatchObject({ plan: null, service: { id: a.id } });
  await expect(requireMailEntitlement(org, a.id)).rejects.toMatchObject({ statusCode: 402 });
  expect((await requireMailEntitlement(org, sharedId)).plan).toBe("included");
  expect(h.vmCreate).not.toHaveBeenCalled();
});

it("rejects a new install on an existing VM and preserves previously reserved VM installations", async () => {
  const owner = await seedOwner(),
    other = await seedOwner();
  const org = owner.orgId;
  const workspace = await repos.cloudWorkspace.create({ organizationId: org, name: "Mail VM" });
  const server = (await repos.server.findByWorkspace(workspace.id, org))!;
  const grant = { plan: "solo", until: new Date(Date.now() + 60_000).toISOString() };
  h.grants = JSON.stringify({ [org]: grant, [other.orgId]: grant });
  const input = { placement: "dedicated", cloudServerId: server.id };
  const worker = {
    serverId: "worker-mail",
    origin: "https://dedicated.worker.test",
    token: "test-worker",
    hostname: "mail.private.example",
    placement: "dedicated",
    webmailUrl: "https://webmail.private.example",
    cloudServerId: server.id,
    prepare: true,
  };
  let waitingForDns = false;
  let installed = false;
  let observation: { active?: boolean; observationError?: string } = { active: true };
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith("/status"))
      return Response.json(
        installed
          ? {
              ...observation,
              serverId: worker.serverId,
              domain: "private.example",
              finishedAt: 1,
              engine: { running: true, flavor: "container" },
              webmail: { installed: true, projectId: "webmail", url: worker.webmailUrl, serverId: worker.serverId },
            }
          : {
              serverId: worker.serverId,
              active: false,
              ...(waitingForDns && { domain: "private.example", dnsRecords: {}, resumeStep: 7 }),
            },
      );
    if (url.pathname.endsWith("/dns-scan"))
      return Response.json({
        checks: [
          { key: "mx", status: "pass" },
          { key: "dkim", status: "pass" },
          { key: "ptr", status: "fail" },
        ],
      });
    if (url.pathname.endsWith("/dns-ack")) return Response.json({ ok: true });
    if (url.pathname.endsWith("/scan"))
      return Response.json({ iredmailInstalled: false, hasState: false });
    if (url.pathname.endsWith("/setup")) {
      expect(JSON.parse(String(init.body))).toMatchObject({
        serverId: worker.serverId,
        config: { compose: true },
        outboundDelivery: "relay",
        startStep: waitingForDns ? 7 : 1,
      });
      installed = waitingForDns;
      waitingForDns = true;
      return new Response("data: done\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.pathname.endsWith("/domains"))
      return Response.json({ domains: [{ domain: "private.example" }] });
    if (url.pathname.endsWith("/webmail/hosting")) {
      expect(JSON.parse(String(init.body))).toEqual({
        namespace: sendingNamespace(org),
        dedicated: true,
        imapHost: worker.hostname,
      });
      return Response.json({ bound: true, apiRelay: true });
    }
    if (url.pathname.endsWith("/relay")) return Response.json({});
    throw new Error("Unexpected worker operation");
  });
  vi.stubGlobal("fetch", fetch);
  const { warmMailFleet } = await import("@repo/platform/engine/modules/managed-mail/fleet");
  h.engines = JSON.stringify([worker]);
  await warmMailFleet();
  expect(fetch).not.toHaveBeenCalled();
  expect([403, 404]).toContain((await call(other, "/managed", input)).status);
  h.engines = "[]";
  expect((await call(owner, "/managed", input)).status).toBe(409);
  await db.insert(schema.managedMailService).values({
    id: "managed-mail-legacy-first",
    organizationId: org,
    cloudServerId: server.id,
    placement: "dedicated",
    provisioning: true,
  });
  const request = await call(owner, "/managed", input);
  expect(request.status).toBe(200);
  const first = await request.json();
  const cancel = (actor: Owner, id: string) =>
    app.request("/api/mail/managed/" + id + "/reservation", {
      method: "DELETE",
      headers: { ...actor.auth, "X-Organization-Id": actor.orgId },
    });
  expect((await cancel(other, first.id)).status).toBe(404);
  expect((await cancel(owner, first.id)).status).toBe(200);
  await db.insert(schema.managedMailService).values({
    id: "managed-mail-legacy-second",
    organizationId: org,
    cloudServerId: server.id,
    placement: "dedicated",
    provisioning: true,
  });
  const pending = await (await call(owner, "/managed", input)).json();
  expect(pending).toMatchObject({ cloudServerId: server.id, provisioning: "network" });
  expect(await (await call(owner, "/managed", input)).json()).toEqual(pending);
  expect((await call(owner, "/managed", { placement: "dedicated" })).status).toBe(409);
  expect((await call(owner, "/admin/" + pending.id + "/domains")).status).toBe(409);
  await warmMailFleet();
  expect(fetch).not.toHaveBeenCalled();
  h.engines = JSON.stringify([worker]);
  await warmMailFleet();
  await warmMailFleet();
  expect(fetch.mock.calls.some(([url]) => url.pathname.endsWith("/dns-ack"))).toBe(true);
  expect(fetch.mock.calls.some(([url]) => url.pathname.endsWith("/ptr-ack"))).toBe(false);
  observation = { observationError: "worker unavailable" };
  await warmMailFleet();
  expect(fetch.mock.calls.some(([url]) => url.pathname.endsWith("/webmail/hosting"))).toBe(false);
  expect((await (await call(owner, "/managed")).json()).service.provisioning).toBe("install");
  observation = { active: false };
  await warmMailFleet();
  const { service } = await (await call(owner, "/managed")).json();
  expect(service).toMatchObject({
    id: pending.id,
    cloudServerId: server.id,
    hostname: worker.hostname,
  });
  expect(service.provisioning).toBeUndefined();
  const count = fetch.mock.calls.length;
  await warmMailFleet();
  expect(fetch).toHaveBeenCalledTimes(count);
  expect((await cancel(owner, pending.id)).status).toBe(409);
  expect(h.provider.createCheckout).not.toHaveBeenCalled();
  await db
    .update(schema.cloudWorkspace)
    .set({ deletionInProgress: new Date() })
    .where(eq(schema.cloudWorkspace.id, workspace.id));
  expect((await call(owner, "/managed")).status).toBe(409);
  expect((await call(owner, "/admin/" + pending.id + "/domains")).status).toBe(409);
  expect(fetch).toHaveBeenCalledTimes(count);
});

it("keeps sending checkout open while closing new hosted orders and activation", async () => {
  const owner = await seedOwner();
  h.hostedEnrollmentEnabled = false;
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    hostedEnrollmentEnabled: false, checkoutEnabled: true, hostingAvailable: false,
  });
  const checkout = (body: object) => call(owner, "/managed/checkout", body);
  expect((await checkout({ plan: "team" })).status).toBe(503);
  expect((await checkout({
    product: "dedicated", plan: "team", storageGB: 200, purchaseId: crypto.randomUUID(),
    expectedMonthlyCents: 3400,
  })).status).toBe(503);
  expect((await call(owner, "/managed", { placement: "standard" })).status).toBe(503);
  expect(h.provider.createCheckout).not.toHaveBeenCalled();
  expect(await repos.managedMail.orders(owner.orgId)).toHaveLength(0);
  h.provider.createCheckout.mockResolvedValue({ checkoutId: "sending", url: "https://checkout.example.test" });
  expect((await checkout({ plan: "team", product: "sending" })).status).toBe(200);
  expect(h.provider.createCheckout).toHaveBeenCalledTimes(1);
});

it("admits only the listed workspace to paid dedicated checkout during a closed rollout", async () => {
  const pilot = await seedOwner();
  const other = await seedOwner();
  h.hostedEnrollmentEnabled = false;
  h.dedicatedPilotOrgs = "org_unrelated, " + pilot.orgId;
  h.provider.createCheckout.mockResolvedValue({ checkoutId: "pilot", url: "https://checkout.example.test" });
  const order = { product: "dedicated", plan: "business", storageGB: 100, purchaseId: crypto.randomUUID(), expectedMonthlyCents: 3900 };
  expect(await (await call(pilot, "/managed")).json()).toMatchObject({ hostedEnrollmentEnabled: false, dedicatedEnrollmentEnabled: true });
  expect((await call(other, "/managed/checkout", order)).status).toBe(503);
  expect((await call(pilot, "/managed/checkout", { plan: "business" })).status).toBe(503);
  expect((await call(pilot, "/managed/checkout", order)).status).toBe(200);
  expect(h.provider.createCheckout).toHaveBeenCalledTimes(1);
});

it("reports disabled checkout before any provider payment request", async () => {
  const owner = await seedOwner();
  h.billingEnabled = false;
  expect(await (await call(owner, "/managed")).json()).toMatchObject({ checkoutEnabled: false });
  expect(
    (await call(owner, "/managed/checkout", { product: "sending", plan: "solo" })).status,
  ).toBe(503);
  expect(h.provider.createCheckout).not.toHaveBeenCalled();
  expect(h.prepare).not.toHaveBeenCalled();
});

it.each(["tab", "desktop"])("keeps the original %s setup return on payment retries", async returnMode => {
  const owner = await seedOwner();
  const path = "/managed/checkout";
  const input = { plan: "team", product: "sending", returnMode };
  h.provider.createCheckout.mockResolvedValue({ checkoutId: "setup", url: "https://checkout.example.test" });
  h.provider.getCheckout.mockResolvedValue({ checkout: { status: "open" } });
  expect((await call(owner, path, { ...input, product: "mailboxes" })).status).toBe(400);
  expect((await call(owner, path, { ...input, returnMode: "https://example.test" })).status).toBe(400);
  expect(h.provider.createCheckout).not.toHaveBeenCalled();
  expect((await call(owner, path, input)).status).toBe(200);
  const first = h.provider.createCheckout.mock.calls[0][0];
  const back = new URL(first.successUrl);
  expect(back.pathname).toBe("/cloud-billing/return");
  expect(back.search).toBe(returnMode === "desktop" ? "?desktop=1" : "");
  expect(first.cancelUrl).toBe(back.href);
  expect((await call(owner, path, { plan: "team", product: "sending" })).status).toBe(200);
  expect(h.provider.createCheckout.mock.lastCall?.[0]).toMatchObject({
    successUrl: first.successUrl, cancelUrl: first.cancelUrl, idempotencyKey: first.idempotencyKey,
  });
});

it("sells the sender API at its own price, enforces its quota, and preserves compute inboxes", async () => {
  const owner = await seedOwner();
  const namespace = sendingNamespace(owner.orgId);
  const purchase = (product: string) =>
    call(owner, "/managed/checkout", { plan: "scale", product });
  h.provider.createCheckout.mockResolvedValue({
    checkoutId: "api-scale",
    url: "https://checkout.example.test/api",
  });
  h.provider.getCheckout.mockResolvedValue({ checkout: { status: "open" } });
  expect((await purchase("sending")).status).toBe(200);
  const request = h.provider.createCheckout.mock.calls[0][0];
  expect(new URL(request.successUrl).pathname).toBe("/emails");
  expect(new URL(request.successUrl).searchParams.get("mailView")).toBe("sending");
  for (const url of [request.successUrl, request.cancelUrl]) {
    expect(new URL(url).searchParams.get("organizationId")).toBe(owner.orgId);
    expect(new URL(url).searchParams.get("mailProduct")).toBe("sending");
  }
  expect(request).toMatchObject({
    namespace,
    offer: { reference: "openship:mail:v1:sending:scale", unitAmount: 4000 },
    metadata: { openship_mail_product: "sending", openship_mail_plan: "scale" },
  });
  expect((await purchase("mailboxes")).status).toBe(409);
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    pendingPlan: "scale",
    pendingProduct: "sending",
  });
  expect((await purchase("sending")).status).toBe(200);
  expect(h.provider.createCheckout.mock.lastCall?.[0].idempotencyKey).toBe(request.idempotencyKey);

  const periodStart = new Date(Date.now() - 10_000).toISOString();
  const periodEnd = new Date(Date.now() + 86_400_000).toISOString();
  const subscription = { ...request, status: "active", periodStart, periodEnd };
  const computeSubscription = { tierId: "pro", status: "active", periodStart, periodEnd };
  let mailSubscription = subscription;
  h.provider.getSubscription.mockImplementation(async ns => ({ namespace: ns,
    subscription: ns === namespace ? mailSubscription : computeSubscription }));
  h.provider.getEntitlement.mockImplementation(async (ns: string) => ({
    namespace: ns,
    billingMode: ns === namespace ? "service" : "payg",
    tierId: ns === namespace ? "reseller" : "pro",
    status: "active",
    periodStart,
    periodEnd,
    computeCovered: ns !== namespace,
    serviceCovered: ns === namespace,
    servicePaidThrough: periodEnd,
  }));
  const active = await (await call(owner, "/managed")).json();
  expect(active).toMatchObject({
    product: "sending",
    mailboxPlan: null,
    plan: "scale",
    limits: { recipients: 200000, mailboxes: 0 },
  });
  expect(active.pendingPlan).toBeUndefined();
  expect((await call(owner, "/managed", { placement: "standard" })).status).toBe(402);
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 4 });
  h.mail.domains.get.mockResolvedValue({ id: "sender", state: "ready", domain: "example.test" });
  const issued = await (await call(owner, "/sending/domains/sender/key", {})).json();
  expect(issued).toEqual({ id: expect.stringMatching(/^pat_/), key: expect.stringMatching(/^opsh_pat_/) });
  expect(h.mail.keys.create).not.toHaveBeenCalled();
  const legacy = { id: "key", name: "Openship Mail · example.test", prefix: "test", domainId: "sender", createdAt: "2026-11-25T12:00:00Z", lastUsedAt: null };
  h.mail.keys.list.mockResolvedValue({ data: [legacy, { ...legacy, id: "worker", name: "Hosted webmail · example.test" }], nextCursor: null });
  expect(await (await call(owner, "/sending/keys")).json()).toEqual({ data: [
    { id: issued.id, name: "OpenShip Mail · example.test", prefix: issued.key.slice(0, PAT_PREFIX.length + 6), domainId: "sender", createdAt: expect.any(String), lastUsedAt: null },
    { ...legacy, legacy: true },
  ] });
  expect((await call(owner, "/sending/keys/worker", undefined, "DELETE")).status).toBe(404);
  expect(h.mail.keys.revoke).not.toHaveBeenCalled();
  expect((await call(owner, "/sending/keys/key", undefined, "DELETE")).status).toBe(200);
  expect(h.mail.keys.revoke).toHaveBeenCalledExactlyOnceWith(namespace, "key");
  expect(h.mail.keys.list).toHaveBeenCalledWith(namespace, expect.objectContaining({ limit: 100 }));
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledWith(
    namespace,
    expect.objectContaining({ period: 200000, daily: 20000, domains: 1000 }),
  );
  await db
    .update(schema.organization)
    .set({ oblienNamespace: "compute-" + owner.orgId })
    .where(eq(schema.organization.id, owner.orgId));
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    product: "sending",
    plan: "scale",
    mailboxPlan: "included",
    accountPlans: { sending: "scale", mailboxes: "included" },
    limits: { mailboxes: 25, recipients: 200000 },
  });
  mailSubscription = { ...subscription, status: "canceled" };
  h.provider.getCheckout.mockResolvedValue({ checkout: { status: "complete", fulfilled: true } });
  const canceled = await (await call(owner, "/managed")).json();
  expect(canceled).toMatchObject({
    plan: "included",
    mailboxPlan: "included",
    hasBillingAccount: true,
  });
  expect(canceled.pendingPlan).toBeUndefined();
  mailSubscription = { ...subscription, metadata: { ...request.metadata, openship_mail_product: "mailboxes" } };
  await expect(paidEmailPlan(owner.orgId)).rejects.toThrow("does not match");
});

it("an API-only grant authorizes sending independently of hosted mailbox capacity", async () => {
  const owner = await seedOwner();
  h.grants = JSON.stringify({
    [owner.orgId]: {
      plan: "team",
      sendingOnly: true,
      until: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  const summary = await (await call(owner, "/managed")).json();
  expect(summary).toMatchObject({
    plan: "team",
    mailboxPlan: null,
    sendingConfigured: false,
    service: null,
    limits: { mailboxes: 0, storageMB: 0, recipients: 25000 },
  });
  expect((await call(owner, "/managed", { placement: "standard" })).status).toBe(402);
  const ns = sendingNamespace(owner.orgId);
  h.mail.tenants.ensure.mockResolvedValue({ namespace: "provider-namespace-id", holds: [] });
  h.namespaces.get.mockResolvedValue({ data: { slug: ns, id: "provider-namespace-id" } });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  h.mail.domains.list.mockResolvedValue({ data: [], nextCursor: null });
  const longDomain = Array(4).fill("a".repeat(61)).join(".");
  expect((await call(owner, "/sending/domains", { domain: longDomain })).status).toBe(400);
  expect(h.mail.domains.add).not.toHaveBeenCalled();
  expect(await repos.managedMail.senderByDomain(owner.orgId, longDomain)).toBeUndefined();
  const domain = "notify.customer.example";
  const sender = { id: "sender", domain };
  h.mail.domains.add.mockResolvedValue(sender);
  expect((await call(owner, "/sending/domains", { domain: domain.toUpperCase() })).status).toBe(200);
  expect(h.mail.domains.add).toHaveBeenCalledWith(ns, { domain, returnPath: "openship-bounce.notify.customer.example" });
  h.mail.domains.list.mockResolvedValue({ data: [sender], nextCursor: null });
  h.mail.domains.get.mockResolvedValue(sender);
  expect((await call(owner, "/sending/domains", { domain })).status).toBe(200);
  expect(h.mail.domains.add).toHaveBeenCalledTimes(1);
  expect(h.mail.domains.remove).not.toHaveBeenCalled();
  expect(await (await call(owner, "/managed")).json()).toMatchObject({ sendingConfigured: true });
  h.grants = "{}";
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    plan: null,
    sendingConfigured: true,
  });
  expect(h.mail.tenants.updatePolicy).toHaveBeenCalledWith(
    ns,
    expect.objectContaining({ period: 25000 }),
  );
});

it.each(["slug", "id"] as const)("rejects an inconsistent provider namespace %s before applying a mail policy", async (field) => {
  const owner = await seedOwner();
  const slug = sendingNamespace(owner.orgId);
  h.grants = JSON.stringify({ [owner.orgId]: { plan: "team", until: new Date(Date.now() + 60_000).toISOString() } });
  h.mail.tenants.ensure.mockResolvedValue({ namespace: "provider-namespace-id", holds: [] });
  h.namespaces.get.mockResolvedValue({ data: { slug, id: "provider-namespace-id", [field]: "other-namespace" } });
  expect((await call(owner, "/sending/domains", { domain: "customer.example" })).status).toBe(502);
  expect(h.namespaces.get).toHaveBeenCalledWith(slug);
  expect(h.mail.tenants.getPolicy).not.toHaveBeenCalled();
  expect(h.mail.domains.add).not.toHaveBeenCalled();
});

it.each(["legacy-config", "worker-only", "operator-dns"])("provisions dedicated mail with %s and keeps shared inboxes", async mode => {
  const owner = await seedOwner(),
    other = await seedOwner();
  const org = owner.orgId;
  const periodStart = new Date(Date.now() - 60000).toISOString();
  const periodEnd = new Date(Date.now() + 86400000).toISOString();
  h.grants = JSON.stringify({ [org]: { plan: "solo", until: periodEnd } });
  const shared = {
    serverId: "shared",
    origin: "https://shared.test",
    hostname: "mail.shared.test",
    shared: true,
    placement: "standard" as const,
    prepare: false,
    token: "test",
    webmailUrl: "https://webmail.shared.test",
  };
  const { engineIdentity } = await import("@repo/platform/engine/modules/managed-mail/service");
  await repos.managedMail.claim({
    organizationId: org,
    id: "managed-mail-shared-control-" + mode,
    engine: engineIdentity(shared),
    hostname: shared.hostname,
    shared: true,
    placement: "standard",
  });
  h.engines = JSON.stringify([shared]);
  const purchase = {
    product: "dedicated",
    plan: "team",
    storageGB: 200,
    purchaseId: crypto.randomUUID(),
    expectedMonthlyCents: 3400,
  };
  h.provider.createCheckout.mockResolvedValue({
    checkoutId: "dedicated-session",
    url: "https://checkout.stripe.com/example",
  });
  h.provider.getCheckout.mockResolvedValue({ checkout: { status: "open" } });
  expect(
    (await call(owner, "/managed/checkout", { ...purchase, expectedMonthlyCents: 2900 })).status,
  ).toBe(409);
  expect(h.provider.createCheckout).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++)
    expect((await call(owner, "/managed/checkout", purchase)).status).toBe(200);
  const [row] = await repos.managedMail.orders(org);
  // A pending order from before customer Apps already has a worker-local Webmail.
  expect(row?.order?.webmailOwner).toBe("customer");
  if (mode !== "operator-dns")
    await repos.managedMail.updateOrder(org, row!.id, { order: { ...row!.order!, webmailOwner: undefined } });
  const checkout = h.provider.createCheckout.mock.calls[0]![0];
  for (const value of [checkout.successUrl, checkout.cancelUrl]) {
    const back = new URL(value);
    expect(back.pathname).toBe("/emails");
    expect(back.searchParams.get("organizationId")).toBe(org);
    expect(back.searchParams.get("serviceId")).toBe(row!.id);
  }
  expect(checkout).toMatchObject({
    namespace: row!.billingNamespace,
    idempotencyKey: row!.id,
    offer: {
      billingMode: "monthly",
      unitAmount: 3400,
      capacity: { diskGb: 225, workspaces: 1 },
      credits: 0,
    },
  });
  expect(await repos.managedMail.orders(org)).toHaveLength(1);
  expect(h.provider.createCheckout.mock.calls[1]![0].idempotencyKey).toBe(checkout.idempotencyKey);
  const selected = "/managed/services/" + row!.id;
  expect((await call(other, selected)).status).toBe(404);
  expect((await call(other, selected + "/cancel", {})).status).toBe(404);
  expect((await (await call(owner, selected)).json()).service.provisioning).toBe("payment");
  const { warmMailFleet } = await import("@repo/platform/engine/modules/managed-mail/fleet");
  await warmMailFleet();
  expect(h.vmCreate).not.toHaveBeenCalled();
  const subscription = {
    status: "active",
    billingInterval: "monthly",
    periodStart,
    periodEnd,
    ...checkout,
  };
  h.provider.getSubscription.mockResolvedValue({
    subscription: {
      ...subscription,
      metadata: { ...checkout.metadata, openship_organization: other.orgId },
    },
  });
  await warmMailFleet();
  expect(h.vmCreate).not.toHaveBeenCalled();
  h.provider.getSubscription.mockResolvedValue({ subscription });
  const entitlement = {
    namespace: row!.billingNamespace,
    tierId: "capacity",
    status: "active",
    billingMode: "monthly",
    computeCovered: true,
    periodStart,
    periodEnd,
    capacity: {
      namespace: row!.billingNamespace,
      provider: "stripe",
      billingMode: "monthly",
      computeCovered: true,
      periodStart,
      periodEnd,
      capacity: checkout.offer.capacity,
    },
  } as const;
  h.provider.getEntitlement.mockResolvedValue(entitlement);
  if (mode === "operator-dns") {
    // Existing address-first installations retain their operator-managed technical domain.
    await repos.managedMail.updateOrder(org, row!.id, { order: { ...row!.order!, webmailAddress: { mode: "free", domain: "legacy-webmail" } } });
  }
  const vm = { id: "vm-" + mode, namespace: row!.billingNamespace, slug: row!.billingNamespace };
  h.vmCreate.mockResolvedValue(vm);
  h.vmRead.mockResolvedValue(vm);
  let sshEnabled = false;
  const readSsh = vi.fn(async () => ({
    ssh_enabled: sshEnabled,
    connection: { user: "root", host: vm.id, bastion: "ssh.oblien.test" },
  }));
  const setKey = vi.fn();
  let runtimeEnabled = false;
  const enableRuntime = vi.fn(async () => {
    runtimeEnabled = true;
    return { enabled: true };
  });
  const fingerprint = "SHA256:" + "a".repeat(43);
  const issueSsh = vi.fn(async () => {
    expect(sshEnabled && runtimeEnabled).toBe(true);
    return { delegated: true, expires_at: new Date(Date.now() + 3600_000).toISOString(),
      ssh: { host: "ssh.oblien.test", username: vm.id, port: 22, password: "test-vm-ticket", host_key_fingerprint: fingerprint } };
  });
  const networkState = {
    supported: true, enabled: true, active: false, address: "2001:db8::123", revision: 1,
    tcp_ports: [8443], tcp_port_ranges: [{ start: 80, end: 81 }],
  };
  const firewall = vi.fn(async ({ public_tcp_ports }: { public_tcp_ports: number[] }) => {
    networkState.tcp_ports = public_tcp_ports;
    return { revision: ++networkState.revision };
  });
  const expose = vi.fn(async () => ({ ...networkState, active: true }))
    .mockRejectedValueOnce(new Error("Node firewall unavailable"));
  h.vmHandle.mockReturnValue({
    network: {
      getPublicIPv6: async () => ({ ...networkState }),
      getFirewall: async () => ({ revision: networkState.revision, private_ports: [22], public_tcp_ports: networkState.tcp_ports }),
      setFirewall: firewall,
      setPublicIPv6: expose,
    },
    apiAccess: { status: async () => ({ enabled: runtimeEnabled }), enable: enableRuntime },
    ssh: { status: readSsh, setKey, connection: issueSsh, enable: async ({path}: {path:string}) => {
      expect(runtimeEnabled).toBe(true);
      expect(path).toBe("gateway");
      sshEnabled = true;
    } },
  });
  h.fleet = JSON.stringify({
    origin: "https://worker.test",
    token: "fixture",
    sshPublicKey: "ssh-ed25519 Zml4dHVyZQ==",
    ...(mode !== "worker-only" && { domain: "fleet.test", dnsProvider: "cloudflare", dnsToken: "fixture", zoneId: "fixture" }),
    ...(mode === "operator-dns" && { provisionTechnicalDomains: true }),
  });
  let registered: object | undefined;
  let denyEnrollment = mode === "operator-dns";
  let installed = false;
  let acknowledged = false;
  const domain = mode + ".example";
  const registeredId = "worker-new-mail-" + mode;
  let webmailServerId = "another-worker";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname === "/api/system/servers") {
        if (!init.body) return Response.json(registered ? [registered] : []);
        if (denyEnrollment) return new Response(null, { status: 403 });
        const server = JSON.parse(String(init.body));
        expect(server).toMatchObject({
          name: row!.id,
          sshHost: "ssh.oblien.test", sshPort: 22, sshUser: vm.id, sshHostFingerprint: fingerprint,
          sshAuthMethod: "password", sshPassword: "test-vm-ticket",
        });
        registered = { name: row!.id, sshHost: server.sshHost, sshUser: server.sshUser, sshPort: server.sshPort,
          sshAuthMethod: server.sshAuthMethod, sshJumpHost: null, id: registeredId };
        return Response.json(registered);
      }
      if (url.pathname === "/api/system/servers/" + registeredId && init.method === "PATCH") {
        expect(JSON.parse(String(init.body))).toMatchObject({ sshUser: vm.id, sshHostFingerprint: fingerprint, sshPassword: "test-vm-ticket" });
        return Response.json(registered);
      }
      if (url.pathname.endsWith("/status"))
        return Response.json({
          serverId: registeredId,
          domain,
          ...(acknowledged && { dnsAcknowledged: true }),
          ...(installed
            ? {
                finishedAt: 1,
                engine: { running: true, flavor: "container" },
                webmail: {
                  installed: true,
                  projectId: "webmail",
                  serverId: webmailServerId,
                  url: "https://webmail." + domain,
                },
              }
            : {
                dnsRecords: {
                  dkim: {
                    type: "TXT",
                    name: "dkim._domainkey." + domain,
                    value: "v=DKIM1; p=fixture",
                  },
                },
              }),
        });
      if (url.pathname.endsWith("/dns-scan"))
        return Response.json({ checks: ["dkim", "mx"].map((key) => ({ key, status: "pass" })) });
      if (url.pathname.endsWith("/dns-ack")) {
        acknowledged = true;
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/setup")) {
        expect(JSON.parse(String(init.body))).toMatchObject({
          serverId: registeredId,
          config: { compose: true },
          outboundDelivery: "relay",
        });
        installed = true;
        return new Response("data: done\n\n", { headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.pathname.endsWith("/domains")) return Response.json({ domains: [{ domain }] });
      if (url.pathname === "/api/mail/admin/" + registeredId + "/stats") {
        expect(url.searchParams.getAll("excludeMailbox").sort()).toEqual(["openship@" + domain, "postmaster@" + domain]);
        expect(url.searchParams.has("excludeDomain")).toBe(false);
        expect(url.searchParams.get("inbox")).toBe("1");
        return Response.json({ mailboxes: { total: 0, active: 0 } });
      }
      if (url.pathname.endsWith("/webmail/hosting")) {
        expect(JSON.parse(String(init.body))).toMatchObject({ namespace: sendingNamespace(owner.orgId), dedicated: true });
        return Response.json({ bound: true, apiRelay: true });
      }
      if (url.pathname.endsWith("/relay")) return Response.json({});
      throw new Error("Unexpected worker operation");
    }),
  );
  await warmMailFleet();
  expect(expose).toHaveBeenCalledTimes(1);
  expect(h.dnsWrite).not.toHaveBeenCalled();
  expect(setKey).not.toHaveBeenCalled();
  await warmMailFleet();
  if (mode === "operator-dns") {
    expect(await (await call(owner, selected)).json()).toMatchObject({
      service: { webmailSetup: { runtime: { engine: "access_denied" } } },
      limits: { storageMB: 200 * 1024, mailboxes: null },
    });
    expect(h.dnsWrite).not.toHaveBeenCalled();
    denyEnrollment = false;
    await warmMailFleet();
    const enrolled = await repos.managedMail.service(org, row!.id);
    const technicalDomain = row!.id + ".fleet.test";
    expect(enrolled?.order?.worker).toEqual({ id: registeredId, origin: "https://worker.test", technicalDomain, sshExpiresAt: expect.any(String) });
    expect(enrolled?.order?.workerAccessDenied).toBeUndefined();
    expect(issueSsh).toHaveBeenLastCalledWith({ expires_in: 3600 });
    expect(setKey).not.toHaveBeenCalled();
    expect(enableRuntime).toHaveBeenCalledOnce();
    const { renewDedicatedWorkerAccess, dedicatedFleet } = await import("@repo/platform/engine/modules/managed-mail/dedicated-fleet");
    const before = new Date(Date.now() + 2 * 3600_000);
    expect((await repos.managedMail.workersDueForSshRenewal(before)).some(r => r.id === enrolled!.id)).toBe(true);
    const calls = issueSsh.mock.calls.length;
    await renewDedicatedWorkerAccess(enrolled!, dedicatedFleet()!, new Date());
    expect(issueSsh).toHaveBeenCalledTimes(calls);
    await renewDedicatedWorkerAccess(enrolled!, dedicatedFleet()!, before);
    expect(issueSsh).toHaveBeenCalledTimes(calls + 1);
    expect(issueSsh).toHaveBeenLastCalledWith({ expires_in: 3600 });
    const ticket = await issueSsh();
    issueSsh.mockResolvedValueOnce({ ...ticket, ssh: { ...ticket.ssh, username: "different-vm" } });
    await expect(renewDedicatedWorkerAccess(enrolled!, dedicatedFleet()!, before)).rejects.toThrow("dedicated VM");
    const worker = (await repos.managedMail.service(org, row!.id))!.order!.worker!;
    expect(worker.id).toBe(registeredId);
    expect(JSON.stringify(worker)).not.toContain(ticket.ssh.password);
    const host = "mail." + technicalDomain;
    expect(h.dnsWrite.mock.calls.map(call => call[2])).toEqual([
      { type: "AAAA", name: host, content: networkState.address, proxied: false },
      { type: "MX", name: technicalDomain, content: host, priority: 10 },
    ]);
    const { enrolledMailEngine } = await import("@repo/platform/engine/modules/managed-mail/dedicated-fleet");
    expect(enrolledMailEngine(enrolled!)).toMatchObject({ hostname: host, providerVmId: vm.id });
    await repos.managedMail.recordWorkerSshExpiry(org, row!.id, vm.id, worker, new Date(Date.now() - 1000).toISOString());
    const expired = await repos.managedMail.service(org, row!.id);
    const engine = enrolledMailEngine(expired!)!;
    const { engineResponse } = await import("@repo/platform/engine/modules/managed-mail/engine-client");
    const beforeReconnect = issueSsh.mock.calls.length;
    await Promise.all([engineResponse(engine, "/status"), engineResponse(engine, "/status")]);
    expect(issueSsh).toHaveBeenCalledTimes(beforeReconnect + 1);
    const active = (await repos.managedMail.service(org, row!.id))!;
    const lease = Date.parse(active.order!.worker!.sshExpiresAt!);
    expect(lease).toBeGreaterThan(Date.now());

    // Reuse the engine that refreshed the expired ticket. Concurrent failures
    // refer to that same login, even if the replacement has a shorter lifetime.
    const transport = vi.mocked(fetch);
    const finalExpiry = new Date(lease + 60_000).toISOString();
    for (const expires_at of [new Date(lease - 60_000).toISOString(), finalExpiry]) {
      const calls = issueSsh.mock.calls.length;
      issueSsh.mockResolvedValueOnce({ ...ticket, expires_at });
      transport.mockResolvedValueOnce(Response.json({ code: "MAIL_SSH_DISCONNECTED" }, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ code: "MAIL_SSH_COOLDOWN" }, { status: 503 }));
      const reads = await Promise.all([engineResponse(engine, "/status"), engineResponse(engine, "/status")]);
      expect(reads.map(r => r.status)).toEqual([200, 200]);
      expect(issueSsh).toHaveBeenCalledTimes(calls + 1);
      expect((await repos.managedMail.service(org, row!.id))!.order!.worker!.sshExpiresAt).toBe(expires_at);
    }

    // An unchanged gateway login must not reset live worker connections or its circuit breaker.
    const callsBeforeCooldown = transport.mock.calls.length;
    issueSsh.mockResolvedValueOnce({ ...ticket, expires_at: finalExpiry });
    transport.mockResolvedValueOnce(Response.json({ code: "MAIL_SSH_COOLDOWN" }, { status: 503 }));
    await expect(engineResponse(engine, "/status")).rejects.toMatchObject({ statusCode: 502 });
    expect(transport).toHaveBeenCalledTimes(callsBeforeCooldown + 1);
    return;
  }
  const providerDns = (actor: Owner, action: string, stage: string, name = domain) =>
    call(actor, selected + "/inbox-domain/dns/" + action, { domain: name, stage, ...(action === "apply" && { planId: "review_1" }) });
  const aaaa = { type: "AAAA", name: "mail." + domain, content: networkState.address, proxied: false };
  h.dnsPlan.mockResolvedValue({ status: "none", records: [] });
  h.dnsApply.mockResolvedValue({ provisioned: true, records: [] });
  {
    expect(h.dnsPlan).not.toHaveBeenCalled();
    expect(h.dnsApply).not.toHaveBeenCalled();
    expect((await providerDns(other, "apply", "setup")).status).toBe(404);
    expect((await providerDns(owner, "apply", "receiving")).status).toBe(409);
    expect((await providerDns(owner, "plan", "setup")).status).toBe(200);
    const setupRecords = [
      { type: "TXT", name: "_openship-mail." + domain, content: "openship-mail=" + row!.id, append: true }, aaaa,
    ];
    expect(h.dnsPlan).toHaveBeenCalledWith(org, domain, setupRecords, expect.objectContaining({ userId: owner.userId }), undefined);
    expect(h.dnsApply).not.toHaveBeenCalled();
    expect((await providerDns(owner, "apply", "setup")).status).toBe(200);
    expect(h.dnsApply).toHaveBeenCalledExactlyOnceWith(org, domain, setupRecords, expect.objectContaining({ userId: owner.userId }), "review_1");
    expect((await (await call(owner, selected)).json()).service.customerDns).toEqual({ ipv6: networkState.address });
    const configure = (actor: Owner) => call(actor, selected + "/inbox-domain", { domain }, "PUT");
    expect((await configure(other)).status).toBe(404);
    h.proof.mockResolvedValue([]);
    expect((await configure(owner)).status).toBe(409);
    h.proof.mockResolvedValue([["openship-mail=" + row!.id]]);
    h.ipv6.mockResolvedValue(["2001:db8::1"]);
    const awaitingAddress = await configure(owner);
    expect(awaitingAddress.status).toBe(409);
    expect(await awaitingAddress.json()).toMatchObject({ code: "MAIL_DNS_ADDRESS_PENDING" });
    h.ipv6.mockResolvedValue(["2001:db8:0:0:0:0:0:123"]);
    expect((await configure(owner)).status).toBe(200);
    expect((await configure(owner)).status).toBe(200);
    expect(registered).toBeDefined();
    expect(installed).toBe(false);
    expect((await providerDns(owner, "apply", "setup")).status).toBe(409);
    expect((await providerDns(owner, "apply", "receiving")).status).toBe(409);
  }
  await warmMailFleet();
  await warmMailFleet();
  expect((await repos.managedMail.service(owner.orgId, row!.id))?.provisioning).toBe(true);
  webmailServerId = registeredId;
  await warmMailFleet();
  expect(h.vmCreate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      namespace: row!.billingNamespace,
      mode: "permanent",
      idempotency_key: row!.id,
      config: expect.objectContaining({ disk_size_mb: 225 * 1024 }),
    }),
  );
  expect(firewall).toHaveBeenCalledExactlyOnceWith({
    expected_revision: 1,
    private_ports: [22],
    public_tcp_ports: [8443, 25, 443, 465, 587, 993],
  });
  expect(expose).toHaveBeenCalledTimes(2);
  expect(expose).toHaveBeenLastCalledWith({ enabled: true, expected_revision: 2 });
  expect(h.dnsWrite).not.toHaveBeenCalled();
  {
    expect((await providerDns(owner, "apply", "receiving", "other.example")).status).toBe(409);
    expect((await providerDns(owner, "apply", "receiving")).status).toBe(200);
    expect(h.dnsApply).toHaveBeenLastCalledWith(org, domain, [
      aaaa, { type: "MX", name: domain, content: "mail." + domain, priority: 10 },
    ], expect.objectContaining({ userId: owner.userId }), "review_1");
    const admin = "/admin/" + row!.id;
    expect(await (await call(owner, admin + "/domains")).json()).toEqual({ domains: [{ domain }] });
    h.discoveryMx.mockResolvedValue([{ priority: 10, exchange: "mail." + domain }]);
    const scan = () => call(owner, admin + "/dns-scan?domain=" + domain).then(res => res.json());
    expect(await scan()).toMatchObject({ checks: [{ key: "mx", status: "pass" }, { key: "aaaa", status: "pass" }] });
    h.ipv6.mockResolvedValueOnce([networkState.address, "2001:db8::456"]);
    expect(await scan()).toMatchObject({ checks: [{ key: "mx", status: "pass" }, { key: "aaaa", status: "warn" }] });
    expect((await call(owner, admin + "/domains/" + domain, undefined, "DELETE")).status).toBe(409);
    expect((await call(owner, admin + "/mailboxes/postmaster@" + domain, undefined, "DELETE")).status).toBe(404);
    expect((await call(owner, admin + "/stats?inbox=1&excludeDomain=foreign.test&excludeMailbox=customer%40example.test")).status).toBe(200);
  }
  const dedicated = await (await call(owner, selected)).json();
  expect(dedicated).toMatchObject({
    plan: "team",
    product: "dedicated",
    service: { hostname: "mail." + domain, id: row!.id },
    limits: { storageMB: 200 * 1024, recipients: 25000, mailboxes: null },
  });
  const base = await (await call(owner, "/managed")).json();
  expect(base).toMatchObject({
    plan: "solo",
    service: { id: "managed-mail-shared-control-" + mode },
    limits: { recipients: 5000, mailboxes: 1 },
    sendingAllowance: 5000,
  });
  expect(base.services).toHaveLength(2);
  expect(await (await call(owner, "/managed/checkout", purchase)).json()).toEqual({
    url: checkout.successUrl,
  });
  // Exercise the same customer's next billing period through the normal service endpoint.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(Date.parse(periodEnd) + 1000));
    expect(await (await call(owner, selected)).json()).toMatchObject({ plan: null });

    const renewedPeriod = {
      periodStart: periodEnd,
      periodEnd: new Date(Date.parse(periodEnd) + 30 * 86400000).toISOString(),
    };
    h.provider.getSubscription.mockResolvedValue({ subscription: { ...subscription, ...renewedPeriod } });
    h.provider.getEntitlement.mockResolvedValue({
      ...entitlement, ...renewedPeriod, capacity: { ...entitlement.capacity, ...renewedPeriod },
    });
    expect(await (await call(owner, selected)).json()).toMatchObject({
      plan: "team", service: { id: row!.id }, limits: { recipients: 25000, storageMB: 200 * 1024 },
    });
    expect(h.vmCreate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
  h.provider.getSubscription.mockResolvedValue({
    subscription: { ...subscription, status: "canceled" },
  });
  expect(await (await call(owner, selected)).json()).toMatchObject({
    plan: null,
    service: { id: row!.id },
  });
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    limits: { recipients: 5000 },
  });
});

it("keeps a dedicated service reachable during a billing outage and only offers its own Webmail route", async () => {
  const owner = await seedOwner();
  h.provider.createCheckout.mockResolvedValue({ checkoutId: "session", url: "https://checkout.example.test" });
  expect((await call(owner, "/managed/checkout", {
    product: "dedicated", plan: "solo", storageGB: 100, expectedMonthlyCents: 2500,
    purchaseId: crypto.randomUUID(),
  })).status).toBe(200);
  const [order] = await repos.managedMail.orders(owner.orgId);
  const engine = {
    placement: "dedicated" as const, serverId: "worker", origin: "https://worker.example.test",
    providerVmId: "vm-" + order!.id, hostname: "mail." + order!.id + ".test",
    webmailUrl: "https://webmail." + order!.id + ".test", token: "test", prepare: false,
  };
  h.engines = JSON.stringify([engine]);
  const { engineIdentity } = await import("@repo/platform/engine/modules/managed-mail/service");
  await repos.managedMail.updateOrder(owner.orgId, order!.id, { orderState: "funded", cloudServerId: engine.providerVmId });
  await repos.managedMail.attachVm(order!.id, owner.orgId, engineIdentity(engine), engine.hostname);
  await repos.managedMail.finishProvisioning(order!.id, owner.orgId);
  h.provider.getSubscription.mockRejectedValue(new Error("Billing unavailable"));

  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    service: null, services: [{ id: order!.id, pendingCheckout: false }],
  });
  const selected = "/managed/services/" + order!.id;
  expect(await (await call(owner, selected)).json()).toMatchObject({
    billingUnavailable: true, service: { id: order!.id, webmailUrl: null },
  });
  const inboxDomain = "inbox.example.test";
  h.discoveryTxt.mockResolvedValue([["openship-mail=", order!.id]]);
  h.discoveryMx.mockResolvedValue([]);
  const worker = vi.fn(async (url: URL) => url.pathname.endsWith("/domains/" + inboxDomain)
    ? Response.json({ domain: { domain: inboxDomain, active: true } })
    : Response.json({ url: engine.webmailUrl, verifiedUrl: null }));
  vi.stubGlobal("fetch", worker);
  const lookup = () => app.request("/api/mail/discovery?domain=" + inboxDomain);
  expect((await lookup()).status).toBe(404);
  expect(worker).toHaveBeenCalledTimes(1);
  // Older worker-owned installations keep the operator-configured address during an outage.
  await repos.managedMail.updateOrder(owner.orgId, order!.id, {
    order: { ...order!.order!, webmailOwner: undefined },
  });
  expect(await (await call(owner, selected)).json()).toMatchObject({
    billingUnavailable: true, service: { id: order!.id, webmailUrl: engine.webmailUrl },
  });
  expect(await (await lookup()).json()).toEqual({ webmailUrl: engine.webmailUrl });
  expect((await call(await seedOwner(), selected)).status).toBe(404);
});

it("recovers an expired dedicated checkout and cancels only the selected pending order", async () => {
  const owner = await seedOwner();
  const buy = () =>
    call(owner, "/managed/checkout", {
      product: "dedicated",
      plan: "solo",
      storageGB: 100,
      expectedMonthlyCents: 2500,
      purchaseId: crypto.randomUUID(),
    });
  h.provider.createCheckout.mockResolvedValue({
    checkoutId: "first",
    url: "https://checkout.stripe.com/example",
  });
  expect((await buy()).status).toBe(200);
  const [first] = await repos.managedMail.orders(owner.orgId);
  h.provider.getCheckout.mockResolvedValue({ checkout: { status: "expired" } });
  h.provider.createCheckout.mockResolvedValue({
    checkoutId: "second",
    url: "https://checkout.stripe.com/example",
  });
  expect((await buy()).status).toBe(200);
  const [second] = await repos.managedMail.orders(owner.orgId);
  expect(second!.id).not.toBe(first!.id);
  h.provider.getCheckout.mockResolvedValue({ checkout: { status: "open" } });
  h.provider.cancelCheckout.mockResolvedValue({ checkout: { status: "expired" } });
  expect((await call(owner, "/managed/services/" + second!.id + "/cancel", {})).status).toBe(200);
  expect(await repos.managedMail.orders(owner.orgId)).toHaveLength(0);
  expect(h.vmCreate).not.toHaveBeenCalled();
});

it.each([["mailboxes", "mailboxes"], ["sending", "sending"], ["sending", "mailboxes"], ["dedicated", "dedicated"]] as const)(
  "changes the existing %s subscription to %s through a recoverable provider quote",
  async (product, nextProduct) => {
    const owner = await seedOwner(),
      outsider = await seedOwner();
    const org = owner.orgId;
    const periodStart = new Date(Date.now() - 86_400_000).toISOString();
    const periodEnd = new Date(Date.now() + 86_400_000).toISOString();
    h.provider.createCheckout.mockResolvedValue({
      checkoutId: "checkout",
      url: "https://checkout.stripe.com/test",
    });
    const initial = {
      product,
      plan: "solo",
      ...(product === "dedicated" && {
        storageGB: 100,
        expectedMonthlyCents: 2500,
        purchaseId: crypto.randomUUID(),
      }),
    };
    expect((await call(owner, "/managed/checkout", initial)).status).toBe(200);
    const checkout = h.provider.createCheckout.mock.calls[0]![0];
    const namespace = checkout.namespace;
    const oldOffer = checkout.offer;
    let subscription = {
      ...checkout,
      tierId: "reseller",
      status: "active",
      periodStart,
      periodEnd,
    };
    h.provider.getSubscription.mockImplementation(async () => ({ subscription }));
    h.provider.getEntitlement.mockImplementation(async () => ({
      namespace,
      status: "active",
      periodStart,
      periodEnd,
      tierId: product === "dedicated" ? "capacity" : "reseller",
      serviceCovered: product !== "dedicated",
      servicePaidThrough: periodEnd,
      computeCovered: product === "dedicated",
      billingMode: subscription.offer.billingMode,
      capacity:
        product === "dedicated"
          ? {
              namespace,
              provider: "stripe",
              billingMode: "monthly",
              periodStart,
              periodEnd,
              computeCovered: true,
              capacity: subscription.offer.capacity,
            }
          : undefined,
    }));
    const [row] = await repos.managedMail.orders(org);
    const target = row?.id ?? "account";
    if (row) {
      await repos.managedMail.updateOrder(org, row.id, {
        orderState: "funded",
        cloudServerId: "vm-1",
      });
      await repos.managedMail.attachVm(row.id, org, "worker-id", "mail.example.test");
      await repos.managedMail.finishProvisioning(row.id, org);
      h.vmRead.mockResolvedValue({
        id: "vm-1",
        namespace,
        slug: namespace,
        resources: {
          cpus: row.order!.cpuCores,
          memory_mb: row.order!.memoryMB,
          disk_size_mb: row.order!.diskGB * 1024,
        },
      });
    }
    const path = "/managed/plans/" + target + "/change";
    const selected = {
      plan: "team",
      idempotencyKey: crypto.randomUUID(),
      ...(product !== nextProduct && { product: nextProduct }),
      ...(row && { storageGB: 200 }),
    };
    if (row) {
      h.engines = JSON.stringify([
        {
          providerVmId: "vm-1",
          serverId: "worker-id",
          placement: "dedicated",
          origin: "https://worker.test",
          hostname: "mail.example.test",
          webmailUrl: "https://webmail.example.test",
          token: "fixture",
          mailboxStorageMB: 100 * 1024,
        },
      ]);
      expect((await call(owner, path + "/preview", selected)).status).toBe(409);
      expect(h.provider.previewPlanChange).not.toHaveBeenCalled();
      h.engines = "[]";
    }
    h.provider.previewPlanChange.mockImplementation(async (_, request) => ({
      quote: {
        id: "quote",
        namespace,
        current: oldOffer,
        next: request.offer,
        direction: "upgrade",
        expiresAt: periodEnd,
        effectiveAt: periodStart,
        currency: "usd",
        unusedTimeCredit: 100,
        remainingTimeCharge: 200,
        amountDueNow: 100,
        nextInvoiceAmount: request.offer.unitAmount,
      },
    }));
    expect((await call(outsider, path + "/preview", selected)).status).toBe(404);
    if (product !== nextProduct) {
      h.hostedEnrollmentEnabled = false;
      expect((await call(owner, path + "/preview", selected)).status).toBe(503);
      expect(h.provider.previewPlanChange).not.toHaveBeenCalled();
      h.hostedEnrollmentEnabled = true;
    }
    const response = await call(owner, path + "/preview", selected);
    expect(response.status).toBe(200);
    const quote = await response.json();
    expect(quote).toMatchObject({
      id: "quote",
      amountDueNow: 100,
      allowances: {
        current: { recipients: 5000, recipientsPerMinute: 120 },
        next: { recipients: nextProduct === "mailboxes" ? 40000 : 25000, recipientsPerMinute: 240 },
      },
      ...(row ? { resize: { after: { diskMb: 225 * 1024 } } } : { resize: null }),
    });
    const { offer, metadata } = h.provider.previewPlanChange.mock.calls[0]![1];
    if (product !== nextProduct) {
      h.hostedEnrollmentEnabled = false;
      expect((await call(owner, path, { quoteId: "quote", confirmRestart: true })).status).toBe(503);
      expect(h.provider.changePlan).not.toHaveBeenCalled();
      h.hostedEnrollmentEnabled = true;
      expect(metadata.openship_mail_product).toBe("mailboxes");
      expect(quote.allowances.current.mailboxes).toBeUndefined();
      expect(quote.allowances.next).toMatchObject({ mailboxes: 5, storageGB: 25 });
      expect(await paidEmailPlan(org)).toMatchObject({ sendingOnly: true });
    }
    let change = {
      id: "change",
      quoteId: "quote",
      namespace,
      current: oldOffer,
      next: offer,
      status: "payment_pending",
      direction: "upgrade",
      effectiveAt: periodStart,
      amountDueNow: 100,
      currency: "usd",
      cancelable: true,
      appliedAt: null,
    };
    h.provider.changePlan
      .mockRejectedValueOnce(new Error("response lost"))
      .mockImplementation(async () => ({ change }));
    h.provider.getPlanChange.mockImplementation(async () => ({ change }));
    expect(
      (await call(owner, path, { quoteId: "someone_elses_quote", confirmRestart: true })).status,
    ).toBe(409);
    expect((await call(owner, path, { quoteId: "quote", confirmRestart: true })).status).toBe(500);
    const { reconcileMailChange } =
      await import("@repo/platform/engine/modules/managed-mail/plan-change");
    await reconcileMailChange(org, target);
    expect(h.provider.changePlan.mock.calls[0]).toEqual(h.provider.changePlan.mock.calls[1]);
    expect((await (await call(owner, path)).json()).change.status).toBe("payment_pending");
    expect(h.resize).not.toHaveBeenCalled();
    expect((await call(owner, path + "/preview", selected)).status).toBe(409);
    change = { ...change, status: "applied" };
    subscription = { ...subscription, offer, metadata };
    if (row) {
      const policy = {
        id: "namespace-id",
        slug: namespace,
        resource_limits: checkout.offer.resourceLimits,
      };
      h.namespaces.get.mockImplementation(async () => ({ data: policy }));
      h.namespaces.update.mockImplementation(async (_, { resource_limits }) => {
        policy.resource_limits = resource_limits;
        return { data: policy };
      });
      h.resize.mockImplementationOnce(async ({ restartCheckpoint }) => {
        await restartCheckpoint.save({
          wasRunning: true,
          containers: ["a".repeat(64)],
          processes: [],
        });
        throw new Error("restore interrupted");
      });
      await expect(reconcileMailChange(org, target)).rejects.toThrow("restore interrupted");
      expect((await repos.managedMail.service(org, target))?.order?.storageGB).toBe(100);
      h.resize.mockClear();
    } else {
      await repos.managedMail.updateAccount(org, { sendingEnabled: true });
      h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
      h.mail.tenants.getPolicy.mockResolvedValue({ revision: 41 });
    }
    await reconcileMailChange(org, target);
    await reconcileMailChange(org, target);
    expect(await (await call(owner, path + "/change")).json()).toMatchObject({
      pending: false,
      change: { status: "applied" },
    });
    if (row) {
      expect((await call(owner, "/managed/checkout", initial)).status).toBe(200);
      expect(h.namespaces.update).toHaveBeenCalledExactlyOnceWith("namespace-id", {
        resource_limits: expect.objectContaining({ max_disk_gb: 225, max_total_disk_gb: 225 }),
      });
      expect(h.resize).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          workspaceId: "vm-1",
          namespace,
          restartCheckpoint: expect.objectContaining({
            workloads: { wasRunning: true, containers: ["a".repeat(64)], processes: [] },
          }),
          resources: expect.objectContaining({ diskMb: 225 * 1024 }),
        }),
      );
      expect(await repos.managedMail.service(org, target)).toMatchObject({
        cloudServerId: "vm-1",
        order: { plan: "team", storageGB: 200 },
      });
      expect((await call(owner, path + "/preview", { ...selected, storageGB: 100 })).status).toBe(
        409,
      );
    } else {
      expect(await paidEmailPlan(org)).toMatchObject({
        plan: "team",
        sendingOnly: nextProduct === "sending",
      });
      expect(h.mail.tenants.updatePolicy).toHaveBeenCalledExactlyOnceWith(
        namespace,
        expect.objectContaining({ period: nextProduct === "mailboxes" ? 40000 : 25000, revision: 41 }),
      );
      expect(h.mail.keys.revoke).not.toHaveBeenCalled();
      h.provider.previewPlanChange.mockImplementationOnce(async (_, request) => ({
        quote: {
          id: "downgrade",
          namespace,
          current: offer,
          next: request.offer,
          direction: "downgrade",
          effectiveAt: periodEnd,
          expiresAt: periodEnd,
          amountDueNow: 0,
          unusedTimeCredit: 0,
          remainingTimeCharge: 0,
          nextInvoiceAmount: request.offer.unitAmount,
          currency: "usd",
        },
      }));
      expect(
        (
          await call(owner, path + "/preview", {
            plan: "solo",
            idempotencyKey: crypto.randomUUID(),
          })
        ).status,
      ).toBe(200);
      const downgrade = {
        ...change,
        id: "scheduled",
        quoteId: "downgrade",
        status: "scheduled",
        direction: "downgrade",
        current: offer,
        next: h.provider.previewPlanChange.mock.calls.at(-1)![1].offer,
      };
      h.provider.changePlan.mockResolvedValueOnce({ change: downgrade });
      h.provider.getPlanChange.mockResolvedValue({ change: downgrade });
      expect(
        await (await call(owner, path, { quoteId: "downgrade", confirmRestart: true })).json(),
      ).toMatchObject({ status: "scheduled" });
      await reconcileMailChange(org, target);
      expect((await paidEmailPlan(org))?.plan).toBe("team");
      h.provider.cancelPlanChange.mockResolvedValue({
        change: { ...downgrade, status: "canceled" },
      });
      expect((await call(owner, path + "/cancel", { changeId: "wrong" })).status).toBe(404);
      expect(
        await (await call(owner, path + "/cancel", { changeId: "scheduled" })).json(),
      ).toMatchObject({ status: "canceled" });
      expect((await repos.managedMail.account(org))?.change?.completed).toBe(true);
    }
    expect(h.vmCreate).not.toHaveBeenCalled();
    expect(h.provider.createCheckout).toHaveBeenCalledTimes(1);
  },
);

it.each(["legacy", "address-first", "address-with-engine-installing", "mail-first"])("installs the customer catalog App on the funded VM and preserves its routes (%s)", async sequence => {
  const early = sequence !== "legacy";
  const mailFirst = sequence === "mail-first";
  const owner = await seedOwner({ instanceAdmin: true });
  const { orgId } = owner;
  const { dedicatedOrderTerms, dedicatedOffer, dedicated } = await import("@repo/platform/engine/modules/managed-mail/dedicated");
  const { prepareCustomerWebmail, customerWebmailStatus } = await import("@repo/platform/engine/modules/managed-mail/customer-webmail");
  const { findBillingOwnerByNamespace } = await import("@repo/platform/engine/modules/billing/billing-namespace-owner");
  const builds = await import("@repo/platform/engine/modules/deployments/build.service");

  const id = "managed-mail-" + crypto.randomUUID();
  const namespace = "openship-mail-vm-" + id.slice(13);
  const vm = "vm-" + id;
  const host = "mail." + id + ".test";
  const row = await repos.managedMail.createOrder({ id, organizationId: orgId, placement: "dedicated",
    provisioning: true, cloudServerId: early ? undefined : vm, billingNamespace: namespace, orderState: early ? "checkout" : "funded",
    checkoutId: id, order: { ...dedicatedOrderTerms("business", 100), ...(early && { webmailOwner: "customer" as const }) } });
  const { warmMailFleet } = await import("@repo/platform/engine/modules/managed-mail/fleet");
  const worker = { origin: "https://worker.test", serverId: "worker-" + sequence, hostname: host, token: "test", providerVmId: vm,
    placement: "dedicated", prepare: true, webmailUrl: "https://legacy.test" };
  h.engines = JSON.stringify([worker]);
  let occupied = true;
  let additionalDomain = false;
  const senderId = "studio-sender";
  const { cloudRuntimeTarget } = await import("@repo/core");
  const apiOrigin = new URL(cloudRuntimeTarget.api).origin;
  let relay: { apiOrigin: string; namespace: string; keyId: string; relayKeyId: string } | null = null;
  const bind = vi.fn(async (init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    expect(body.customerProjectId).toBeTruthy();
    expect(new Headers(init.headers).get("x-openship-webmail-project")).toBe(body.customerProjectId);
    return Response.json({ bound: true, apiRelay: true });
  });
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith("/status")) return Response.json({ serverId: worker.serverId, domain: host.slice(5),
      finishedAt: new Date().toISOString(), engine: { running: true, flavor: "container" } });
    if (url.pathname.endsWith("/domains")) return Response.json({ domains: [{ domain: occupied ? "other.test" : host.slice(5) }, ...(additionalDomain ? [{ domain: "second.example" }] : [])] });
    if (url.pathname.endsWith("/webmail/hosting")) return bind(init);
    if (mailFirst && url.pathname.endsWith("/domains/" + host.slice(5))) return Response.json({ domain: { domain: host.slice(5), active: true } });
    if (mailFirst && (url.pathname.endsWith("/webmail/sending/" + host.slice(5)) || url.pathname.endsWith("/smtp/sending/" + host.slice(5)))) {
      if (init.method === "PUT") {
        const { keyId, namespace, apiOrigin: source } = JSON.parse(String(init.body));
        expect(source).toBe(apiOrigin);
        relay = { keyId, namespace, apiOrigin, relayKeyId: keyId };
      }
      return Response.json({ apiRelay: true, relayOrigin: apiOrigin, sending:
        url.pathname.includes("/smtp/") || relay?.keyId !== (await repos.managedMail.service(orgId, id))?.order?.bootstrapRelayKeyId ? relay : null });
    }
    throw new Error("Unexpected worker operation: " + url.pathname);
  }));
  dedicated(row);
  const periodStart = new Date(Date.now() - 60_000).toISOString();
  const periodEnd = new Date(Date.now() + 3600_000).toISOString();
  const offer = dedicatedOffer(row);
  const subscription = { status: "active", tierId: "reseller", billingInterval: "monthly", periodStart, periodEnd, offer,
    metadata: { openship_product: "dedicated_mail", openship_organization: orgId, openship_mail_service: id, openship_namespace: namespace } };
  h.provider.getSubscription.mockImplementation(async ns => ({ namespace: ns, subscription: ns === namespace ? subscription : null }));
  h.provider.getEntitlement.mockResolvedValue({ namespace, tierId: "capacity", status: "active", billingMode: "monthly",
    computeCovered: true, periodStart, periodEnd, quota: { limit: null, used: 0 }, capacity: {
      namespace, provider: "stripe", billingMode: "monthly", computeCovered: true, periodStart, periodEnd, capacity: offer.capacity,
    } });
  const build = vi.spyOn(builds, "requestBuildAccess").mockImplementation(async (ctx, input) => {
    expect(ctx.organizationId).toBe(orgId);
    expect(input.deployTarget).toBe("cloud");
    const { buildServiceRouteDomains, ensureRouteDomainRecord } = await import("@repo/platform/engine/lib/routing-domains");
    const project = (await repos.project.findByIdInOrganization(input.projectId, ctx.organizationId))!;
    const [service] = await repos.service.listByProject(project.id);
    for (const route of buildServiceRouteDomains({ project, service: service!, runtimeName: "docker", usesManagedRouting: true, certificateManagement: "provider" })) {
      await ensureRouteDomainRecord({ projectId: project.id, route, domainByHostname: new Map() });
    }
    const deploymentId = "dep-" + crypto.randomUUID();
    await db.insert(schema.deployment).values({ id: deploymentId, organizationId: orgId, projectId: input.projectId, branch: "main", status: "ready" });
    await db.update(schema.project).set({ activeDeploymentId: deploymentId }).where(eq(schema.project.id, input.projectId));
    return { deployment_id: deploymentId } as Awaited<ReturnType<typeof builds.requestBuildAccess>>;
  });
  try {
    await initPlatform({ target: "cloud", runtime: "cloud" });
    const current = async () => (await repos.managedMail.service(orgId, id))!;
    let draftId: string | undefined;
    if (early) {
      const path = "/managed/services/" + id;
      expect(await (await call(owner, path)).json()).toMatchObject({
        plan: "business", service: { id, provisioning: "vm", webmailSetup: {} },
      });
      const address = { mode: "free", domain: "webmail-" + crypto.randomUUID().slice(0, 8) };
      if (!mailFirst) expect((await call(owner, path + "/webmail-address", address, "PUT")).status).toBe(200);
      expect((await current()).cloudServerId).toBeNull();
      await repos.managedMail.updateOrder(orgId, id, { cloudServerId: vm });
      if (sequence === "address-with-engine-installing") {
        const { engineIdentity } = await import("@repo/platform/engine/modules/managed-mail/service");
        expect(await repos.managedMail.attachVm(id, orgId, engineIdentity({ ...worker, placement: "dedicated" }), host)).toBe(true);
      }
      h.engines = "[]";
      await warmMailFleet();
      expect((await current()).order?.worker).toBeUndefined();
      h.engines = JSON.stringify([worker]);
      const openApp = () => call(owner, path + "/webmail-app", {}, "POST");
      if (mailFirst) {
        expect((await current()).order?.webmailProjectId).toBeUndefined();
        expect((await openApp()).status).toBe(409);
        const domain = host.slice(5);
        const sender = { id: senderId, domain, state: "pending_dns", records: [
          { type: "TXT", name: "_oblien-mail." + domain, value: "verify=claim" },
          ...["a", "b", "c"].map(key => ({ type: "CNAME", name: key + "._domainkey." + domain, value: key + ".dkim.amazonses.com" })),
        ] };
        h.mail.domains.get.mockResolvedValue(sender);
        h.mail.tenants.ensure.mockResolvedValue({ namespace: sendingNamespace(orgId), holds: [] });
        h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
        h.mail.domains.list.mockResolvedValue({ data: [], nextCursor: null });
        h.mail.domains.add.mockResolvedValue(sender);
        const connected = await call(owner, "/sending/domains?serviceId=" + id, { domain });
        expect(connected.status, await connected.text()).toBe(200);
        const draft = { domain, senderId, draft: true };
        expect((await call(owner, path + "/inbox-domain", { ...draft, domain: "other.test" }, "PUT")).status).toBe(404);
        expect((await call(owner, path + "/inbox-domain", draft, "PUT")).status).toBe(200);
        const row = await current();
        const ipv6 = "2001:db8::25";
        h.fleet = JSON.stringify({ origin: worker.origin, token: "fixture", sshPublicKey: "ssh-ed25519 Zml4dHVyZQ==" });
        await repos.managedMail.updateOrder(orgId, id, { order: { ...row.order!, worker: {
          id: worker.serverId, origin: worker.origin, customerDns: { ipv6 },
        } } });
        h.dnsPlan.mockResolvedValue({ status: "matched", records: [] });
        expect((await call(owner, path + "/inbox-domain/dns/plan", { domain, senderId, stage: "setup" })).status).toBe(200);
        expect(h.dnsPlan.mock.calls.at(-1)?.[2].map((r: { type: string }) => r.type)).toEqual(["TXT", "CNAME", "CNAME", "CNAME", "AAAA"]);
        const verify = () => call(owner, path + "/inbox-domain", { domain, senderId }, "PUT");
        h.mail.domains.list.mockResolvedValue({ data: [{ id: senderId, domain, ownership: "verified" }], nextCursor: null });
        const awaitingSending = await verify();
        expect(awaitingSending.status).toBe(409);
        expect(await awaitingSending.json()).toMatchObject({ code: "MAIL_DOMAIN_PENDING" });
        h.mail.domains.get.mockResolvedValue({ ...sender, state: "ready" });
        h.ipv6.mockResolvedValue([ipv6]);
        const verified = await verify();
        expect(verified.status, await verified.text()).toBe(200);
        expect(h.proof).not.toHaveBeenCalled();
        h.mail.tenants.ensure.mockResolvedValue({ namespace: sendingNamespace(orgId), holds: [] });
        h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
        expect((await openApp()).status).toBe(409);
        await warmMailFleet();
        expect((await current()).order?.readyMailHost).toBeUndefined();
        occupied = false;
        await warmMailFleet();
        expect((await current()).order?.readyMailHost).toBe(host);
        expect((await current()).order?.webmailProjectId).toBeUndefined();
        expect((await current()).order?.bootstrapRelayKeyId).toBeTruthy();
        expect(await (await call(owner, "/managed/" + id + "/sending/" + senderId + "?serviceId=" + id)).json()).toEqual({ configured: true });
        additionalDomain = true;
        const result = await openApp();
        expect(result.status, await result.clone().text()).toBe(200);
        const app = await result.json();
        expect(app.view).toBe("installer");
        expect(await (await openApp()).json()).toEqual(app);
        const other = await seedOwner({ instanceAdmin: true });
        expect((await call(other, path + "/webmail-app", {}, "POST")).ok).toBe(false);
      }
      draftId = (await current()).order?.webmailProjectId;
      expect(draftId).toBeTruthy();
      if (mailFirst) {
        const { dedicatedServiceForProject } = await import("@repo/platform/engine/modules/managed-mail/customer-webmail");
        expect(await dedicatedServiceForProject(orgId, draftId!)).toBe(id);
        expect(await dedicatedServiceForProject("unrelated-workspace", draftId!)).toBeUndefined();
        expect((await repos.service.listByProject(draftId!))[0]?.exposed).toBe(false);
        h.engines = "[]";
        // A lost catalog draft used to strand the funded order on /emails.
        await db.delete(schema.project).where(eq(schema.project.id, draftId!));
        expect((await openApp()).status).toBe(200);
        const restored = (await current()).order?.webmailProjectId;
        expect(restored).toBeTruthy();
        expect(restored).not.toBe(draftId);
        draftId = restored;
        const { setDraftWebmailRoute } = await import("@repo/platform/engine/modules/mail/webmail/webmail-install.service");
        const { webmailContext } = await import("@repo/platform/engine/modules/managed-mail/customer-webmail");
        const ctx = await webmailContext(orgId);
        const project = (await repos.project.findById(draftId!))!;
        const [webmail] = await repos.service.listByProject(project.id);
        const settings = await repos.project.getEnvMap(project.id, "production", webmail!.id);
        for (const key of ["SESSION_ENCRYPTION_KEY", "BRANDING_ADMIN_TOKEN", "OPENSHIP_SENDING_ADMIN_TOKEN"])
          expect(Boolean(settings[key])).toBe(true);
        const { getAppProjectSettings, updateAppProjectSettings } = await import("@repo/platform/engine/modules/apps/app-settings.service");
        const { values } = await getAppProjectSettings(ctx, project.id);
        expect(values).toContainEqual(expect.objectContaining({ key: "DEFAULT_IMAP_PORT", value: "993", set: true }));
        // Older dedicated customers may have a running Webmail deployment with no route.
        await builds.requestBuildAccess(ctx, { projectId: project.id, serverId: project.serverId!, deployTarget: "cloud", serviceDeploymentMode: "services" });
        const oldOrder = (await current()).order!;
        await updateAppProjectSettings(ctx, project.id, [{ service: webmail!.name, key: "DEFAULT_IMAP_HOST", value: "127.0.0.1" }]);
        await repos.managedMail.updateOrder(orgId, id, { order: { ...oldOrder, webmailDraft: true } });
        expect(await (await openApp()).json()).toEqual({ projectId: project.id, view: "installer" });
        expect((await getAppProjectSettings(ctx, project.id)).values).toContainEqual(expect.objectContaining({ key: "DEFAULT_IMAP_HOST", value: host }));
        const restoredSettings = await repos.project.getEnvMap(project.id, "production", webmail!.id);
        for (const key of ["SESSION_ENCRYPTION_KEY", "BRANDING_ADMIN_TOKEN", "OPENSHIP_SENDING_ADMIN_TOKEN"])
          expect(restoredSettings[key] === settings[key]).toBe(true);
        // Concurrent backend attempts can seed a scoped credential only once. Its value stays masked on read.
        const seed = (value: string) => updateAppProjectSettings(ctx, project.id, [
          { service: webmail!.name, key: "OPENSHIP_SENDING_KEY", value },
        ], { defaultsOnly: true });
        const attempts = await Promise.all([seed("fixture-first"), seed("fixture-second")]);
        expect(attempts.map(attempt => attempt.count).sort()).toEqual([0, 1]);
        expect((await getAppProjectSettings(ctx, project.id)).values).toContainEqual({
          service: "webmail", key: "OPENSHIP_SENDING_KEY", value: "", secret: true, set: true,
        });
        build.mockClear();
        await setDraftWebmailRoute(ctx, project, { mode: "free", domain: address.domain });
        await warmMailFleet();
        expect(build).not.toHaveBeenCalled();
        await builds.requestBuildAccess(ctx, { projectId: project.id, serverId: project.serverId!, deployTarget: "cloud", serviceDeploymentMode: "services" });
        expect(build).toHaveBeenCalledTimes(1);
        expect((await current()).order?.webmailProjectId).toBe(draftId);
        h.engines = JSON.stringify([worker]);

      }
      expect((await current()).hostname).toBe(mailFirst || sequence === "address-with-engine-installing" ? host : null);
      expect(await customerWebmailStatus(await current())).toMatchObject({ projectId: draftId, installed: true });
      expect((await repos.service.listByProject(draftId!))[0]?.domain).toBe(address.domain);
      expect(build).toHaveBeenCalledTimes(1);
    }
    await warmMailFleet();
    expect(build).toHaveBeenCalledTimes(early ? 1 : 0);
    occupied = false;
    await warmMailFleet();
    await warmMailFleet();
    expect(bind).toHaveBeenCalledOnce();
    const saved = await current();
    if (mailFirst) {
      expect(saved.order?.webmailDraft).toBeUndefined();
      expect(saved.order?.bootstrapRelayKeyId).toBeUndefined();
      expect(relay).toMatchObject({ namespace: sendingNamespace(orgId), apiOrigin });
      expect(await repos.personalAccessToken.listMailSendKeys(orgId)).toMatchObject([{ domainId: senderId }]);
    }
    expect(saved.provisioning).toBe(false);
    const projectId = saved.order!.webmailProjectId!;
    if (early) expect(projectId).toBe(draftId);
    const project = await repos.project.findByIdInOrganization(projectId, orgId);
    expect(project).toMatchObject({ isApp: true, appTemplateId: "webmail" });
    const binding = await repos.cloudDockerWorkspace.find({ ownerWorkspaceId: project!.workspaceId! }, orgId);
    expect(binding?.workspaceId).toBe(vm);
    expect(await findBillingOwnerByNamespace(namespace)).toEqual({ kind: "mail", organizationId: orgId });
    const services = await repos.service.listByProject(projectId);
    expect(services).toHaveLength(1);
    expect(services[0]?.advanced).toMatchObject({ extraHosts: { [host]: "host-gateway" } });
    const routes = await repos.domain.listByProject(projectId);
    expect(routes).toHaveLength(1);
    expect(routes[0]?.domainType).toBe("free");
    expect(await customerWebmailStatus(saved)).toMatchObject({ installed: true, verifiedUrl: "https://" + routes[0]!.hostname });
    await db.insert(schema.domain).values({ id: "domain-" + id, projectId, serviceId: services[0]!.id, domainType: "custom",
      hostname: "webmail.customer.example", verified: true, isPrimary: true, status: "active", sslStatus: "active" });
    await db.update(schema.domain).set({ isPrimary: false }).where(eq(schema.domain.id, routes[0]!.id));
    expect(await prepareCustomerWebmail(saved)).toBe(projectId);
    expect((await customerWebmailStatus(saved))?.verifiedUrl).toBe("https://webmail.customer.example");
    await db.delete(schema.project).where(eq(schema.project.id, projectId));
    expect(await prepareCustomerWebmail(await current())).toBeNull();
    expect(await customerWebmailStatus(await current())).toBeNull();
    expect((await current()).cloudServerId).toBe(vm);
    expect(build).toHaveBeenCalledTimes(early && !mailFirst ? 2 : 1);
    expect(h.vmCreate).not.toHaveBeenCalled();
  } finally {
    build.mockRestore();
    resetPlatform();
  }
});

it("saves a dedicated grant's webmail address before server enrollment and adopts only its funded VM", async () => {
  const owner = await seedOwner({ instanceAdmin: true });
  const other = await seedOwner({ instanceAdmin: true });
  const until = new Date(Date.now() + 86_400_000).toISOString();
  const grant = { plan: "business", dedicated: true, until };
  h.grants = JSON.stringify({ [owner.orgId]: grant });
  const path = "/managed/reservation/webmail-address";
  const start = () => call(owner, "/managed/reservation/inbox-setup", {}, "POST");
  const started = await (await start()).json();
  expect(started.serviceId).toBeTruthy();
  expect(await (await start()).json()).toEqual(started);
  expect((await call(other, "/managed/reservation/inbox-setup", {}, "POST")).status).toBe(409);
  const address = { mode: "custom", customDomain: "webmail.example.test" };
  const first = await call(owner, path, address, "PUT");
  expect(first.status).toBe(200);
  const { serviceId } = await first.json();
  expect(await (await call(owner, path, address, "PUT")).json()).toMatchObject({ serviceId });
  expect((await call(other, path, address, "PUT")).status).toBe(409);
  expect((await call(other, "/managed/services/" + serviceId + "/webmail-address", address, "PUT")).ok).toBe(false);
  const { provisionDedicatedOrder } = await import("@repo/platform/engine/modules/managed-mail/dedicated");
  const read = () => repos.managedMail.service(owner.orgId, serviceId);
  const reservation = (await read())!;
  const domain = "studio.example";
  const inboxPath = "/managed/services/" + serviceId + "/inbox-domain";
  expect((await call(other, inboxPath, { domain, draft: true }, "PUT")).ok).toBe(false);
  expect((await call(owner, inboxPath, { domain, draft: true }, "PUT")).ok).toBe(true);
  expect((await call(owner, inboxPath, { domain }, "PUT")).status).toBe(409);
  const { inboxDnsRecords } = await import("../../../src/modules/managed-mail/inbox-domain");
  expect(await inboxDnsRecords(owner.orgId, serviceId, { domain, stage: "setup" })).toEqual([
    { type: "TXT", name: "_openship-mail." + domain, content: "openship-mail=" + serviceId, append: true },
  ]);
  await provisionDedicatedOrder(owner.orgId, serviceId);
  expect((await read())?.cloudServerId).toBeNull();
  expect(await (await call(owner, "/managed/services/" + serviceId)).json()).toMatchObject({
    plan: "business", reservedGrant: { serviceId }, service: { id: serviceId, provisioning: "vm", webmailSetup: { address, inboxDomainDraft: domain, needsHostAssignment: true } },
  });
  const vm = { namespace: "openship-mail-vm-" + crypto.randomUUID(), id: "vm-" + serviceId, storageGB: 100 };
  h.grants = JSON.stringify({ [owner.orgId]: { ...grant, fundedVm: vm } });
  const entitlement = { namespace: vm.namespace, tierId: "capacity", status: "active", computeCovered: true, periodEnd: until,
    capacity: { namespace: vm.namespace, status: "active", billingMode: "monthly", computeCovered: true,
      provider: "wallet", capacity: { workspaces: 1, diskGb: 1000, vcpus: 8, memoryMb: 16384 } } };
  h.provider.getEntitlement.mockResolvedValueOnce({ ...entitlement, computeCovered: false }).mockResolvedValue(entitlement);
  await provisionDedicatedOrder(owner.orgId, serviceId);
  expect(h.vmRead).not.toHaveBeenCalled();
  const info = { id: vm.id, namespace: vm.namespace, resources: { cpus: 8, memory_mb: 16384, disk_size_mb: 1024000 } };
  h.vmRead.mockResolvedValueOnce({ ...info, namespace: "another-org" }).mockResolvedValue(info);
  await expect(provisionDedicatedOrder(owner.orgId, serviceId)).rejects.toThrow("could not be verified");
  expect((await read())?.cloudServerId).toBeNull();
  const previous = { id: crypto.randomUUID(), placement: "dedicated" as const, provisioning: true,
    order: reservation.order, billingNamespace: vm.namespace, orderState: "closed" as const };
  await repos.managedMail.createOrder({ ...previous, organizationId: other.orgId });
  await expect(provisionDedicatedOrder(owner.orgId, serviceId)).rejects.toThrow("another mail order");
  await db.delete(schema.managedMailService).where(eq(schema.managedMailService.id, previous.id));
  await repos.managedMail.createOrder({ ...previous, organizationId: owner.orgId });
  await provisionDedicatedOrder(owner.orgId, serviceId);
  expect(await read()).toMatchObject({ cloudServerId: vm.id, billingNamespace: reservation.billingNamespace,
    order: { webmailAddress: address, fundedVmNamespace: vm.namespace } });
  expect((await repos.managedMail.orderByNamespace(vm.namespace))?.id).toBe(previous.id);
  const workspace = await repos.cloudWorkspace.attachDedicatedMailVm(owner.orgId, serviceId, vm.id, "test-image");
  expect(workspace.namespace).toBe(vm.namespace);
  const { findBillingOwnerByNamespace } = await import("@repo/platform/engine/modules/billing/billing-namespace-owner");
  expect(await findBillingOwnerByNamespace(vm.namespace)).toEqual({ kind: "mail", organizationId: owner.orgId });
  const { syncOblienEntitlement } = await import("@repo/platform/engine/modules/billing/billing-oblien-quota");
  const sync = () => syncOblienEntitlement(owner.orgId, { syncResourceLimits: false, workspaceId: workspace.id });
  expect(await sync()).toMatchObject({ subscription: null, resourceLimits: { max_workspaces: 1, max_vcpus: 2 } });
  h.grants = "{}";
  await expect(sync()).rejects.toThrow("grant is inactive");
  expect(h.vmCreate).not.toHaveBeenCalled();
  expect(h.provider.createCheckout).not.toHaveBeenCalled();
});

it.each(["cloud", "linked"])("isolates Shared and Dedicated in one namespace through the %s control plane", async mode => {
  const owner = await seedOwner();
  const other = await seedOwner();
  const local = await seedOwner({ instanceAdmin: true });
  const localOther = await seedOwner({ instanceAdmin: true });
  // Both HTTP handlers run normally. Only the connection between them and the external provider are in memory.
  const runtime = new AsyncLocalStorage<boolean>();
  if (mode === "linked") {
    h.runtime = runtime;
    for (const [instance, cloud] of [[local, owner], [localOther, other]] as const) {
      await repos.settings.setCloudSession(instance.userId, encrypt(JSON.stringify({
        apiUrl: cloudRuntimeTarget.api, userId: cloud.userId, organizationId: cloud.orgId, token: cloud.token,
      })));
    }
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(new URL(url).origin).toBe(new URL(cloudRuntimeTarget.api).origin);
      const headers = new Headers(init.headers);
      expect([owner.orgId, other.orgId]).toContain(headers.get("X-Organization-Id"));
      expect([owner.auth.Authorization, other.auth.Authorization]).toContain(headers.get("Authorization"));
      return runtime.run(true, () => app.request(url, init));
    });
  }
  const control = (actor: Owner, path: string, body?: object, method?: string) => mode === "cloud"
    ? call(actor, path, body, method)
    : runtime.run(false, () => call(actor === owner ? local : localOther, path, body, method));
  const org = owner.orgId;
  const namespace = sendingNamespace(org);
  const until = new Date(Date.now() + 3600000).toISOString();
  h.grants = JSON.stringify({ [org]: [{ plan: "solo", until }, { plan: "business", dedicated: true, until }] });
  const { reservedMailIdentity } = await import("@repo/platform/engine/modules/managed-mail/dedicated");
  const businessId = reservedMailIdentity(org).id;
  const business = "?serviceId=" + businessId;
  const sharedServiceId = "managed-mail-shared-" + crypto.randomUUID();
  await repos.managedMail.claim({ organizationId: org, id: sharedServiceId, placement: "standard", shared: true,
    engine: "engine-" + sharedServiceId, hostname: sharedServiceId + ".test" });
  const shared = "?serviceId=" + sharedServiceId;
  const sharedDomain = { id: "shared", domain: "shared.test", state: "ready" };
  const dedicatedDomain = { id: "dedicated", domain: "business.test", state: "ready" };
  const domains = [sharedDomain];
  h.mail.domains.list.mockImplementation(async () => ({ data: domains.map(d => ({ ...d, disabled: false })), nextCursor: null }));
  h.mail.domains.get.mockImplementation(async (_ns, id) => domains.find(domain => domain.id === id));
  h.mail.domains.add.mockImplementation(async () => { domains.push(dedicatedDomain); return dedicatedDomain; });
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  await repos.managedMail.ensureAccount(org, namespace);
  await repos.managedMail.updateAccount(org, { sendingEnabled: true, namespaceReady: true });
  h.mail.usage.get.mockResolvedValue({ usedPeriod: 4998, reservedPeriod: 1, used24h: 1, reserved24h: 1 });
  expect(await (await control(owner, "/sending/domains?serviceId=reservation")).json()).toMatchObject({ data: [] });

  h.mail.messages.list.mockResolvedValue({ data: [
    { id: "older-accepted", state: "accepted", createdAt: new Date().toISOString(), recipients: 1, credits: { state: "charged" } },
    { id: "older-pending", state: "queued", createdAt: new Date().toISOString(), recipients: 1, credits: { state: "held" } },
  ], nextCursor: null });
  const add = () => control(owner, "/sending/domains?serviceId=reservation", { domain: dedicatedDomain.domain });
  h.mail.keys.list.mockResolvedValueOnce({ success: true, data: [{ id: "legacy", domainId: null }], nextCursor: null });
  expect((await add()).status).toBe(409);
  expect(h.mail.domains.add).not.toHaveBeenCalled();
  expect((await add()).status).toBe(200);
  expect(h.mail.domains.add).toHaveBeenCalledWith(namespace, { domain: dedicatedDomain.domain, returnPath: "openship-bounce.business.test" });
  expect(h.prepare).not.toHaveBeenCalled();
  expect(h.mail.tenants.updatePolicy).toHaveBeenLastCalledWith(namespace, expect.objectContaining({ period: 80000, keys: 0 }));
  expect(await (await control(owner, "/sending/domains")).json()).toMatchObject({ data: [sharedDomain] });
  expect(await (await control(owner, "/sending/domains" + business)).json()).toMatchObject({ data: [dedicatedDomain] });
  expect((await control(other, "/sending/domains" + business)).status).toBe(404);
  expect((await control(owner, "/sending/domains/shared" + business)).status).toBe(404);
  expect((await control(owner, "/sending/domains/shared/verify" + business, {})).status).toBe(404);
  expect((await control(owner, "/sending/domains/shared/deliverability" + business)).status).toBe(404);
  expect((await control(owner, "/sending/domains/dedicated/return-path" + shared, {})).status).toBe(404);
  expect((await control(owner, "/sending/domains/dedicated/return-path/dns/apply", { planId: "review_1" })).status).toBe(404);
  expect(h.mail.domains.getDeliverability).not.toHaveBeenCalled();
  expect(h.mail.domains.enableReturnPath).not.toHaveBeenCalled();
  expect((await control(owner, "/sending/domains/shared" + business, undefined, "DELETE")).status).toBe(404);
  expect((await control(owner, "/sending/domains" + business, { domain: sharedDomain.domain })).status).toBe(404);
  expect((await control(owner, "/sending/domains/dedicated/dns/apply", { planId: "review_1" })).status).toBe(404);
  expect((await control(owner, "/sending/caps/domains" + business, { identity: sharedDomain.domain, monthlyCap: 0 }, "PUT")).status).toBe(404);
  expect(h.mail.domains.remove).not.toHaveBeenCalled();
  expect(h.mail.domains.verify).not.toHaveBeenCalled();
  expect(h.dnsApply).not.toHaveBeenCalled();

  const issue = async (id: string, scope: string) => {
    const result = await control(owner, "/sending/domains/" + id + "/key" + scope, {});
    expect(result.status).toBe(200);
    return result.json() as Promise<{ id: string; key: string }>;
  };
  const sharedKey = await issue("shared", shared);
  expect(await (await control(owner, "/sending/domains" + shared)).json()).toMatchObject({ data: [sharedDomain] });
  expect((await control(owner, "/sending/domains/dedicated" + shared)).status).toBe(404);
  const dedicatedKey = await issue("dedicated", business);
  expect(await (await control(owner, "/sending/keys")).json()).toMatchObject({ data: [{ id: sharedKey.id }] });
  expect(await (await control(owner, "/sending/keys" + business)).json()).toMatchObject({ data: [{ id: dedicatedKey.id }] });
  expect((await control(owner, "/sending/keys/" + sharedKey.id + business, undefined, "DELETE")).status).toBe(404);
  const submit = (key: string, domain: string, id: string, cc: string[] = [], sender = "hello", bcc: string[] = []) =>
    call({ ...owner, auth: { Authorization: "Bearer " + key } }, "/send", { from: sender + "@" + domain, bcc, to: ["a@mail.test"],
      cc, subject: "Fixture", text: "Fixture", idempotencyKey: id });
  let sequence = 0;
  const receipt = (id: string) => ({ id, state: "queued", reason: null, credits: { state: "held" }, createdAt: new Date().toISOString() });
  h.mail.messages.send.mockImplementation(async () => receipt("message-" + ++sequence));
  h.mail.messages.get.mockImplementation(async (_ns, id) => receipt(id));
  const senders = ["support", "notifications"];
  const results = await Promise.all(["first", "second"].map((id, i) => submit(sharedKey.key, "shared.test", id, [], senders[i])));
  expect((await submit(sharedKey.key, "shared.test", "another-address", [], "sales")).status).toBe(429);
  expect(results.map(r => r.status).sort()).toEqual([202, 429]);
  expect((await submit(sharedKey.key, "shared.test", results[0]!.ok ? "first" : "second", [], results[0]!.ok ? "support" : "notifications")).status).toBe(202);
  expect(sequence).toBe(1);
  expect((await submit(dedicatedKey.key, "shared.test", "wrong-from")).status).toBe(403);
  expect((await submit(dedicatedKey.key, "business.test", "first", ["b@mail.test"])).status).toBe(202);
  expect(await (await control(owner, "/sending/usage" + business)).json()).toMatchObject({ reservedPeriod: 2, usedPeriod: 0, reserved24h: 2, used24h: 0, reserved: 2, policy: { period: 75000 } });
  expect((await control(owner, "/sending/messages/message-2")).status).toBe(404);
  expect((await control(owner, "/sending/messages/message-1" + business)).status).toBe(404);
  h.mail.messages.get.mockResolvedValue({ ...receipt("message-2"), state: "failed", credits: { state: "released" } });
  expect((await control(owner, "/sending/messages/message-2" + business)).status).toBe(200);
  expect(await (await control(owner, "/sending/usage" + business)).json()).toMatchObject({ reservedPeriod: 0 });
  expect((await control(owner, "/sending/domains/dedicated/test-email" + business, {
    to: "b@mail.test", idempotencyKey: "dashboard-idempotency-test",
  })).status).toBe(200);
  expect(await (await control(owner, "/sending/usage" + business)).json()).toMatchObject({ reservedPeriod: 1 });
  const replay = () => submit(dedicatedKey.key, "business.test", "interrupted");
  h.mail.messages.send.mockRejectedValueOnce(new OblienError("Timeout", 503, "upstream_unavailable"));
  expect((await replay()).status).toBe(503);
  expect((await replay()).status).toBe(202);
  expect(await (await control(owner, "/sending/usage" + business)).json()).toMatchObject({ reservedPeriod: 2 });
  expect((await control(owner, "/sending/domains/shared" + business + "&organizationId=" + other.orgId)).status).toBe(404);
  // Checkout belongs to one plan, even when both draw from one upstream namespace.
  const packPath = "/sending/recipient-packs";
  const purchase = { thousands: 2, purchaseId: crypto.randomUUID() };
  expect((await control(owner, packPath + shared, { ...purchase, thousands: 1 })).status).toBe(400);
  const keyOnly = { ...owner, auth: { Authorization: "Bearer " + sharedKey.key } };
  expect((await call(keyOnly, packPath, purchase)).status).toBe(401);
  expect((await control(other, packPath + business, purchase)).status).toBe(404);
  h.provider.createCheckout.mockResolvedValue({ checkoutId: "pack-" + org, url: "https://checkout.stripe.com/test" });
  expect((await control(owner, packPath + shared, purchase)).status).toBe(200);
  const [offer] = h.provider.createCheckout.mock.lastCall!;
  expect(new URL(offer.successUrl).searchParams.get("serviceId")).toBe(sharedServiceId);
  expect(offer).toMatchObject({ kind: "topup", allowPromotionCodes: false,
    offer: { credits: 100, unitAmount: 100, currency: "usd" } });
  const receiptPath = packPath + "/" + offer.metadata.orderId;
  expect((await control(owner, packPath + business, purchase)).status).toBe(409);
  expect((await control(owner, receiptPath + business)).status).toBe(404);
  expect((await control(other, receiptPath)).status).toBe(404);
  const payment = { id: "pack-" + org, kind: "topup", status: "open", fulfilled: false,
    paymentStatus: "unpaid", fulfillmentStatus: "pending", namespaceCreditsGranted: 0 };
  h.provider.getCheckout.mockImplementation(async () => ({ namespace: offer.namespace, checkout: payment }));
  const readPack = () => control(owner, receiptPath + shared);
  expect(await (await readPack()).json()).toMatchObject({ granted: 0 });
  expect((await submit(sharedKey.key, "shared.test", "unpaid-pack")).status).toBe(429);
  Object.assign(payment, { status: "complete", fulfilled: true, paymentStatus: "paid",
    fulfillmentStatus: "completed", namespaceCreditsGranted: 100 });
  h.provider.getCheckout.mockResolvedValueOnce({ namespace: "somewhere-else", checkout: payment });
  expect((await readPack()).status).toBe(502);
  expect((await submit(sharedKey.key, "shared.test", "invalid-receipt")).status).toBe(429);
  h.mail.tenants.updatePolicy.mockRejectedValueOnce(new Error("Temporarily unavailable"));
  expect((await readPack()).ok).toBe(false);
  const replayed = await Promise.all([readPack(), readPack()]);
  for (const result of replayed) expect(await result.json()).toMatchObject({ granted: 2000 });
  expect(h.mail.tenants.updatePolicy).toHaveBeenLastCalledWith(namespace, expect.objectContaining({ period: 82000, daily: 8500 }));
  expect(await (await control(owner, "/sending/usage" + business)).json()).toMatchObject({ policy: { period: 75000 } });
  expect(await (await control(owner, "/sending/usage" + shared)).json()).toMatchObject({ policy: { period: 7000, daily: 1000, recipientsPerMinute: 120 } });
  expect((await control(owner, packPath + shared, purchase)).status).toBe(200);
  expect(h.provider.createCheckout).toHaveBeenCalledTimes(1);
  expect((await submit(sharedKey.key, "shared.test", "funded-pack")).status).toBe(202);
  const sharedUsage = await (await control(owner, "/sending/usage" + shared)).json();
  await repos.managedMail.reserveSubmission({ organizationId: org, requestId: "daily-pack-limit",
    payloadHash: "fixture", status: "pending", recipients: sharedUsage.policy.daily - sharedUsage.used24h - sharedUsage.reserved24h });
  expect((await submit(sharedKey.key, "shared.test", "daily-limit-with-pack")).status).toBe(429);
  await repos.managedMail.updateSubmission(org, "daily-pack-limit", { status: "released" });
  Object.assign(payment, { fulfillmentStatus: "partially_refunded", namespaceCreditsGranted: 50 });
  expect(await (await readPack()).json()).toMatchObject({ granted: 1000 });
  expect(await repos.managedMail.packAllowance(org, undefined, new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)))).toBe(0);
  Object.assign(payment, { fulfillmentStatus: "refunded", namespaceCreditsGranted: 0 });
  await repos.managedMail.queuePackReceipt(offer.namespace, payment.id);
  const { reconcileRecipientPacks } = await import("@repo/platform/engine/modules/managed-mail/recipient-packs");
  await reconcileRecipientPacks();
  expect(await repos.managedMail.packAllowance(org, undefined, new Date())).toBe(0);
  expect((await submit(sharedKey.key, "shared.test", "refunded-pack")).status).toBe(429);
  h.grants = JSON.stringify({ [org]: [{ plan: "team", until }, { plan: "business", dedicated: true, until }] });
  expect(await (await control(owner, "/sending/usage" + shared)).json()).toMatchObject({ usedPeriod: 4998, reservedPeriod: 3, policy: { period: 40000 } });
  expect(await (await control(owner, "/sending/usage" + business)).json()).toMatchObject({ reservedPeriod: 2, policy: { period: 75000 } });
  // Exercise the complete 5 MiB limit through the router, including the linked plan view.
  const file = (mb: number) => ({ filename: "report.pdf", contentType: "application/pdf",
    content: Buffer.alloc(mb * 1024 * 1024).toString("base64") });
  const sendFiles = await call({ ...owner, auth: { Authorization: "Bearer " + dedicatedKey.key } }, "/send", {
    from: "hello@business.test", to: ["a@mail.test"], subject: "Reports", text: "Attached",
    idempotencyKey: "all-reports", attachments: [file(2), file(2), file(1)],
  });
  expect(sendFiles.status).toBe(202);
  const marketing = { paused: true, maxPerSecond: 2, reservedPercent: 20 };
  h.mail.tenants.getPolicy.mockResolvedValueOnce({ revision: 4, burst: 10, marketing });
  expect(await (await control(owner, "/sending/usage" + business)).json()).toMatchObject({
    reservedPeriod: 53, reserved24h: 3, policy: { burst: 10, recipientsPerMinute: 360, marketing },
  });
  expect(await (await control(owner, "/sending/usage" + shared)).json()).toMatchObject({ reservedPeriod: 3 });
  h.grants = JSON.stringify({ [org]: [{ plan: "business", dedicated: true, until }] });
  expect((await submit(sharedKey.key, "shared.test", "expired-plan")).status).toBe(403);
  expect((await submit(dedicatedKey.key, "business.test", "active-plan")).status).toBe(202);
  // One recipient remains in this dedicated plan's rolling day. Concurrent
  // submissions from separate addresses and keys must share that last slot.
  const secondKey = await issue("dedicated", business);
  const usage = await (await control(owner, "/sending/usage" + business)).json();
  await repos.managedMail.reserveSubmission({
    organizationId: org, serviceId: businessId,
    requestId: "daily-usage", payloadHash: "fixture", status: "accepted",
    recipients: usage.policy.daily - usage.used24h - usage.reserved24h - 1, createdAt: new Date(),
  });
  const callsBeforeBoundary = h.mail.messages.send.mock.calls.length;
  expect((await submit(secondKey.key, "business.test", "two-recipients", [], "support", ["bcc@example.test"])).status).toBe(429);
  const boundary = await Promise.all([
    submit(dedicatedKey.key, "business.test", "last-slot-one", [], "billing"),
    submit(secondKey.key, "business.test", "last-slot-two", [], "support"),
  ]);
  expect(boundary.map(result => result.status).sort()).toEqual([202, 429]);
  expect((await control(owner, "/sending/domains/dedicated/test-email" + business, {
    to: "reader@example.test", idempotencyKey: "dashboard-at-day-limit",
  })).status).toBe(429);
  expect(h.mail.messages.send.mock.calls.length).toBe(callsBeforeBoundary + 1);
  const excessive = await control(owner, "/sending/caps/senders" + business,
    { identity: "support@business.test", monthlyCap: usage.policy.period + 1 }, "PUT");
  expect(excessive.status).toBe(400);
  expect(await repos.managedMail.account(local.orgId)).toBeUndefined();
  expect(await repos.managedMail.senderBindings(local.orgId)).toEqual([]);
  if (mode === "linked") {
    const link = await repos.settings.findByUser(local.userId);
    await repos.settings.clearCloudSession(local.userId, link!.cloudSessionToken!, async () => {});
    expect((await control(owner, "/sending/domains" + business)).ok).toBe(false);
    expect((await call(owner, "/sending/domains" + business)).ok).toBe(true);
  }
  expect(h.mail.messages.send.mock.calls.every(([ns]) => ns === namespace)).toBe(true);
});

async function signIn(opts?: Parameters<typeof seedOwner>[0]) {
  const user = await seedOwner(opts);
  const token = crypto.randomUUID();
  await db.insert(schema.session).values({
    id: crypto.randomUUID(), token, userId: user.userId,
    activeOrganizationId: user.orgId, expiresAt: new Date(Date.now() + 3600000),
  });
  return { ...user, auth: { Authorization: "Bearer " + token } };
}

it("lets a Cloud admin set up included sending and manage only their own domain keys", async () => {
  const owner = await signIn();
  const admin = await signIn({ bound: false });
  const org = owner.orgId;
  const membership = crypto.randomUUID();
  const teammate = { ...admin, orgId: org };
  const domain = { id: "sender", domain: "customer.example", state: "pending_dns" };
  const connect = { domain: domain.domain };
  const path = "/sending/domains/" + domain.id;
  expect((await call(teammate, "/sending/domains", connect)).status).toBe(404);
  await db.insert(schema.member).values({
    id: membership, organizationId: org, userId: admin.userId, role: "admin", createdAt: new Date(),
  });
  const setRole = (role: string) => db.update(schema.member).set({ role }).where(eq(schema.member.id, membership));
  const adminPat = { ...teammate, auth: { Authorization: "Bearer " + admin.token } };
  expect((await call(adminPat, "/sending/domains", connect)).ok).toBe(false);
  h.cloud = false;
  expect((await call(teammate, "/sending/domains", connect)).ok).toBe(false);
  expect(h.forward).not.toHaveBeenCalled();
  h.cloud = true;
  expect((await call(teammate, "/sending/domains", connect)).status).toBe(402);
  expect(h.prepare).not.toHaveBeenCalled();

  const { subscription } = await coverCompute(org, "hobby");
  delete subscription.metadata.openship_compute_mail;
  expect(await (await call(owner, "/managed")).json()).toMatchObject({
    plan: "included", canManageMailBilling: true, canManageSenders: true,
  });
  expect(await (await call(teammate, "/managed")).json()).toMatchObject({
    plan: "included", canManageMailBilling: false, canManageSenders: true,
  });
  for (const response of [
    await call(teammate, "/managed", { placement: "standard" }),
    await call(teammate, "/sending/caps/domains", { identity: domain.domain, monthlyCap: 500 }, "PUT"),
    await call(teammate, path, undefined, "DELETE"),
    await call(teammate, "/sending/recipient-packs", { thousands: 2, purchaseId: crypto.randomUUID() }),
  ]) {
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.json()).toMatchObject({ code: "BILLING_ACCESS_REQUIRED" });
  }
  const namespace = sendingNamespace(org);
  h.mail.tenants.ensure.mockResolvedValue({ namespace, holds: [] });
  h.mail.tenants.getPolicy.mockResolvedValue({ revision: 1 });
  h.mail.domains.list.mockResolvedValue({ data: [], nextCursor: null });
  h.mail.domains.add.mockResolvedValue(domain);
  expect(await (await call(teammate, "/sending/domains", connect)).json()).toEqual(domain);
  expect(h.mail.domains.add).toHaveBeenCalledWith(namespace, expect.objectContaining(connect));
  h.mail.domains.get.mockResolvedValue(domain);
  h.mail.domains.list.mockResolvedValue({ data: [domain], nextCursor: null });
  expect((await call(teammate, path + "/key", {})).status).toBe(409);
  expect((await call(teammate, "/sending/domains", { domain: "another.example" })).status).toBe(409);
  const ready = { ...domain, state: "ready" };
  h.mail.domains.verify.mockResolvedValue(ready);
  expect(await (await call(teammate, path + "/verify", {})).json()).toEqual(ready);
  h.mail.domains.get.mockResolvedValue(ready);
  const usage = await (await call(teammate, "/sending/usage")).json();
  expect(usage).toMatchObject({ policy: { recipientsPerMinute: 60 } });
  expect(usage).not.toHaveProperty("recipientPacks");
  const ownerKey = await (await call(owner, path + "/key", {})).json();
  const issue = async () => {
    const res = await call(teammate, path + "/key", {});
    expect(res.status).toBe(200);
    return res.json();
  };
  const issued = await issue();
  const keys = await (await call(teammate, "/sending/keys")).json();
  expect(keys.data.map((key: { id: string }) => key.id)).toEqual([issued.id]);
  expect((await call(teammate, "/sending/keys/" + ownerKey.id, undefined, "DELETE")).status).toBe(404);
  expect((await call(teammate, "/sending/keys/provider", undefined, "DELETE")).status).toBe(404);
  expect(h.mail.keys.revoke).not.toHaveBeenCalled();
  expect((await call(teammate, "/sending/keys/" + issued.id, undefined, "DELETE")).ok).toBe(true);
  const replacement = await issue();
  const auth = { Authorization: "Bearer " + replacement.key };
  const message = { from: "hello@customer.example", to: ["inbox@example.test"], subject: "Hi", text: "Hello", idempotencyKey: "test-mail" };
  h.mail.messages.send.mockResolvedValue({ id: "msg", state: "queued" });
  expect((await call({ ...teammate, auth }, "/send", message)).status).toBe(202);
  const replay = () => replayDomain({ org, namespace, enabled: true },
    { userId: admin.userId, domainId: domain.id, tokenId: replacement.id }, message.from);
  expect(await replay()).toEqual(ready);
  await setRole("member");
  expect(await (await call(teammate, "/managed")).json()).toMatchObject({ canManageSenders: false });
  expect((await call(teammate, path + "/key", {})).status).toBe(404);
  expect((await call({ ...teammate, auth }, "/send", { ...message, idempotencyKey: "test-next" })).status).toBe(403);
  await expect(replay()).rejects.toMatchObject({ code: "MAIL_KEY_SCOPE" });
  expect(h.mail.messages.send).toHaveBeenCalledTimes(1);
});

it("forwards mailbox password operations through the signed-in workspace's Cloud link", async () => {
  h.cloud = false;
  const owner = await signIn({ instanceAdmin: true });
  await repos.settings.setCloudSession(owner.userId, "linked-session-fixture");
  const path = "/managed/services/managed-mail-linked/mailboxes/alex%40team.test/smtp-passwords";
  h.forward.mockResolvedValue({ passwords: [] });
  for (const [method, suffix, body] of [
    ["GET", "", undefined], ["POST", "", { label: "Outlook" }], ["DELETE", "/device", undefined],
  ] as const) {
    const result = await call(owner, path + suffix + "?serviceId=other", body, method);
    expect(result.status, await result.clone().text()).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(h.forward).toHaveBeenLastCalledWith(owner.orgId, "/api/mail" + path + suffix, {
      method, ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }, { organizationId: owner.orgId });
  }
  const pat = { ...owner, auth: { Authorization: "Bearer " + owner.token } };
  expect((await call(pat, path, { label: "device" })).status).toBe(403);
  expect(h.forward).toHaveBeenCalledTimes(3);
  expect(h.mail.keys.create).not.toHaveBeenCalled();
});

it("returns the managed SMTP login and only retires existing exact-address device passwords", async () => {
  const owner = await signIn();
  const other = await signIn();
  const org = owner.orgId;
  const namespace = sendingNamespace(org);
  h.grants = JSON.stringify({ [org]: { plan: "team", until: new Date(Date.now() + 120000).toISOString() } });
  const id = "managed-mail-" + crypto.randomUUID();
  const engine = { serverId: "worker-" + id, origin: "https://pool.test", token: "worker-token", hostname: "mail." + id + ".test",
    placement: "standard" as const, shared: true, webmailUrl: "https://webmail.pool.test" };
  const { engineIdentity } = await import("@repo/platform/engine/modules/managed-mail/service");
  expect(await repos.managedMail.claim({ id, organizationId: org, hostname: engine.hostname, engine: engineIdentity(engine), shared: true, placement: "standard" })).toBeTruthy();
  h.engines = JSON.stringify([engine]);
  const domain = "team.test";
  const email = "alex@" + domain;
  const domainId = "verified-domain";
  await repos.managedMail.ensureAccount(org, namespace);
  await repos.managedMail.updateAccount(org, { sendingEnabled: true });
  await repos.managedMail.reserveSender({ organizationId: org, domain, providerId: domainId });
  await repos.managedMail.bindSender(org, domain, domainId);
  const identity = { id: domainId, domain, ownership: "verified", state: "ready" };
  h.mail.domains.get.mockResolvedValue(identity);
  let active = true;
  const worker = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith("/tenant-access")) return Response.json({ token: "opsh_mail_testing" });
    expect(url.pathname).toContain("/tenants/" + namespace + "/admin/" + engine.serverId);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer opsh_mail_testing");
    if (url.pathname.endsWith("/domains/" + domain)) return Response.json({ domain: { domain, active: true } });
    if (url.pathname.endsWith("/domains")) return Response.json({ domains: [{ domain, active: true }] });
    return Response.json({ mailbox: { username: email, domain, active, isPlatform: false } });
  });
  vi.stubGlobal("fetch", worker);
  const path = "/managed/services/" + id + "/mailboxes/" + encodeURIComponent(email) + "/smtp-passwords";
  const device = { id: "device", name: "Outlook on Mac", domainId, sender: email };
  h.mail.keys.create.mockResolvedValue({ ...device, secret: "test-once" });
  expect((await call({ ...owner, auth: { Authorization: "Bearer " + owner.token } }, path, { label: "automated" })).status).toBe(403);
  const res = await call(owner, path, { label: "  Outlook on Mac  " });
  expect(res.status).toBe(409);
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(h.mail.keys.create).not.toHaveBeenCalled();
  const unrelated = [
    { ...device, id: "second", sender: "sam@" + domain },
    { ...device, id: "ops", sender: null, domainId: null },
    { ...device, id: "domain", sender: null },
    { ...device, id: "previous", domainId: "old-domain" },
  ];
  h.mail.keys.list.mockImplementation(async (_ns, options) => options.cursor
    ? { data: [{ ...device, secret: "must-never-be-listed" }], nextCursor: null }
    : { data: unrelated, nextCursor: "page-2" });
  const list = await call(owner, path);
  expect(list.headers.get("cache-control")).toContain("no-store");
  const listed = await list.json();
  expect(listed.passwords).toEqual([{ id: device.id, label: device.name }]);
  expect(listed.unavailable).toBe("mail-server");
  expect(listed.mailboxLogin).toEqual({ host: engine.hostname, port: 587, security: "STARTTLS required", username: email, from: email });
  expect(listed.settings).toEqual(listed.mailboxLogin);
  expect(JSON.stringify(listed)).not.toContain("secret");
  for (const key of unrelated) expect((await call(owner, path + "/" + key.id, undefined, "DELETE")).status).toBe(404);
  for (const [method, suffix, input] of [["GET", "", undefined], ["POST", "", { label: "new" }], ["DELETE", "/device", undefined]] as const) {
    expect([403, 404]).toContain((await call(other, path + suffix, input, method)).status);
  }
  // A billing admin in a different workspace also administers this server.
  // Those grants must never combine to authorize a password operation.
  await db.insert(schema.member).values({
    id: crypto.randomUUID(), organizationId: org, userId: other.userId, role: "restricted", createdAt: new Date(),
  });
  await repos.resourceGrant.upsert({
    organizationId: org, userId: other.userId, resourceType: "mail_server", resourceId: id,
    permissions: ["admin"], grantedByUserId: owner.userId,
  });
  const workerCalls = worker.mock.calls.length;
  for (const [method, suffix, body] of [
    ["GET", "", undefined], ["POST", "", { label: "device" }], ["DELETE", "/device", undefined],
  ] as const) {
    expect((await call(other, path + suffix, body, method)).status).toBe(404);
  }
  expect(worker).toHaveBeenCalledTimes(workerCalls);
  // A session can belong to this workspace and still lack either permission.
  for (const grant of [
    { resourceType: "mail_server" as const, resourceId: id },
    { resourceType: "billing" as const, resourceId: "*" },
  ]) {
    const user = await signIn();
    await db.insert(schema.member).values({ id: crypto.randomUUID(), organizationId: org, userId: user.userId, role: "restricted", createdAt: new Date() });
    await repos.resourceGrant.upsert({ ...grant, organizationId: org, userId: user.userId, permissions: ["admin"], grantedByUserId: owner.userId });
    const scoped = { ...user, orgId: org };
    for (const [method, suffix, input] of [["GET", "", undefined], ["POST", "", { label: "device" }], ["DELETE", "/device", undefined]] as const)
      expect([403, 404]).toContain((await call(scoped, path + suffix, input, method)).status);
    const complement = grant.resourceType === "billing" ? { resourceType: "mail_server" as const, resourceId: id }
      : { resourceType: "billing" as const, resourceId: "*" };
    await repos.resourceGrant.upsert({ ...complement, organizationId: org, userId: user.userId, permissions: ["admin"], grantedByUserId: owner.userId });
    expect((await call(scoped, path)).status).toBe(200);
  }
  expect(h.mail.keys.revoke).not.toHaveBeenCalled();
  expect((await call(owner, path, { label: "new", sender: "sam@" + domain })).status).toBe(400);
  expect((await call(owner, path, { label: "   " })).status).toBe(400);
  h.mail.domains.get.mockResolvedValue({ ...identity, state: "verifying" });
  expect((await call(owner, path, { label: "old" })).status).toBe(409);
  h.mail.domains.get.mockResolvedValue(identity);
  active = false;
  expect((await call(owner, path, { label: "inactive" })).status).toBe(409);
  active = true;
  const boxPath = "/admin/" + id + "/mailboxes/" + encodeURIComponent(email);
  expect((await call(owner, boxPath, { active: false }, "PATCH")).status).toBe(409);
  const combined = await call(owner, boxPath, { active: false, quotaMB: 32 }, "PATCH");
  expect(combined.status).toBe(409);
  expect(await combined.json()).toMatchObject({ error: expect.stringContaining("Revoke the mailbox SMTP passwords") });
  expect((await call(owner, boxPath, undefined, "DELETE")).status).toBe(409);
  expect((await call(owner, "/admin/" + id + "/domains/" + domain + "?cascade=true", undefined, "DELETE")).status).toBe(409);
  await repos.managedMail.updateAccount(org, { sendingBaseline: { at: new Date().toISOString(), month: 0, pending: 0, day: 0 } });
  expect(await (await call(owner, path)).json()).toMatchObject({
    unavailable: "mail-server",
    mailboxLogin: { host: engine.hostname, port: 587, security: "STARTTLS required", username: email, from: email },
  });
  expect((await call(owner, path, { label: "over-budget" })).status).toBe(409);
  expect(h.mail.keys.create).not.toHaveBeenCalled();
  expect((await call(owner, path + "/device", undefined, "DELETE")).status).toBe(200);
  expect(h.mail.keys.revoke).toHaveBeenCalledExactlyOnceWith(namespace, device.id);
});
